import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JIVE_API_AUDIENCE, jiveServerFailure, type JiveServerError, type JiveServerRefused, type Session } from "@/modules/jive-server/interface";
import { ciDeployment } from "@/modules/jive-server/ci-exchange";
import { CiJobSessions, type CiJobSession } from "./ci-job";
import { SignedInAccount, SignInFailed, type ISession } from "./interface";
import { SessionFiles } from "./files";

/**
 * The session file. A session the server refused stays, marked `endedByServer`, so the next sign-in can name it to the
 * server, which then asks that account's phones. `username` is the account the server last confirmed the session
 * belongs to, so `jive-daemon` can say who is signed in while the server can't be reached.
 */
const StoredSession = e.Schema.Struct({
  sessionToken: e.Schema.NonEmptyString,
  expiresAt: e.Schema.Number,
  username: e.Schema.OptionFromOptionalKey(e.Schema.NonEmptyString),
  endedByServer: e.Schema.OptionFromOptionalKey(e.Schema.Literal(true)),
  /** A CI/CD job's session rather than a person's. */
  pipeline: e.Schema.OptionFromOptionalKey(e.Schema.Literal(true)),
});
const decodeStoredSession = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(StoredSession));
const encodeStoredSession = e.Schema.encodeEffect(e.Schema.fromJsonString(StoredSession));
const UNMARKED = { username: e.Option.none(), endedByServer: e.Option.none(), pipeline: e.Option.none() };
const isPersonal = (stored: typeof StoredSession.Type): boolean => e.Option.isNone(stored.pipeline);
const isPerson = (stored: typeof StoredSession.Type): boolean => e.Option.isNone(stored.endedByServer) && isPersonal(stored);

const sessionOf = ({ sessionToken, expiresAt }: Session): Session => ({ sessionToken, expiresAt });

