import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JIVE_API_AUDIENCE, jiveServerFailure, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import { memberOrganizationNames } from "@/modules/organizations/repository";
import { SessionChanged, SignedInAccount, SignInFailed, type ConfirmedAccount, type ISession, type PendingSignIn, type SessionCheck } from "./interface";
import type { KeyRefresh } from "./org-key-cache/impl";
import { keysUnavailable, type OrganizationKeyRefresh, type OrganizationKeySnapshot } from "./org-key-cache/interface";
import { sessionDatabaseFile, withSessionLock, type SessionLock } from "./session-lock";

/**
 * The session file. A session the server refused stays, marked `endedByServer`, so the next sign-in can name it to the
 * server, which then asks that account's phones. `username` is the account the server last confirmed the session
 * belongs to, so `jive-daemon` can say who is signed in while the server can't be reached.
 */
const StoredSession = e.Schema.Struct({
  sessionToken: e.Schema.NonEmptyString,
  expiresAt: e.Schema.Number,
  generation: e.Schema.optionalKey(e.Schema.Int),
  username: e.Schema.optionalKey(e.Schema.NonEmptyString),
  endedByServer: e.Schema.optionalKey(e.Schema.Literal(true)),
  /** A CI/CD job's session rather than a person's. */
  pipeline: e.Schema.optionalKey(e.Schema.Literal(true)),
});
const decodeStoredSession = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(StoredSession));
type StoredSession = typeof StoredSession.Type;
type LocalSession = Session & { readonly generation?: number };

// 0.29.0 rewrites a live session without its generation when it refreshes the username and expiry.
// Accept that rewrite only for the same credential, purpose and revocation state. SQLite never gets the token.
const binding = (session: StoredSession) => createHash("sha256").update(JSON.stringify({
  generation: session.generation, token: session.sessionToken, pipeline: session.pipeline === true, ended: session.endedByServer === true,
})).digest("hex");
const personal = (stored: StoredSession) => !stored.pipeline && !stored.endedByServer;
const matches = (session: LocalSession) => (stored: StoredSession) =>
  personal(stored) && stored.sessionToken === session.sessionToken &&
  session.generation !== undefined && stored.generation === session.generation;
const tokenOf = ({ sessionToken }: Session) => sessionToken;
const stagingFile = (sessionFile: string) => `${sessionFile}.pending`;
const unavailable = ({ reason }: SignInFailed) => e.Effect.as(e.Effect.logWarning(reason), e.Option.none());

