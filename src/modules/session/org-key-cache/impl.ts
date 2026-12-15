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
  claimed: e.Schema.optionalKey(e.Schema.Literals(["pending", "published", "final", "pending-empty", "pending-complete"])),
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
type Claim = CachedKey & (
  | { readonly stagingId: string }
  | { readonly claimed: Exclude<CleanupKey["claimed"], "published" | undefined> }
);
interface Cleanup {
  readonly retained: Snapshot;
  readonly claims: Set<Claim>;
}

const finalClaim = (key: CachedKey): Claim => ({ ...key, claimed: "final" });

// Older cleanup receipts could cover two names. Never extend a claim based on which links survived a crash.
function cleanupClaims({ stagingId, claimed, ...key }: CleanupKey): Claim[] {
  const claims: Claim[] = [];
  if (stagingId !== undefined) claims.push({ ...key, stagingId });
  if (claimed === "published" || (claimed === undefined && stagingId === undefined)) {
    claims.push(finalClaim(key), { ...key, claimed: claimed === "published" ? "pending-complete" : "pending" });
  } else if (claimed !== undefined) claims.push({ ...key, claimed });
  return claims;
}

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

  private *recordCleanup({ retained, claims }: Cleanup): EffectGen<void, SignInFailed> {
    yield* this.record(e.Option.some({ ...retained, cleanup: [...(retained.cleanup ?? []), ...claims] }));
  }

  private *unlink({ cleanup, claim, file }: {
    readonly cleanup: Cleanup;
    readonly claim: Claim;
    readonly file: string;
  }): EffectGen<void, CacheError> {
    // Retire the name before unlinking. A new link to the same inode would be indistinguishable on restart.
    const remaining = new Set(cleanup.claims);
    if (!remaining.delete(claim)) return yield* failed();
    yield* this.recordCleanup({ retained: cleanup.retained, claims: remaining });
    const removed = yield* e.Effect.result(this.input.fs.remove(file));
    if (e.Result.isFailure(removed) && removed.failure.reason._tag !== "NotFound") {
      yield* this.recordCleanup(cleanup);
      return yield* e.Effect.fail(removed.failure);
    }
    cleanup.claims.delete(claim);
    if (e.Result.isFailure(removed)) return yield* e.Effect.fail(removed.failure);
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
    const cleanup: Cleanup = { retained: previous, claims: new Set() };
    const staged: { readonly key: CachedKey; readonly pending: Claim }[] = [];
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
          const privateClaim = { ...receipt, stagingId };
          cleanup.claims.add(privateClaim);
          // Journal the identity before claiming the shared name or writing any bytes.
          yield* self.recordCleanup(cleanup);
          if (e.Result.isFailure(inspection)) return yield* e.Effect.fail(inspection.failure);
          const empty = ({ entry, links }: { readonly entry: e.FileSystem.File.Info; readonly links: bigint }) =>
            owned({ key: receipt, info: entry }) && e.ByteSize.toBigInt(entry.size) === 0n && e.Option.contains(entry.nlink, links);
          yield* e.Effect.fromOption(yield* self.directory(false), failed);
          if (!empty({ entry: info, links: 1n }) || !empty({ entry: yield* fs.lstat(privateFile), links: 1n })) return yield* failed();
          yield* fs.link(privateFile, pending);
          const emptyClaim: Claim = { ...receipt, claimed: "pending-empty" };
          cleanup.claims.add(emptyClaim);
          yield* self.recordCleanup(cleanup);
          if (!empty({ entry: yield* fs.lstat(privateFile), links: 2n })) return yield* failed();
          yield* self.unlink({ cleanup, claim: privateClaim, file: privateFile });
          if (!empty({ entry: yield* fs.lstat(pending), links: 1n })) return yield* failed();
          const writing: Claim = { ...receipt, claimed: "pending" };
          cleanup.claims.delete(emptyClaim);
          cleanup.claims.add(writing);
          yield* self.recordCleanup(cleanup);
          yield* handle.writeAll(contents(key));
          const complete: Claim = { ...receipt, claimed: "pending-complete" };
          cleanup.claims.delete(writing);
          cleanup.claims.add(complete);
          yield* self.recordCleanup(cleanup);
          yield* handle.sync;
          staged.push({ key: receipt, pending: complete });
        }));
      }
      for (const { key, pending } of staged) {
        const file = yield* self.file(key.organization);
        yield* e.Effect.fromOption(yield* self.directory(false), failed);
        if (!(yield* self.matchesFile({ file: file + ".pending", key, single: true }))) return yield* failed();
        // A hard link fails if someone claimed the destination since the directory read.
        yield* fs.link(file + ".pending", file);
        cleanup.claims.add(finalClaim(key));
        yield* self.recordCleanup(cleanup);
        if (!(yield* self.matchesFile({ file: file + ".pending", key, single: false }))) return yield* failed();
        yield* self.unlink({ cleanup, claim: pending, file: file + ".pending" });
      }
      yield* self.sync(directory);
      yield* self.sync(jiveHomePaths(homeDirectory).jiveHome);
      const installed = staged.map(({ key }) => key);
      yield* self.checkFiles(installed);
      const published = new Set(installed.map(key => key.organizationId));
      yield* self.record(e.Option.some({
        ...previous, keys: [...previous.keys, ...installed],
        retry: (previous.retry ?? []).filter(key => !published.has(key.organizationId)),
      }));
    }));
    if (e.Result.isFailure(result)) {
      yield* this.remove({ maybeCleanup: e.Option.some(cleanup) });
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
    const cleanup: Claim[] = [];
    const deferred: CleanupKey[] = [];
    for (const key of snapshot.cleanup ?? []) {
      // A failed rename may still have a receipt at the old path. Leave unrelated cleanup to its own refresh.
      if (organization === undefined || key.organization === organization || previous.some(candidate =>
        candidate.organization === organization && candidate.organizationId === key.organizationId)) cleanup.push(...cleanupClaims(key));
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
      if (file) cleanup.push(finalClaim(file));
      if (!current || previous.some(other => other.organizationId !== key.organizationId &&
          (other.organization === current.organization || other.publicKey === current.publicKey))) continue;
      const replacement = { ...current, checked: sequence };
      retry.push(replacement);
      publish.push(replacement);
    }
    const next = { generation, sequence: snapshot.sequence, keys: keep, retry, cleanup: deferred };
    // Commit losses before unlinking. Interrupted replacements can only be retried after another live check.
    if (cleanup.length) {
      yield* this.remove({ maybeCleanup: e.Option.some({ retained: next, claims: new Set(cleanup) }) });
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
    const maybeCleanup = e.Option.map(maybeSnapshot, ({ generation, keys, cleanup }) => ({
      retained: { generation, keys: [] },
      claims: new Set([...keys.map(finalClaim), ...(cleanup ?? []).flatMap(cleanupClaims)]),
    }));
    yield* this.remove({ maybeCleanup, logout: input?.logout === true });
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

  private *inspectClaim(key: Claim): EffectGen<{
    readonly file: string;
    readonly status: "owned" | "unmanaged" | "unsafe";
  }, CacheError> {
    const final = yield* this.file(key.organization);
    const file = "stagingId" in key ? privateStage({ file: final, stagingId: key.stagingId })
      : key.claimed === "final" ? final : final + ".pending";
    const info = yield* this.input.fs.lstat(file);
    if (info.type !== "File") return { file, status: "unsafe" };
    const content = "stagingId" in key || key.claimed === "pending-empty" ? "empty"
      : key.claimed === "pending" ? "prefix" : "complete";
    const matches = owned({ key, info }) && (yield* this.matchesFile({ file, key, single: false, content }));
    return { file, status: matches ? "owned" : "unmanaged" };
  }

  private *remove({ maybeCleanup, logout }: {
    readonly maybeCleanup: e.Option.Option<Cleanup>;
    readonly logout?: boolean;
  }): EffectGen<void, CacheError> {
    if (e.Option.isSome(maybeCleanup) && maybeCleanup.value.claims.size) yield* this.recordCleanup(maybeCleanup.value);
    else if (!logout) return;
    const maybeDirectory = yield* this.directory(false);
    if (e.Option.isNone(maybeDirectory)) return;
    let incomplete = false;
    if (e.Option.isSome(maybeCleanup)) {
      const cleanup = maybeCleanup.value;
      for (const claim of cleanup.claims) {
        const inspection = yield* e.Effect.result(e.Effect.gen(() => this.inspectClaim(claim)));
        if (e.Result.isFailure(inspection)) {
          if (inspection.failure._tag !== "PlatformError" || inspection.failure.reason._tag !== "NotFound") {
            incomplete = true;
            continue;
          }
        } else if (inspection.success.status === "owned") {
          if (logout) yield* e.Effect.fromOption(yield* this.directory(false), failed);
          const { file } = inspection.success;
          const removed = yield* e.Effect.result(e.Effect.gen(() => this.unlink({ cleanup, claim, file })));
          if (e.Result.isFailure(removed)) incomplete = true;
          continue;
        } else if (logout && inspection.success.status === "unsafe") incomplete = true;
        // Missing, replaced and edited entries no longer belong to this login, even when another unlink fails.
        cleanup.claims.delete(claim);
        yield* this.recordCleanup(cleanup);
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
