import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { JiveServerError, JiveServerRefused, Session } from "@/modules/jive-server/interface";
import type { OrganizationPublicKey } from "./org-key-cache/interface";

/**
 * This machine's session on `@jive-sh/server`, shared by the CLI, the signing agent and `jive-daemon` through one
 * owner-only file. Only `jive-daemon` signs in (`modules/machine-sign-in`): it opens one sign-in request with the
 * machine's key for every program that asks, and stores the session once the person approves it with their passkey.
 * Every other program asks the daemon (`ISignInRoute`).
 */

/** Signing in did not finish: the request expired or was claimed elsewhere, or the server could not be reached. */
export class SignInFailed extends e.Data.TaggedError("SignInFailed")<{ readonly reason: string }> {}

/** A different personal sign-in superseded a pending account check. */
export class SessionChanged extends e.Data.TaggedError("SessionChanged")<{}> {}

/** Only a direct whoami request can renew a session or request current organization names. */
export interface SessionCheck {
  readonly renew?: boolean;
  readonly includeOrganizations?: boolean;
}

export interface ConfirmedAccount {
  readonly username: string;
  readonly session: Session;
  readonly organizations?: ReadonlyArray<string>;
}

/** Who this machine is signed in to Jive as. */
export type SignedInAccount = e.Data.TaggedEnum<{
  /** No session, or one the server has ended. */
  SignedOut: {};
  /** The server honours the session and named its account just now. */
  Confirmed: ConfirmedAccount;
  /**
   * The server at `unreachableUrl` could not be reached, so the stored session stands unchecked. The username is the
   * one saved when the server last confirmed the session; a session file saved before jive kept usernames has none.
   */
  Unconfirmed: { readonly maybeUsername: e.Option.Option<string>; readonly session: Session; readonly unreachableUrl: string };
}>;
export const SignedInAccount = e.Data.taggedEnum<SignedInAccount>();

/** The generation is assigned under the session lock when this login is published. */
export interface PublishedSession extends Session {
  readonly generation: number;
}

/** A machine sign-in may finish only if no logout or other sign-in has superseded it. */
export interface PendingSignIn {
  readonly previousSession: e.Option.Option<Session>;
  adopt(session: Session): EffectGen<PublishedSession, SignInFailed>;
}

export interface ISession {
  /**
   * The person's session, whatever its saved end. Only the server can say whether it has ended.
   * Pipeline sessions are available separately to provisioning.
   */
  current(): EffectGen<e.Option.Option<Session>>;
  /** Status and member reads must distinguish a missing personal login from a failed local check. */
  readCurrent(): EffectGen<e.Option.Option<Session>, SignInFailed>;
  /** Bind a shared socket to one login. Only a legacy login has no organization key receipt. */
  signingLogin(): EffectGen<{
    readonly session: PublishedSession;
    readonly maybeKeys: e.Option.Option<ReadonlyArray<OrganizationPublicKey>>;
  }, SignInFailed>;
  /** Recheck the original personal session, including its local generation, before using a delayed response. */
  isCurrent(session: Session): EffectGen<boolean>;
  /** Publish a staged local file under the session lock. Network calls and preparation belong outside the lock. */
  publishIfCurrent(input: {
    readonly session: Session;
    readonly publish: () => EffectGen<void, e.PlatformError.PlatformError>;
  }): EffectGen<void, SignInFailed | e.PlatformError.PlatformError>;
  /** The stored session when it is a CI/CD job's, opened with `signInAsPipeline`; none for a person's. */
  currentPipeline(): EffectGen<e.Option.Option<Session>>;
  /** Signs in afresh with a passkey, replacing any stored session, through this process's `ISignInRoute`. */
  signIn(input?: { readonly requireOrganizationKeys?: boolean }): EffectGen<Session, SignInFailed>;
  /**
   * Proposed daemon integration. Reconcile the original login against a complete live directory.
   * This only confirms a local public key. The caller must still authorize the exact operation at its source.
   */
  currentOrganizationKey(input: {
    readonly generation: number;
    readonly organization: string;
  }): EffectGen<e.Option.Option<OrganizationPublicKey>, SignInFailed>;
  /** The stored session even when the server has ended it: the one a new sign-in request names so the account's phones are asked. */
  lastIssued(): EffectGen<e.Option.Option<Session>>;
  beginSignIn(): EffectGen<PendingSignIn, SignInFailed>;
  /** Stores a session `jive-daemon` just claimed, replacing any stored one. */
  adopt(session: Session): EffectGen<void, SignInFailed>;
  /**
   * Signs a CI/CD job in by exchanging its ID token for a session of its pipeline, replacing any stored session. The
   * only other way to a session; nothing here accepts a token from elsewhere.
   */
  signInAsPipeline(): EffectGen<Session, SignInFailed>;
  /**
   * An interactive caller can start sign-in when no person is signed in. The signing agent never does.
   */
  ensureSignedIn(): EffectGen<Session, SignInFailed>;
  /**
   * Asks the server whether it still honours `session` (`accounts:me`). When it does, the stored session takes the
   * end and the username the server gives; when it does not, `current` stops returning it, and the next sign-in names
   * it to the server so the account's phones are asked. Either applies only while `session` is still the one stored.
   */
  checkWithServer(session: Session, input?: { readonly renew?: boolean }): EffectGen<e.Option.Option<{ readonly username: string; readonly session: Session }>, JiveServerError>;
  /** The stored session checked with the server as `checkWithServer` does; an unreachable server leaves it unconfirmed. */
  whoIsSignedIn(input?: SessionCheck): EffectGen<SignedInAccount, JiveServerRefused | SessionChanged | SignInFailed>;
  /** Cancel pending personal sign-ins and remove the personal session and cached public keys, keeping any CI session and device credential. */
  forget(): EffectGen<void, string>;
}

/** The page the person approves a sign-in on, and how many of their phones were asked to. */
export interface SignInPage {
  readonly loginUrl: string;
  readonly approvalDevices: number;
}

export interface SignInAttempt extends SignInPage {
  readonly attemptId: string;
  readonly expiresAt: number;
}

/** How the CLI shows the person a sign-in: it prints the page and opens it. */
export interface ISignInPrompt {
  show(page: SignInPage): EffectGen<void>;
}

/**
 * How this process gets a new session. The CLI asks `jive-daemon` and waits, after which the session file holds the
 * session; inside the daemon, nothing signs in through `ISession`, so its route refuses.
 */
export interface ISignInRoute {
  signIn(input?: { readonly requireOrganizationKeys?: boolean }): EffectGen<{ readonly generation: number }, SignInFailed>;
}
