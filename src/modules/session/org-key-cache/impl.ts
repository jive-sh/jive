import type { Database } from "bun:sqlite";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { jiveHomePaths, organizationPublicKeyFile } from "@/jive-home";
import { SignInFailed } from "../interface";
import {
  canonicalOrganizationPublicKey, keysUnavailable, OrganizationPublicKey, validateOrganizationKeys,
  type OrganizationKeyRefresh, type OrganizationKeySnapshot,
} from "./interface";

const CheckedKey = e.Schema.Struct({
  ...OrganizationPublicKey.fields,
  checked: e.Schema.optionalKey(e.Schema.Int),
});
type CheckedKey = typeof CheckedKey.Type;
const CachedKey = e.Schema.Struct({
  ...CheckedKey.fields,
  device: e.Schema.String,
  inode: e.Schema.String,
});
type CachedKey = typeof CachedKey.Type;
const CleanupKey = e.Schema.Struct({
  ...CachedKey.fields,
  stagingId: e.Schema.optionalKey(e.Schema.String.check(e.Schema.isUUID(4))),
  claimed: e.Schema.optionalKey(e.Schema.Literals(["pending", "published"])),
});
type CleanupKey = typeof CleanupKey.Type;
const Snapshot = e.Schema.Struct({
  generation: e.Schema.Int,
  keys: e.Schema.Array(CachedKey),
  sequence: e.Schema.optionalKey(e.Schema.Int),
  // Only a verified replacement of an intact publication can be retried. Cleanup alone never permits publication.
  retry: e.Schema.optionalKey(e.Schema.Array(CheckedKey)),
  cleanup: e.Schema.optionalKey(e.Schema.Array(CleanupKey)),
});
type Snapshot = typeof Snapshot.Type;
export type KeyRefresh = OrganizationKeyRefresh & {
  readonly generation: number;
  readonly sequence: number;
  readonly maybeSelected: e.Option.Option<OrganizationPublicKey>;
};
const decodeSnapshot = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(Snapshot));
const failed = () => new SignInFailed({ reason: "Could not update the saved organization SSH public keys on this machine." });
type CacheError = SignInFailed | e.PlatformError.PlatformError;

const owned = ({ key, info }: { readonly key: CachedKey; readonly info: e.FileSystem.File.Info }) =>
  info.type === "File" && info.dev.toString() === key.device && e.Option.exists(info.ino, ino => ino.toString() === key.inode);
