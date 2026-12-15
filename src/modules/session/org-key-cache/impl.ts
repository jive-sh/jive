import type { Database } from "bun:sqlite";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { jiveHomePaths, organizationPublicKeyFile } from "@/jive-home";
import { SignInFailed } from "../interface";
import { keysUnavailable, OrganizationPublicKey, validateOrganizationKeys, type OrganizationKeySnapshot } from "./interface";

const CachedKey = e.Schema.Struct({
  ...OrganizationPublicKey.fields,
  device: e.Schema.String,
  inode: e.Schema.String,
});
type CachedKey = typeof CachedKey.Type;
const Snapshot = e.Schema.Struct({ generation: e.Schema.Int, keys: e.Schema.Array(CachedKey) });
type Snapshot = typeof Snapshot.Type;
const decodeSnapshot = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(Snapshot));
const failed = () => new SignInFailed({ reason: "Could not update the saved organization SSH public keys on this machine." });
type CacheError = SignInFailed | e.PlatformError.PlatformError;

const owned = ({ key, info }: { readonly key: CachedKey; readonly info: e.FileSystem.File.Info }) =>
  info.type === "File" && info.dev.toString() === key.device && e.Option.exists(info.ino, ino => ino.toString() === key.inode);
const contents = (key: OrganizationPublicKey) => new TextEncoder().encode(key.publicKey + "\n");

/**
 * Only used under the exclusive session lock. SQLite tracks the organization files created by this login.
 * The reserved legacy account key is the only name logout can remove without a receipt.
 */
export class OrganizationKeyCache {
  constructor(private readonly input: {
    readonly homeDirectory: string;
    readonly fs: e.FileSystem.FileSystem;
    readonly database: Database;
  }) {}

  private *snapshot(): EffectGen<e.Option.Option<Snapshot>, SignInFailed> {
    const { database } = this.input;
    const row = yield* e.Effect.try({
      try: () => database.query<{ snapshot: string }, []>("SELECT snapshot FROM organization_key_cache WHERE id = 1").get(),
      catch: failed,
    });
    if (row === null) return e.Option.none();
    const snapshot = yield* e.Effect.fromOption(decodeSnapshot(row.snapshot), failed);
    const validated = yield* e.Effect.fromOption(validateOrganizationKeys(snapshot.keys), failed);
    if (validated.some((key, index) => key.publicKey !== snapshot.keys[index]?.publicKey)) return yield* failed();
    return e.Option.some(snapshot);
  }

  private *record(maybeSnapshot: e.Option.Option<Snapshot>): EffectGen<void, SignInFailed> {
    const { database } = this.input;
    yield* e.Effect.try({
      try: () => {
        if (e.Option.isNone(maybeSnapshot)) database.run("DELETE FROM organization_key_cache WHERE id = 1");
        else database.run("INSERT OR REPLACE INTO organization_key_cache (id, snapshot) VALUES (1, ?)", [JSON.stringify(maybeSnapshot.value)]);
        // Retain the exclusive lock across commits, just as SessionLock.invalidate does.
        if (database.inTransaction) {
          database.run("COMMIT");
          database.run("BEGIN EXCLUSIVE");
        }
      },
      catch: failed,
    });
  }

  private *file(organization: string) {
    return yield* e.Effect.fromOption(organizationPublicKeyFile({ homeDirectory: this.input.homeDirectory, organization }), failed);
  }

  private *directory(create: boolean): EffectGen<e.Option.Option<string>, CacheError> {
    const { fs, homeDirectory } = this.input;
    const { jiveHome, sshDirectory } = jiveHomePaths(homeDirectory);
    if ((yield* fs.lstat(jiveHome)).type !== "Directory") return yield* failed();
    const entry = yield* e.Effect.result(fs.lstat(sshDirectory));
    if (e.Result.isFailure(entry)) {
      if (entry.failure.reason._tag !== "NotFound") return yield* failed();
      if (!create) return e.Option.none();
      yield* fs.makeDirectory(sshDirectory, { mode: 0o700 });
    }
    if ((yield* fs.lstat(sshDirectory)).type !== "Directory") return yield* failed();
    return e.Option.some(sshDirectory);
  }