export class SessionImpl extends implementing(modules.session).uses(
  modules.jiveServer,
  modules.signInRoute,
  modules.pipelineIdentity,
  OSPlatform,
  e.FileSystem.FileSystem,
) implements ISession {
  private readonly signingIn = e.Semaphore.makeUnsafe(1);

  *current(): EffectGen<e.Option.Option<Session>> {
    return yield* e.pipe(e.Effect.gen(() => this.readCurrent()), e.Effect.catchTag("SignInFailed", unavailable));
  }

  *readCurrent(): EffectGen<e.Option.Option<StoredSession>, SignInFailed> {
    return e.Option.filter((yield* this.snapshot()).session, personal);
  }

  *signingLogin(): ReturnType<ISession["signingLogin"]> {
    const self = this;
    return yield* this.locked(function* (lock) {
      const current = yield* e.Effect.fromOption(e.Option.filter(yield* self.read(lock), personal), keysUnavailable);
      const session = { ...current, generation: lock.generation };
      const maybeKeys = yield* lock.organizationKeys.agentKeys(session.generation);
      if (lock.organizationLogin && e.Option.isNone(maybeKeys)) return yield* keysUnavailable();
      return { session, maybeKeys };
    });
  }

  *isCurrent(session: LocalSession): EffectGen<boolean> {
    return e.Option.exists(yield* this.stored(), matches(session));
  }

  *publishIfCurrent({ session, publish }: Parameters<ISession["publishIfCurrent"]>[0]): ReturnType<ISession["publishIfCurrent"]> {
    const self = this;
    const result = yield* this.locked(function* (lock) {
      if (!e.Option.exists(yield* self.read(lock), matches(session))) {
        return yield* new SignInFailed({ reason: "The Jive session changed. Run the command again." });
      }
      return yield* e.Effect.result(e.Effect.gen(publish));
    });
    if (e.Result.isFailure(result)) return yield* e.Effect.fail(result.failure);
  }

  *currentPipeline(): EffectGen<e.Option.Option<Session>> {
    return e.Option.filter(yield* this.stored(), (stored) => stored.pipeline === true && stored.endedByServer !== true);
  }

  *signIn(input?: { readonly requireOrganizationKeys?: boolean }): EffectGen<Session, SignInFailed> {
    const { generation } = yield* this.dependencies.signInRoute.signIn(input);
    const self = this;
    return yield* this.locked(function* (lock) {
      const maybeSession = e.Option.filter(yield* self.read(lock), personal);
      if (e.Option.isNone(maybeSession) || maybeSession.value.generation !== generation) {
        return yield* new SignInFailed({ reason: "The session changed while signing in. Sign in again." });
      }
      if (input?.requireOrganizationKeys) yield* lock.organizationKeys.requireCurrent(generation);
      return maybeSession.value;
    });
  }

  /** Only the daemon with an injected directory can populate or refresh organization keys. */
  private *readOrganizationKeys(input: {
    readonly session: Session;
    readonly refresh?: OrganizationKeyRefresh;
  }): EffectGen<e.Option.Option<OrganizationKeySnapshot>, SignInFailed> {
    const directory = yield* e.Effect.serviceOption(modules.organizationKeyDirectory);
    if (e.Option.isNone(directory)) return e.Option.none();
    const { sessionToken, expiresAt } = input.session;
    const session = { sessionToken, expiresAt };
    return yield* e.pipe(
      e.Effect.gen(function* () {
        if (input.refresh && directory.value.refresh) return yield* directory.value.refresh({ session, ...input.refresh });
        return { keys: yield* directory.value.publicKeys(session), unconfirmed: new Set<string>() };
      }),
      e.Effect.map(e.Option.some),
      e.Effect.mapError(keysUnavailable),
    );
  }

  *currentOrganizationKey({ generation, organization }: Parameters<ISession["currentOrganizationKey"]>[0]): ReturnType<ISession["currentOrganizationKey"]> {
    const { session: current, maybeRefresh } = yield* this.snapshot({ generation, organization });
    if (e.Option.isNone(current) || e.Option.isNone(maybeRefresh) || maybeRefresh.value.organization !== organization) return e.Option.none();
    const { maybeSelectedId, managedNames } = maybeRefresh.value;
    const maybeKeys = yield* this.readOrganizationKeys({ session: current.value, refresh: { organization, maybeSelectedId, managedNames } });
    if (e.Option.isNone(maybeKeys)) return e.Option.none();
    const self = this;
    return yield* this.locked(function* (lock) {
      if (!lock.organizationLogin || !e.Option.exists(yield* self.read(lock), matches(current.value))) return e.Option.none();
      return yield* lock.organizationKeys.reconcile({ ...maybeKeys.value, request: maybeRefresh.value });
    });
  }

  *lastIssued(): EffectGen<e.Option.Option<Session>> {
    return e.Option.filter(yield* this.stored(), (stored) => !stored.pipeline);
  }

  *adopt(session: Session): EffectGen<void, SignInFailed> {
    yield* (yield* this.beginSignIn()).adopt(session);
  }

  *beginSignIn(): EffectGen<PendingSignIn, SignInFailed> {
    return yield* this.prepareSignIn(false);
  }

  private *prepareSignIn(pipeline: boolean): EffectGen<PendingSignIn, SignInFailed> {
    const self = this;
    const snapshot = yield* this.snapshot();
    return {
      previousSession: e.Option.filter(snapshot.session, (stored) => !stored.pipeline),
      *adopt({ sessionToken, expiresAt }) {
        // Resolve the complete directory outside the lock. A cancelled claim cannot publish its response.
        const maybeKeys = pipeline ? e.Option.none() : yield* self.readOrganizationKeys({ session: { sessionToken, expiresAt } });
        return yield* self.locked(function* (lock) {
          const { sessionFile } = yield* self.paths();
          const current = yield* self.readSessionFile({ lock, sessionFile });
          if (lock.generation !== snapshot.generation || (!pipeline && lock.personalLogout !== snapshot.personalLogout) ||
            !e.Equal.equals(e.Option.map(current, tokenOf), e.Option.map(snapshot.session, tokenOf))) {
            return yield* new SignInFailed({ reason: "The session changed while signing in. Sign in again." });
          }
          yield* self.removeStaging({ sessionFile });
          const generation = yield* lock.invalidate({ organizationLogin: e.Option.isSome(maybeKeys) });
          const cleared = yield* e.Effect.result(e.Effect.gen(() => lock.organizationKeys.clear()));
          if (e.Result.isFailure(cleared)) {
            if (!pipeline) return yield* e.Effect.fail(cleared.failure);
            yield* e.Effect.logWarning("Could not remove the previous login's organization public keys");
          }
          const next: StoredSession = { sessionToken, expiresAt, generation, ...(pipeline ? { pipeline: true } : {}) };
          if (e.Option.isSome(maybeKeys)) yield* lock.organizationKeys.publish({ generation, keys: maybeKeys.value.keys });
          const saved = yield* e.Effect.result(e.Effect.gen(function* () {
            yield* self.store(next);
            yield* lock.bind(binding(next));
          }));
          if (e.Result.isFailure(saved)) {
            if (e.Option.isSome(maybeKeys)) yield* lock.organizationKeys.clear();
            return yield* e.Effect.fail(saved.failure);
          }
          return { sessionToken, expiresAt, generation };
        });
      },
    };
  }

  *signInAsPipeline(): EffectGen<Session, SignInFailed> {
    const { jiveServer, pipelineIdentity } = this.dependencies;
    const pending = yield* this.prepareSignIn(true);
    const idToken = yield* e.pipe(
      e.Effect.gen(() => pipelineIdentity.idToken(JIVE_API_AUDIENCE)),
      e.Effect.mapError((reason) => new SignInFailed({ reason })),
    );
    const session = yield* e.pipe(
      e.Effect.gen(() => jiveServer.signInPipeline(idToken)),
      e.Effect.mapError((error) => new SignInFailed({ reason: jiveServerFailure(error) })),
    );
    yield* pending.adopt(session);
    return session;
  }

  *ensureSignedIn(): EffectGen<Session, SignInFailed> {
    const self = this;
    return yield* e.Semaphore.withPermits(this.signingIn, 1)(e.Effect.gen(function* () {
      // Read inside the permit: a caller that waited behind a sign-in finds the session it stored.
      const { session } = yield* self.snapshot();
      if (e.Option.isSome(session) && session.value.pipeline) {
        return yield* new SignInFailed({ reason: "A pipeline session cannot be used as a personal login." });
      }
      return e.Option.isSome(session) && personal(session.value) ? session.value : yield* self.signIn();
    }));
  }

  *checkWithServer(session: LocalSession, input?: { readonly renew?: boolean }): EffectGen<e.Option.Option<ConfirmedAccount>, JiveServerError> {
    const initial = e.Option.filter(yield* this.stored(), matches(session));
    if (e.Option.isNone(initial)) return e.Option.none();
    return yield* e.pipe(
      e.Effect.gen(() => this.checkAccount(initial.value, { renew: input?.renew === true })),
      e.Effect.catchTag("SignInFailed", unavailable),
    );
  }

  private *checkAccount(session: StoredSession, input?: SessionCheck & { readonly refresh?: KeyRefresh }): EffectGen<e.Option.Option<ConfirmedAccount>, JiveServerError | SignInFailed> {
    const self = this;
    const { jiveServer } = this.dependencies;
    let maybeAccount = yield* jiveServer.accountOf(session, { renew: input?.renew === true });
    let maybeOrganizations = e.Option.none<ReadonlyArray<string>>();
    let maybeKeys = e.Option.none<OrganizationKeySnapshot>();
    if (input?.renew && input.includeOrganizations && e.Option.isSome(maybeAccount)) {
      if (!e.Option.exists(yield* this.readCurrent(), matches(session))) return e.Option.none();
      const renewed = { sessionToken: session.sessionToken, expiresAt: maybeAccount.value.sessionExpiresAt };
      const directory = yield* e.pipe(
        e.Effect.gen(() => jiveServer.memberOrganizations(renewed)),
        e.Effect.timeout(e.Duration.seconds(5)),
        e.Effect.result,
      );
      if (e.Result.isSuccess(directory)) {
        maybeOrganizations = e.Option.some(memberOrganizationNames(directory.success));
        // Names alone cannot establish identity. An unavailable key directory does not mean revocation.
        if (!e.Option.exists(yield* this.readCurrent(), matches(session))) return e.Option.none();
        if (input.refresh) maybeKeys = yield* e.pipe(
          e.Effect.gen(() => this.readOrganizationKeys({ session: renewed, refresh: {} })),
          e.Effect.timeout(e.Duration.seconds(5)),
          e.Effect.catch(() => e.Effect.succeed(e.Option.none())),
        );
      } else if (directory.failure._tag === "JiveServerRefused") {
        // The directory can refuse a live account or a session revoked since renewal. Only accounts:me can tell.
        if (!e.Option.exists(yield* this.readCurrent(), matches(session))) return e.Option.none();
        maybeAccount = yield* jiveServer.accountOf(renewed, { renew: false });
      }
    }
    const confirmed = e.Option.map(maybeAccount, ({ username, sessionExpiresAt }) => ({
      username, session: { sessionToken: session.sessionToken, expiresAt: sessionExpiresAt },
    }));
    // Check the original generation after all network reads. Never cache memberships.
    const updated = yield* this.locked(function* (lock) {
      const current = e.Option.filter(yield* self.read(lock), matches(session));
      if (e.Option.isNone(current)) return e.Option.none();
      const stored = current.value;
      if (e.Option.isNone(confirmed)) {
        const ended = { ...stored, endedByServer: true } as const;
        // Retire this credential before touching the file. An already requested replacement can still finish.
        yield* lock.bind(binding(ended));
        yield* e.pipe(
          e.Effect.gen(() => self.store(ended)),
          e.Effect.catchTag("PlatformError", () => e.Effect.logWarning("Could not cache the end of the Jive session on this machine")),
        );
        yield* lock.organizationKeys.clear();
        return e.Option.none();
      }
      if (lock.organizationLogin && input?.refresh && e.Option.isSome(maybeKeys)) {
        yield* lock.organizationKeys.reconcile({ ...maybeKeys.value, request: input.refresh });
      }
      const { username, session: renewed } = confirmed.value;
      if (stored.expiresAt !== session.expiresAt && stored.expiresAt > renewed.expiresAt) {
        return e.Option.some({ username, session: { sessionToken: stored.sessionToken, expiresAt: stored.expiresAt } });
      }
      const cached = yield* e.Effect.result(e.Effect.gen(() => self.store({ ...stored, ...renewed, username })));
      if (e.Result.isFailure(cached)) {
        // A legacy writer can replace the file without taking this lock. Never log a filesystem diagnostic.
        yield* e.Effect.logWarning("Could not cache the confirmed Jive account on this machine");
        if (!e.Option.exists(yield* self.read(lock), matches(session))) return e.Option.none();
      }
      return confirmed;
    });
    if (e.Option.isNone(maybeOrganizations)) return updated;
    const organizations = maybeOrganizations.value;
    return e.Option.map(updated, (account) => ({ ...account, organizations }));
  }

  *whoIsSignedIn(input?: SessionCheck): ReturnType<ISession["whoIsSignedIn"]> {
    const { session: stored, maybeRefresh } = yield* this.snapshot(input?.renew && input.includeOrganizations ? {} : undefined);
    const maybeStored = e.Option.filter(stored, personal);
    if (e.Option.isNone(maybeStored)) return SignedInAccount.SignedOut();
    const session = maybeStored.value;
    const check = e.Option.isSome(maybeRefresh) ? { ...input, refresh: maybeRefresh.value } : input;
    const checked = yield* e.Effect.result(e.Effect.gen(() => this.checkAccount(session, check)));
    if (e.Result.isSuccess(checked) && e.Option.isSome(checked.success)) return SignedInAccount.Confirmed(checked.success.value);
    if (e.Result.isFailure(checked) && checked.failure._tag === "SignInFailed") return yield* checked.failure;

    // A stale result, even an offline fallback or refusal, says nothing about the replacement account.
    const maybeCurrent = yield* this.readCurrent();
    if (e.Option.isNone(maybeCurrent)) return SignedInAccount.SignedOut();
    const current = maybeCurrent.value;
    if (!matches(session)(current)) return yield* new SessionChanged();
    if (e.Result.isSuccess(checked)) return SignedInAccount.SignedOut();
    if (checked.failure._tag !== "JiveServerUnreachable") return yield* checked.failure;
    return SignedInAccount.Unconfirmed({
      maybeUsername: e.Option.fromUndefinedOr(current.username),
      session: { sessionToken: current.sessionToken, expiresAt: current.expiresAt },
      unreachableUrl: checked.failure.url,
    });
  }

  *forget(): ReturnType<ISession["forget"]> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { jiveHome, sessionFile } = yield* this.paths();
    const self = this;
    const cleanup = yield* e.pipe(
      e.Effect.gen(function* () {
        yield* self.checkLogoutEntry({ file: jiveHome, type: "Directory" });
        yield* self.checkLogoutEntry({ file: sessionDatabaseFile(sessionFile), type: "File" });
      }),
      e.Effect.andThen(e.Effect.gen(() => this.locked(function* (lock) {
        yield* self.checkLogoutEntry({ file: sessionFile, type: "File" });
        const current = yield* self.readSessionFile({ lock, sessionFile });
        const pipeline = e.Option.isSome(current) && current.value.pipeline === true;
        if (pipeline) {
          // Cancel even a claim already queued on this lock, without rewriting the job's session file.
          yield* lock.keepPipeline(binding(current.value));
        } else yield* lock.invalidate();
        // Neither an unsafe staging entry nor a failed unlink may prevent cancellation or key cleanup.
        const staged = yield* e.Effect.result(e.Effect.gen(() => self.removeStaging({ sessionFile })));
        const removed = yield* e.Effect.result(e.Effect.gen(function* () {
          if (pipeline) return;
          yield* fs.remove(sessionFile, { force: true });
          yield* self.syncDirectory(sessionFile);
        }));
        const keys = yield* e.Effect.result(e.Effect.gen(() => lock.organizationKeys.clear({ logout: true })));
        if (e.Result.isFailure(removed)) return yield* e.Effect.fail(removed.failure);
        return { stagingRemoved: e.Result.isSuccess(staged), keysCleared: e.Result.isSuccess(keys) };
      }))),
      e.Effect.mapError(() => "Could not remove the saved Jive session on this machine"),
    );
    if (!cleanup.stagingRemoved && !cleanup.keysCleared) {
      return yield* e.Effect.fail("Could not remove the Jive session staging file or all cached Jive SSH public keys on this machine");
    }
    if (!cleanup.stagingRemoved) return yield* e.Effect.fail("Could not remove the Jive session staging file on this machine");
    if (!cleanup.keysCleared) return yield* e.Effect.fail("Could not remove all cached Jive SSH public keys on this machine");
  }

  private *entry(file: string): EffectGen<e.Option.Option<e.FileSystem.File.Info>, e.PlatformError.PlatformError> {
    const entry = yield* e.Effect.result(this.getDependency(e.FileSystem.FileSystem).lstat(file));
    if (e.Result.isFailure(entry)) {
      if (entry.failure.reason._tag === "NotFound") return e.Option.none();
      return yield* e.Effect.fail(entry.failure);
    }
    return e.Option.some(entry.success);
  }

  private *checkLogoutEntry({ file, type }: {
    readonly file: string;
    readonly type: "Directory" | "File";
  }): EffectGen<void, SignInFailed | e.PlatformError.PlatformError> {
    if (e.Option.exists(yield* this.entry(file), info => info.type !== type)) {
      return yield* new SignInFailed({ reason: "Unexpected entry in the saved Jive session" });
    }
  }

  private *removeStaging({ sessionFile, ignoreUnsafe }: {
    readonly sessionFile: string;
    readonly ignoreUnsafe?: true;
  }): EffectGen<void, SignInFailed | e.PlatformError.PlatformError> {
    const file = stagingFile(sessionFile);
    const maybeEntry = yield* this.entry(file);
    if (e.Option.isNone(maybeEntry)) return;
    // Reads can still use the committed session. Adoption must reject an unsafe entry before retiring it.
    if (maybeEntry.value.type !== "File" || !e.Option.contains(maybeEntry.value.nlink, 1n)) {
      if (ignoreUnsafe) return;
      return yield* new SignInFailed({ reason: "Unexpected entry in the saved Jive session" });
    }
    yield* this.getDependency(e.FileSystem.FileSystem).remove(file, { force: true });
  }

  private *locked<A>(run: (lock: SessionLock) => EffectGen<A, SignInFailed | e.PlatformError.PlatformError>): EffectGen<A, SignInFailed> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const homeDirectory = yield* this.dependencies.OSPlatform.getHomeDirectory();
    const { jiveHome, sessionFile } = jiveHomePaths(homeDirectory);
    const failed = () => new SignInFailed({ reason: "Could not update the saved Jive session on this machine" });
    yield* e.pipe(fs.makeDirectory(jiveHome, { recursive: true, mode: 0o700 }), e.Effect.mapError(failed));
    return yield* withSessionLock({
      sessionFile, homeDirectory, fs,
      *run(lock) {
        return yield* e.pipe(
          e.Effect.gen(() => run(lock)),
          e.Effect.catchTag("PlatformError", () => e.Effect.fail(failed())),
        );
      },
    });
  }

  private *snapshot(refresh?: { readonly generation?: number; readonly organization?: string }) {
    const self = this;
    return yield* this.locked(function* (lock) {
      const session = yield* self.read(lock);
      const maybeRefresh = refresh && lock.organizationLogin && e.Option.isSome(lock.maybeBinding) &&
        e.Option.exists(session, personal) && (refresh.generation === undefined || refresh.generation === lock.generation)
        ? yield* lock.organizationKeys.beginRefresh({ ...refresh, generation: lock.generation })
        : e.Option.none<KeyRefresh>();
      return { generation: lock.generation, personalLogout: lock.personalLogout, session, maybeRefresh };
    });
  }

  private *stored(): EffectGen<e.Option.Option<StoredSession>> {
    return yield* e.pipe(
      e.Effect.gen(() => this.snapshot()),
      e.Effect.map(({ session }) => session),
      e.Effect.catchTag("SignInFailed", unavailable),
    );
  }

  private *read(lock: SessionLock): EffectGen<e.Option.Option<StoredSession>, SignInFailed | e.PlatformError.PlatformError> {
    const { sessionFile } = yield* this.paths();
    yield* this.removeStaging({ sessionFile, ignoreUnsafe: true });
    return yield* this.readSessionFile({ lock, sessionFile });
  }

  private *readSessionFile({ lock, sessionFile }: {
    readonly lock: SessionLock;
    readonly sessionFile: string;
  }): EffectGen<e.Option.Option<StoredSession>, SignInFailed> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const contents = yield* e.Effect.result(fs.readFileString(sessionFile));
    if (e.Result.isFailure(contents) && contents.failure.reason._tag === "NotFound") return e.Option.none();
    const decoded = e.Option.flatMap(e.Result.getSuccess(contents), decodeStoredSession);
    if (e.Option.isNone(decoded)) return yield* new SignInFailed({ reason: "Could not read the saved Jive session on this machine" });
    const { generation } = lock;
    if (decoded.value.generation !== undefined && decoded.value.generation !== generation) return e.Option.none();
    const stored = { ...decoded.value, generation };
    // Only a machine that has never replaced or removed a session can import an arbitrary legacy file.
    if (e.Option.isSome(lock.maybeBinding)) {
      if (lock.maybeBinding.value !== binding(stored)) return e.Option.none();
    } else if (generation !== 0) return e.Option.none();
    return e.Option.some(stored);
  }

  /** Written beside the target and renamed over it, so the file is never half-written or readable by others. */
  private *store(session: typeof StoredSession.Type): EffectGen<void, e.PlatformError.PlatformError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { sessionFile } = yield* this.paths();
    const staging = stagingFile(sessionFile);
    let created = false;
    yield* e.pipe(
      e.Effect.scoped(e.Effect.gen(function* () {
        const file = yield* fs.open(staging, { flag: "wx", mode: 0o600 });
        created = true;
        yield* file.writeAll(new TextEncoder().encode(`${JSON.stringify(session)}\n`));
        yield* file.sync;
      })),
      e.Effect.andThen(fs.rename(staging, sessionFile)),
      e.Effect.onError(() => created ? e.Effect.ignore(e.Effect.gen(() => this.removeStaging({ sessionFile }))) : e.Effect.void),
    );
    yield* this.syncDirectory(sessionFile);
  }

  private *syncDirectory(sessionFile: string): EffectGen<void, e.PlatformError.PlatformError> {
    if (process.platform === "win32") return;
    const fs = this.getDependency(e.FileSystem.FileSystem);
    yield* e.Effect.scoped(e.Effect.flatMap(fs.open(path.dirname(sessionFile)), (directory) => directory.sync));
  }

  private *paths() {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
  }
}