const contents = (key: OrganizationPublicKey) => new TextEncoder().encode(key.publicKey + "\n");
const privateStage = ({ file, stagingId }: { readonly file: string; readonly stagingId: string }) =>
  file + ".pending." + stagingId;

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
    const active = [...snapshot.keys, ...(snapshot.retry ?? [])];
    const validated = yield* e.Effect.fromOption(validateOrganizationKeys(active), failed);
    if (validated.some((key, index) => key.publicKey !== active[index]?.publicKey)) return yield* failed();
    for (const key of snapshot.cleanup ?? []) {
      if (!e.Option.contains(canonicalOrganizationPublicKey(key.publicKey), key.publicKey)) return yield* failed();
    }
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

  private *matchesFile({ file, key, single, content = "complete" }: {
    readonly file: string;
    readonly key: CachedKey;
    readonly single: boolean;
    readonly content?: "complete" | "prefix" | "empty";
  }): EffectGen<boolean, CacheError> {
    const { fs } = this.input;
    const entry = yield* fs.lstat(file);
    const size = e.ByteSize.toBigInt(entry.size);
    const contentsToCheck = contents(key);
    if (size > BigInt(contentsToCheck.length) || (content === "complete" && size !== BigInt(contentsToCheck.length)) ||
        (content === "empty" && size !== 0n)) return false;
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
    const { database } = this.input;
    const pending = yield* e.Effect.try({
      try: () => database.query<{ generation: number }, []>(
        "SELECT generation FROM session_generation WHERE id = 1 AND binding IS NULL",
      ).get(),
      catch: failed,
    });
    if (pending?.generation !== generation || e.Option.isSome(yield* this.snapshot())) return yield* failed();
    yield* this.install({ keys: validated, previous: { generation, keys: [] }, login: true });
  }

  private *install({ keys, previous, login }: {
    readonly keys: ReadonlyArray<CheckedKey>;
    readonly previous: Snapshot;
    readonly login: boolean;
  }): EffectGen<void, CacheError> {
    if (keys.length === 0) return yield* this.record(e.Option.some(previous));
    const { fs, homeDirectory } = this.input;
    const directory = yield* e.Effect.fromOption(yield* this.directory(login), failed);
    const existing = new Set((yield* fs.readDirectory(directory)).map(name => name.toLowerCase()));
    for (const key of keys) {
      const file = yield* this.file(key.organization);
      if (existing.has(path.basename(file)) || existing.has(path.basename(file) + ".pending")) return yield* failed();
    }
    const staged: CleanupKey[] = [];
    const recordCleanup = () => this.record(e.Option.some({ ...previous, cleanup: [...(previous.cleanup ?? []), ...staged] }));
    const self = this;
    const result = yield* e.Effect.result(e.Effect.gen(function* () {
      for (const key of keys) {
        const file = yield* self.file(key.organization);
        yield* e.Effect.fromOption(yield* self.directory(false), failed);
        yield* e.Effect.scoped(e.Effect.gen(function* () {
          // An unidentifiable handle must leave only an empty, never-reused name behind.
          const stagingId = crypto.randomUUID();
          const privateFile = privateStage({ file, stagingId });
          const pending = file + ".pending";
          const handle = yield* fs.open(privateFile, { flag: "wx", mode: 0o600, noFollow: true });
          // Retry only for rollback. A lookup by name could identify a substituted file.
          const inspection = yield* e.Effect.result(handle.stat);
          const info = e.Result.isSuccess(inspection) ? inspection.success : yield* handle.stat;
          const inode = yield* e.Effect.fromOption(info.ino, failed);
          if (info.type !== "File" || inode === 0n) return yield* failed();
          const receipt = { ...key, device: info.dev.toString(), inode: inode.toString() };
          const index = staged.length;
          staged.push({ ...receipt, stagingId });
          // Journal the identity before claiming the shared name or writing any bytes.
          yield* recordCleanup();
          if (e.Result.isFailure(inspection)) return yield* e.Effect.fail(inspection.failure);
          const empty = ({ entry, links }: { readonly entry: e.FileSystem.File.Info; readonly links: bigint }) =>
            owned({ key: receipt, info: entry }) && e.ByteSize.toBigInt(entry.size) === 0n && e.Option.contains(entry.nlink, links);
          yield* e.Effect.fromOption(yield* self.directory(false), failed);
          if (!empty({ entry: info, links: 1n }) || !empty({ entry: yield* fs.lstat(privateFile), links: 1n })) return yield* failed();
          yield* fs.link(privateFile, pending);
          const claimed: CleanupKey = { ...receipt, claimed: "pending" };
          staged[index] = { ...claimed, stagingId };
          yield* recordCleanup();
          if (!empty({ entry: yield* fs.lstat(privateFile), links: 2n })) return yield* failed();
          yield* fs.remove(privateFile);
          staged[index] = claimed;
          if (!empty({ entry: yield* fs.lstat(pending), links: 1n })) return yield* failed();
          yield* handle.writeAll(contents(key));
          yield* handle.sync;
        }));
      }
      for (const [index, key] of staged.entries()) {
        const file = yield* self.file(key.organization);
        yield* e.Effect.fromOption(yield* self.directory(false), failed);
        if (!(yield* self.matchesFile({ file: file + ".pending", key, single: true }))) return yield* failed();
        // A hard link fails if someone claimed the destination since the directory read.
        yield* fs.link(file + ".pending", file);
        staged[index] = { ...key, claimed: "published" };
        yield* recordCleanup();
        if (!owned({ key, info: yield* fs.lstat(file + ".pending") })) return yield* failed();
        yield* fs.remove(file + ".pending");
      }
      yield* self.sync(directory);
      yield* self.sync(jiveHomePaths(homeDirectory).jiveHome);
      yield* self.checkFiles(staged);
      const published = new Set(staged.map(key => key.organizationId));
      yield* self.record(e.Option.some({
        ...previous, keys: [...previous.keys, ...staged.map(({ claimed, ...key }) => key)],
        retry: (previous.retry ?? []).filter(key => !published.has(key.organizationId)),
      }));
    }));
    if (e.Result.isFailure(result)) {
      yield* this.remove({ keys: staged });
      yield* this.record(login ? e.Option.none() : e.Option.some(previous));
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

  /** Order requests across processes before any network read. A newer no-op also supersedes older results. */
  *beginRefresh(input: {
    readonly generation: number;
    readonly organization?: string;
  }): EffectGen<e.Option.Option<KeyRefresh>, SignInFailed> {
    const maybeSnapshot = yield* this.snapshot();
    if (e.Option.isNone(maybeSnapshot) || maybeSnapshot.value.generation !== input.generation) return e.Option.none();
    const snapshot = maybeSnapshot.value;
    const selected = (key: OrganizationPublicKey) => key.organization === input.organization;
    const maybeSelected = e.Option.fromUndefinedOr(snapshot.keys.find(selected));
    // A retry can identify a replacement, but only a published key can satisfy this request.
    const original = e.Option.isSome(maybeSelected) ? maybeSelected.value : snapshot.retry?.find(selected);
    if (input.organization !== undefined && !original && !snapshot.cleanup?.some(selected)) return e.Option.none();
    const sequence = (snapshot.sequence ?? 0) + 1;
    if (!Number.isSafeInteger(sequence)) return yield* failed();
    yield* this.record(e.Option.some({ ...snapshot, sequence }));
    const request = { generation: input.generation, sequence, maybeSelected };
    if (input.organization === undefined) return e.Option.some(request);
    return e.Option.some({
      ...request, organization: input.organization,
      maybeSelectedId: e.Option.fromUndefinedOr(original?.organizationId),
      managedNames: new Set([...snapshot.keys, ...(snapshot.retry ?? [])].map(key => key.organization)),
    });
  }

  /** Only previously published IDs participate. An access that discovers a change cannot sign with its replacement. */
  *reconcile({ request, keys, unconfirmed }: OrganizationKeySnapshot & {
    readonly request: KeyRefresh;
  }): EffectGen<e.Option.Option<OrganizationPublicKey>, CacheError> {
    const maybeSnapshot = yield* this.snapshot();
    if (e.Option.isNone(maybeSnapshot)) return e.Option.none();
    const snapshot = maybeSnapshot.value;
    const { generation, sequence, organization, maybeSelected } = request;
    if (snapshot.generation !== generation || snapshot.sequence === undefined || sequence > snapshot.sequence) return e.Option.none();
    const live = yield* e.Effect.fromOption(validateOrganizationKeys(keys), keysUnavailable);
    const byId = new Map(live.map(key => [key.organizationId, key]));
    const unavailable = new Set(Array.from(unconfirmed, name => name.toLowerCase()));
    const previous = [...snapshot.keys, ...(snapshot.retry ?? [])];
    const files = new Map(snapshot.keys.map(key => [key.organizationId, key]));
    const keep: CachedKey[] = [];
    const retry: CheckedKey[] = [];
    const cleanup: CleanupKey[] = [];
    const deferred: CleanupKey[] = [];
    for (const key of snapshot.cleanup ?? []) {
      // A failed rename may still have a receipt at the old path. Leave unrelated cleanup to its own refresh.
      if (organization === undefined || key.organization === organization || previous.some(candidate =>
        candidate.organization === organization && candidate.organizationId === key.organizationId)) cleanup.push(key);
      else deferred.push(key);
    }
    const publish: CheckedKey[] = [];
    let selected = e.Option.none<CachedKey>();
    let inspectionFailed = false;
    for (const key of previous) {
      const file = files.get(key.organizationId);
      const applies = (organization === undefined || organization === key.organization) && sequence > (key.checked ?? 0);
      const current = byId.get(key.organizationId);
      if (!applies || unavailable.has(key.organization) || (current && unavailable.has(current.organization))) {
        // An unknown result must not supersede a pending revocation.
        if (file) keep.push(file);
        else retry.push(key);
        continue;
      }
      if (file && current?.organization === file.organization && current.publicKey === file.publicKey) {
        keep.push({ ...file, checked: sequence });
        if (organization === file.organization && e.Option.exists(maybeSelected, original =>
          original.organizationId === file.organizationId && original.publicKey === file.publicKey)) {
          selected = e.Option.some(file);
        }
        continue;
      }
      if (current && file) {
        // A missing, edited or substituted source is not permission to create another file.
        const intact = yield* e.Effect.result(e.Effect.gen(() => this.checkFiles([file])));
        if (e.Result.isFailure(intact)) {
          if (intact.failure._tag === "PlatformError" && intact.failure.reason._tag !== "NotFound") {
            inspectionFailed = true;
            keep.push(file);
          } else keep.push({ ...file, checked: sequence });
          continue;
        }
      }
      if (file) cleanup.push(file);
      if (!current || previous.some(other => other.organizationId !== key.organizationId &&
          (other.organization === current.organization || other.publicKey === current.publicKey))) continue;
      const replacement = { ...current, checked: sequence };
      retry.push(replacement);
      publish.push(replacement);
    }
    const next = { generation, sequence: snapshot.sequence, keys: keep, retry, cleanup: deferred };
    // Commit losses before unlinking. Interrupted replacements can only be retried after another live check.
    if (cleanup.length) {
      yield* this.record(e.Option.some({ ...next, cleanup: [...deferred, ...cleanup] }));
      yield* this.remove({ keys: cleanup });
    }
    yield* this.record(e.Option.some(next));
    if (publish.length) yield* this.install({ keys: publish, previous: next, login: false });
    if (inspectionFailed) return yield* failed();
    if (e.Option.isNone(selected)) return e.Option.none();
    const file = selected.value;
    const checked = yield* e.Effect.result(e.Effect.gen(() => this.checkFiles([file])));
    if (e.Result.isFailure(checked)) return e.Option.none();
    return e.Option.some({ organization: file.organization, organizationId: file.organizationId, publicKey: file.publicKey });
  }

  *clear(input?: { readonly logout: true }): EffectGen<void, CacheError> {
    const maybeSnapshot = yield* this.snapshot();
    const keys = e.Option.isSome(maybeSnapshot) ? [...maybeSnapshot.value.keys, ...(maybeSnapshot.value.cleanup ?? [])] : [];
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

  private *remove({ keys, logout }: { readonly keys: ReadonlyArray<CleanupKey>; readonly logout?: boolean }): EffectGen<void, CacheError> {
    if (keys.length === 0 && !logout) return;
    const { fs } = this.input;
    const maybeDirectory = yield* this.directory(false);
    if (e.Option.isNone(maybeDirectory)) return;
    let incomplete = false;
    for (const key of keys) {
      const file = yield* this.file(key.organization);
      const pending = file + ".pending";
      // A competing link can have the same inode. Only legacy receipts without a UUID cover both names by default.
      const claimed = key.claimed ?? (key.stagingId === undefined ? "published" : "private");
      const candidates: string[] = [];
      if (claimed === "published") candidates.push(file);
      if (claimed !== "private") candidates.push(pending);
      if (key.stagingId !== undefined) candidates.push(privateStage({ file, stagingId: key.stagingId }));
      for (const candidate of candidates) {
        const info = yield* e.Effect.result(fs.lstat(candidate));
        if (e.Result.isFailure(info)) {
          if (info.failure.reason._tag !== "NotFound") incomplete = true;
          continue;
        }
        if (!owned({ key, info: info.success })) {
          if (logout && info.success.type !== "File") incomplete = true;
          continue;
        }
        // Only the shared pending name can hold a partial write. The private name is gone before writing.
        const same = yield* e.Effect.result(e.Effect.gen(() => this.matchesFile({
          file: candidate, key, single: false, content: candidate === file ? "complete" : candidate === pending ? "prefix" : "empty",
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