  private *sync(directory: string) {
    if (process.platform === "win32") return;
    const { fs } = this.input;
    yield* e.Effect.scoped(e.Effect.flatMap(fs.open(directory, { noFollow: true }), file => file.sync));
  }

  private *matchesFile({ file, key, single, allowPartial }: {
    readonly file: string;
    readonly key: CachedKey;
    readonly single: boolean;
    readonly allowPartial?: boolean;
  }): EffectGen<boolean, CacheError> {
    const { fs } = this.input;
    const entry = yield* fs.lstat(file);
    const size = e.ByteSize.toBigInt(entry.size);
    const contentsToCheck = contents(key);
    if (size > BigInt(contentsToCheck.length) || (!allowPartial && size !== BigInt(contentsToCheck.length))) return false;
    const expected = contentsToCheck.subarray(0, Number(size));
    const matches = (info: e.FileSystem.File.Info) =>
      owned({ key, info }) && info.size === entry.size && (!single || e.Option.contains(info.nlink, 1n));
    if (!matches(entry)) return false;
    return yield* e.Effect.scoped(e.Effect.gen(function* () {
      const handle = yield* fs.open(file, { noFollow: true });
      if (!matches(yield* handle.stat)) return false;
      const bytes = yield* handle.readAlloc(expected.length + 1);
      const equal = e.Option.isNone(bytes) ? expected.length === 0 : Buffer.from(bytes.value).equals(expected);
      return equal && matches(yield* fs.lstat(file));
    }));
  }

  /** Only the signed-out generation just committed by SessionLock.invalidate may publish a new batch. */
  *publish({ generation, keys }: { readonly generation: number; readonly keys: ReadonlyArray<OrganizationPublicKey> }): EffectGen<void, CacheError> {
    const validated = yield* e.Effect.fromOption(validateOrganizationKeys(keys), keysUnavailable);
    const { fs, homeDirectory, database } = this.input;
    const pending = yield* e.Effect.try({
      try: () => database.query<{ generation: number }, []>(
        "SELECT generation FROM session_generation WHERE id = 1 AND binding IS NULL",
      ).get(),
      catch: failed,
    });
    if (pending?.generation !== generation || e.Option.isSome(yield* this.snapshot())) return yield* failed();
    if (validated.length === 0) return yield* this.record(e.Option.some({ generation, keys: [] }));
    const directory = yield* e.Effect.fromOption(yield* this.directory(true), failed);
    const existing = new Set((yield* fs.readDirectory(directory)).map(name => name.toLowerCase()));
    for (const key of validated) {
      const file = yield* this.file(key.organization);
      if (existing.has(path.basename(file)) || existing.has(path.basename(file) + ".pending")) return yield* failed();
    }
    const staged: CachedKey[] = [];
    const self = this;
    const result = yield* e.Effect.result(e.Effect.gen(function* () {
      for (const key of validated) {
        const file = yield* self.file(key.organization);
        yield* e.Effect.fromOption(yield* self.directory(false), failed);
        yield* e.Effect.scoped(e.Effect.gen(function* () {
          const handle = yield* fs.open(file + ".pending", { flag: "wx", mode: 0o600, noFollow: true });
          const info = yield* handle.stat;
          const inode = yield* e.Effect.fromOption(info.ino, failed);
          staged.push({ ...key, device: info.dev.toString(), inode: inode.toString() });
          // Journal the identity before writing any bytes, including for an interrupted batch.
          yield* self.record(e.Option.some({ generation, keys: staged }));
          yield* handle.writeAll(contents(key));
          yield* handle.sync;
        }));
      }
      for (const key of staged) {
        const file = yield* self.file(key.organization);
        yield* e.Effect.fromOption(yield* self.directory(false), failed);
        if (!(yield* self.matchesFile({ file: file + ".pending", key, single: true }))) return yield* failed();
        // A hard link fails if someone claimed the destination since the directory read.
        yield* fs.link(file + ".pending", file);
        if (!owned({ key, info: yield* fs.lstat(file + ".pending") })) return yield* failed();
        yield* fs.remove(file + ".pending");
      }
      yield* self.sync(directory);
      yield* self.sync(jiveHomePaths(homeDirectory).jiveHome);
      yield* self.requireCurrent(generation);
    }));
    if (e.Result.isFailure(result)) {
      yield* this.remove({ keys: staged });
      yield* this.record(e.Option.none());
      return yield* e.Effect.fail(result.failure);
    }
  }