export class SessionImpl
  extends implementing(modules.session).uses(modules.jiveServer, modules.signInRoute, modules.pipelineIdentity, OSPlatform, e.FileSystem.FileSystem)
  implements ISession
{
  private readonly signingIn = e.Semaphore.makeUnsafe(1);

  *current(): EffectGen<e.Option.Option<Session>> {
    return e.Option.map(yield* this.activeSession(), sessionOf);
  }

  *currentUser(): EffectGen<e.Option.Option<Session>> {
    return e.Option.map(e.Option.filter(yield* this.stored(), isPerson), sessionOf);
  }

  *currentPipeline(): EffectGen<e.Option.Option<Session>> {
    return e.Option.map(
      e.Option.filter(yield* this.activeSession(), (stored) => e.Option.isSome(stored.pipeline)),
      sessionOf,
    );
  }

  /** Unlike renewable personal sessions, a pipeline credential has a fixed deadline. */
  private *activeSession(): EffectGen<e.Option.Option<typeof StoredSession.Type>> {
    const now = yield* e.Clock.currentTimeMillis;
    return e.Option.filter(
      yield* this.stored(),
      (stored) => e.Option.isNone(stored.endedByServer) && (e.Option.isNone(stored.pipeline) || stored.expiresAt > now),
    );
  }

  *signIn(): EffectGen<Session, SignInFailed> {
    yield* this.dependencies.signInRoute.signIn();
    const maybeSession = yield* this.currentUser();
    if (e.Option.isNone(maybeSession)) return yield* new SignInFailed({ reason: "jive-daemon finished signing in but no session was stored" });
    return maybeSession.value;
  }

  *lastIssued(): EffectGen<e.Option.Option<Session>> {
    return e.Option.map(e.Option.filter(yield* this.stored(), isPersonal), sessionOf);
  }

  *adopt(session: Session): EffectGen<void, SignInFailed> {
    yield* (yield* this.files()).locked(() => this.store({ ...UNMARKED, ...sessionOf(session) }));
  }

  private jobSessions() {
    return new CiJobSessions(this.getDependency(e.FileSystem.FileSystem), this.dependencies.OSPlatform);
  }

  *currentCiJob(organization: string): EffectGen<e.Option.Option<CiJobSession>> {
    return yield* this.jobSessions().current(organization);
  }

  *signInCiJob(): EffectGen<CiJobSession, SignInFailed> {
    const organization = e.Option.getOrElse(yield* this.dependencies.OSPlatform.readEnv("JIVE_ORGANIZATION"), () => "");
    return yield* this.jobSessions().replace(organization, (repositoryId) => this.exchangeCiJob(organization, repositoryId));
  }

  private *exchangeCiJob(organization: string, repositoryId: string): EffectGen<CiJobSession, SignInFailed> {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(organization)) {
      return yield* new SignInFailed({ reason: "Set JIVE_ORGANIZATION to the organization's name for this job" });
    }
    const { OSPlatform: os, pipelineIdentity, jiveServer } = this.dependencies;
    const maybeUrl = e.Option.flatMap(yield* os.readEnv("JIVE_ORGANIZATION_HTTP_URL"), ciDeployment);
    if (e.Option.isNone(maybeUrl)) {
      return yield* new SignInFailed({ reason: "The trusted workflow must set JIVE_ORGANIZATION_HTTP_URL to the organization's HTTPS Convex site origin" });
    }
    const url = maybeUrl.value;
    const idToken = yield* e.pipe(
      e.Effect.gen(() => pipelineIdentity.idToken(`jive-organization:${organization}`)),
      e.Effect.mapError(() => new SignInFailed({ reason: "GitHub did not issue an ID token. Check that the job has id-token: write" })),
    );
    const session = yield* e.pipe(
      e.Effect.gen(() => jiveServer.exchangeCiJob({ url, idToken, repositoryId })),
      e.Effect.mapError(() => new SignInFailed({ reason: "The organization did not issue a valid session for this job" })),
    );
    return { organization, url, sessionToken: session.sessionToken, expiresAt: session.expiresAt };
  }

  *signInAsPipeline(): EffectGen<Session, SignInFailed> {
    const { jiveServer, pipelineIdentity } = this.dependencies;
    const idToken = yield* e.pipe(
      e.Effect.gen(() => pipelineIdentity.idToken(JIVE_API_AUDIENCE)),
      e.Effect.mapError((reason) => new SignInFailed({ reason })),
    );
    const session = yield* e.pipe(
      e.Effect.gen(() => jiveServer.signInPipeline(idToken)),
      e.Effect.mapError((error) => new SignInFailed({ reason: jiveServerFailure(error) })),
    );
    yield* (yield* this.files()).locked(() => this.store({ ...UNMARKED, ...session, pipeline: e.Option.some(true) }));
    return session;
  }

  *ensureSignedIn(): EffectGen<Session, SignInFailed> {
    return yield* e.Semaphore.withPermits(
      this.signingIn,
      1,
    )(
      e.Effect.gen({ self: this }, function* () {
        // Read inside the permit: a caller that waited behind a sign-in finds the session it stored.
        const maybeSession = yield* this.currentUser();
        return e.Option.isSome(maybeSession) ? maybeSession.value : yield* this.signIn();
      }),
    );
  }

  *checkWithServer(
    session: Session,
    input: { readonly renew: boolean },
  ): EffectGen<e.Option.Option<{ readonly username: string; readonly session: Session }>, JiveServerError> {
    if (!e.Option.exists(yield* this.currentUser(), (current) => current.sessionToken === session.sessionToken)) return e.Option.none();
    return yield* this.checkPerson(session, input);
  }

  private *checkPerson(session: Session, input: { readonly renew: boolean }): ReturnType<ISession["checkWithServer"]> {
    const maybeAccount = yield* this.dependencies.jiveServer.accountOf(session, input);
    const renewed = {
      sessionToken: session.sessionToken,
      expiresAt: e.Option.match(maybeAccount, { onNone: () => session.expiresAt, onSome: ({ sessionExpiresAt }) => sessionExpiresAt }),
    };
    const checked = e.Option.match(maybeAccount, {
      onNone: () => ({ ...UNMARKED, ...renewed, endedByServer: e.Option.some(true as const) }),
      onSome: ({ username }) => ({ ...UNMARKED, ...renewed, username: e.Option.some(username) }),
    });
    // A delayed account check must never put a signed-out session back or turn a job into a personal session.
    const files = yield* this.files();
    const readStored = () => this.stored();
    const writeStored = (value: typeof StoredSession.Type) => this.store(value);
    yield* e.pipe(
      e.Effect.gen(() =>
        files.locked(function* () {
          const maybeStored = yield* readStored();
          if (e.Option.isSome(maybeStored) && isPerson(maybeStored.value) && maybeStored.value.sessionToken === session.sessionToken) {
            yield* writeStored(checked);
          }
        }),
      ),
      e.Effect.catchTag("SignInFailed", ({ reason }) => e.Effect.logWarning(reason)),
    );
    return e.Option.map(maybeAccount, ({ username }) => ({ username, session: renewed }));
  }

  *whoIsSignedIn({ renew }: { readonly renew: boolean }): EffectGen<SignedInAccount, JiveServerRefused> {
    const maybeStored = e.Option.filter(yield* this.stored(), isPerson);
    if (e.Option.isNone(maybeStored)) return SignedInAccount.SignedOut();
    const stored = maybeStored.value;
    const session = sessionOf(stored);
    return yield* e.pipe(
      e.Effect.gen(() => this.checkPerson(session, { renew })),
      e.Effect.map(
        e.Option.match({
          onNone: () => SignedInAccount.SignedOut(),
          onSome: (account) => SignedInAccount.Confirmed(account),
        }),
      ),
      e.Effect.catchTag("JiveServerUnreachable", ({ url }) =>
        e.Effect.succeed(
          SignedInAccount.Unconfirmed({
            maybeUsername: stored.username,
            session,
            unreachableUrl: url,
          }),
        ),
      ),
    );
  }

  *forget(input: { readonly clearKeys: boolean }): EffectGen<void, SignInFailed> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { sessionFile } = yield* this.paths();
    const files = yield* this.files();
    yield* files.locked(function* () {
      if (yield* files.hasEntry(sessionFile, "File")) {
        // Failure to read a job's session must not be treated as permission to remove it.
        const failed = () => new SignInFailed({ reason: "Could not remove the saved Jive session on this machine" });
        const text = yield* e.pipe(fs.readFileString(sessionFile), e.Effect.mapError(failed));
        const maybeStored = decodeStoredSession(text);
        if (e.Option.isNone(maybeStored)) return yield* failed();
        if (isPersonal(maybeStored.value)) yield* e.pipe(fs.remove(sessionFile), e.Effect.mapError(failed));
      }
      if (input.clearKeys) yield* files.clearKeys();
    });
  }

  /** The session file's session, the server's ended one included. */
  private *stored(): EffectGen<e.Option.Option<typeof StoredSession.Type>> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { sessionFile } = yield* this.paths();
    return e.Option.flatMap(yield* e.Effect.option(fs.readFileString(sessionFile)), decodeStoredSession);
  }

  /** Written beside the target and renamed over it, so the file is never half-written or readable by others. */
  private *store(session: typeof StoredSession.Type): EffectGen<void, SignInFailed> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { sessionFile } = yield* this.paths();
    const staging = `${sessionFile}.${process.pid}.tmp`;
    yield* e.pipe(
      e.Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(sessionFile), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(staging, `${yield* encodeStoredSession(session)}\n`, { mode: 0o600 });
        yield* fs.chmod(staging, 0o600);
        yield* fs.rename(staging, sessionFile);
      }),
      e.Effect.mapError((error) => new SignInFailed({ reason: `could not save the session to ${sessionFile}: ${error.message}` })),
    );
  }

  private *paths() {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
  }

  private *files() {
    return new SessionFiles(this.getDependency(e.FileSystem.FileSystem), yield* this.paths());
  }
}