  private *checkFiles(keys: ReadonlyArray<CachedKey>): EffectGen<void, CacheError> {
    if (keys.length === 0) return;
    const { fs } = this.input;
    const directory = yield* e.Effect.fromOption(yield* this.directory(false), failed);
    const names = yield* fs.readDirectory(directory);
    for (const key of keys) {
      const file = yield* this.file(key.organization);
      const name = path.basename(file);
      if (!names.includes(name) || names.some(other => other !== name && other.toLowerCase() === name)) return yield* failed();
      if (!(yield* this.matchesFile({ file, key, single: true }))) return yield* failed();
    }
  }

  /** An empty organization login is distinct from a legacy login, even after the last key is retired. */
  *agentKeys(generation: number): EffectGen<e.Option.Option<ReadonlyArray<OrganizationPublicKey>>, CacheError> {
    const snapshot = yield* this.snapshot();
    if (e.Option.isNone(snapshot)) return e.Option.none();
    if (snapshot.value.generation !== generation) return yield* keysUnavailable();
    yield* this.checkFiles(snapshot.value.keys);
    return e.Option.some(snapshot.value.keys.map(({ organization, organizationId, publicKey }) =>
      ({ organization, organizationId, publicKey })));
  }

  *requireCurrent(generation: number): EffectGen<void, CacheError> {
    const snapshot = yield* e.Effect.fromOption(yield* this.snapshot(), keysUnavailable);
    if (snapshot.generation !== generation) return yield* keysUnavailable();
    yield* this.checkFiles(snapshot.keys);
  }

  /** Call under the session lock after pruning against the complete live directory. This is never a grant. */
  *currentKey({ generation, organization }: {
    readonly generation: number;
    readonly organization: string;
  }): EffectGen<e.Option.Option<OrganizationPublicKey>, SignInFailed> {
    const snapshot = yield* this.snapshot();
    if (e.Option.isNone(snapshot) || snapshot.value.generation !== generation) return e.Option.none();
    const key = snapshot.value.keys.find(candidate => candidate.organization === organization);
    if (!key) return e.Option.none();
    const checked = yield* e.Effect.result(e.Effect.gen(() => this.checkFiles([key])));
    if (e.Result.isFailure(checked)) return e.Option.none();
    return e.Option.some({ organization, organizationId: key.organizationId, publicKey: key.publicKey });
  }

  /** A membership loss, rename, reused name or rotation can only retire keys, never add one to this login. */
  *prune({ generation, keys, unconfirmed }: OrganizationKeySnapshot & { readonly generation: number }): EffectGen<void, CacheError> {
    const maybeSnapshot = yield* this.snapshot();
    if (e.Option.isNone(maybeSnapshot) || maybeSnapshot.value.generation !== generation) return;
    const live = yield* e.Effect.fromOption(validateOrganizationKeys(keys), keysUnavailable);
    const byId = new Map(live.map(key => [key.organizationId, key]));
    const keep: CachedKey[] = [];
    const remove: CachedKey[] = [];
    for (const key of maybeSnapshot.value.keys) {
      const current = byId.get(key.organizationId);
      if (unconfirmed.has(key.organization) && !current) keep.push(key);
      else if (current?.organization === key.organization && current.publicKey === key.publicKey) keep.push(key);
      else remove.push(key);
    }
    if (remove.length === 0) return;
    yield* this.remove({ keys: remove });
    yield* this.record(e.Option.some({ generation, keys: keep }));
  }

  *clear(input?: { readonly logout: true }): EffectGen<void, CacheError> {
    const maybeSnapshot = yield* this.snapshot();
    const keys = e.Option.isSome(maybeSnapshot) ? maybeSnapshot.value.keys : [];
    yield* this.remove({ keys, logout: input?.logout === true });
    if (e.Option.isSome(maybeSnapshot)) yield* this.record(e.Option.none());
  }

  /** Older clients reserved this exact name but never recorded an organization key receipt. */
  private *removeAccountKey(directory: string): EffectGen<void, CacheError> {
    const { fs, homeDirectory } = this.input;
    const { accountPublicKeyFile } = jiveHomePaths(homeDirectory);
    const entry = yield* e.Effect.result(fs.lstat(accountPublicKeyFile));
    if (e.Result.isFailure(entry)) {
      if (entry.failure.reason._tag === "NotFound") return;
      return yield* e.Effect.fail(entry.failure);
    }
    const info = entry.success;
    if (info.type !== "File" || !e.Option.contains(info.nlink, 1n)) return yield* failed();
    // A case-insensitive lookup must not take ownership of a differently spelled file.
    if (!(yield* fs.readDirectory(directory)).includes(path.basename(accountPublicKeyFile))) return yield* failed();
    yield* e.Effect.fromOption(yield* this.directory(false), failed);
    const checked = yield* fs.lstat(accountPublicKeyFile);
    if (checked.type !== "File" || !e.Option.contains(checked.nlink, 1n) || checked.dev !== info.dev ||
        !e.Option.exists(info.ino, ino => e.Option.contains(checked.ino, ino))) return yield* failed();
    yield* fs.remove(accountPublicKeyFile);
  }

  private *remove({ keys, logout }: { readonly keys: ReadonlyArray<CachedKey>; readonly logout?: boolean }): EffectGen<void, CacheError> {
    if (keys.length === 0 && !logout) return;
    const { fs } = this.input;
    const maybeDirectory = yield* this.directory(false);
    if (e.Option.isNone(maybeDirectory)) return;
    let incomplete = false;
    for (const key of keys) {
      const file = yield* this.file(key.organization);
      for (const candidate of [file, file + ".pending"]) {
        const info = yield* e.Effect.result(fs.lstat(candidate));
        if (e.Result.isFailure(info)) {
          if (info.failure.reason._tag !== "NotFound") incomplete = true;
          continue;
        }
        if (!owned({ key, info: info.success })) {
          if (logout && info.success.type !== "File") incomplete = true;
          continue;
        }
        // An interrupted write may have saved only a prefix in the staging file.
        const same = yield* e.Effect.result(e.Effect.gen(() => this.matchesFile({
          file: candidate, key, single: false, allowPartial: candidate !== file,
        })));
        if (e.Result.isFailure(same)) incomplete = true;
        if (e.Result.isFailure(same) || !same.success) continue;
        if (logout) yield* e.Effect.fromOption(yield* this.directory(false), failed);
        if (e.Result.isFailure(yield* e.Effect.result(fs.remove(candidate)))) incomplete = true;
      }
    }
    if (logout) {
      const account = yield* e.Effect.result(e.Effect.gen(() => this.removeAccountKey(maybeDirectory.value)));
      if (e.Result.isFailure(account)) incomplete = true;
    }
    yield* this.sync(maybeDirectory.value);
    if (incomplete) return yield* failed();
  }
}
