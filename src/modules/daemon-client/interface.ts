import * as e from "effect";
import type { OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import type { EffectGen } from "effective-modules";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import type { NamedPipeline, NewOrganization, ProvisionAnswer } from "@/modules/jive-server/interface";
import type { DaemonRequest, DaemonResponse, SessionStatus } from "@/modules/extension-daemon/protocol";
import type { SignInFailed, SignInPage } from "@/modules/session/interface";
import type { PackageNotCreatable } from "@/modules/create-cache/interface";
import type { CompletionRequest, CompletionSnapshot } from "@/modules/completion-cache/schema";
import type { CreatablePackage, CreatablePackageVersion } from "@/modules/create-cache/schema";

/**
 * Asks `jive-daemon` on its API socket (`~/.jive/jive-daemon.sock`), for the commands that run outside it:
 * `jive org <organization> ssh`, `jive-ssh-sign` and `jive user whoami` all learn who this machine is signed in as here, so they say the
 * same thing and none of them reaches the server itself. `jive create` asks it for the create cache it holds.
 */

/** Nothing listens on the daemon's socket: the daemon is not running. */
export class DaemonNotRunning extends e.Data.TaggedError("DaemonNotRunning")<{ readonly socketPath: string }> {}

/** The daemon's socket was reached but no readable answer came back; `detail` says what happened instead. */
export class DaemonDidNotAnswer extends e.Data.TaggedError("DaemonDidNotAnswer")<{ readonly detail: string }> {}

/** The daemon answered that it could not handle the request, with its own words. */
export class DaemonRefused extends e.Data.TaggedError("DaemonRefused")<{ readonly message: string }> {}

export interface IDaemonClient {
  /** The daemon's `GetSession` answer: signed out, waiting for a sign-in, or signed in and as whom. */
  getSession(): EffectGen<SessionStatus, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /** As `getSession`, for a person asking (`WhoAmI`): a session the server confirms then lasts a day from now. */
  whoAmI(input: { readonly includeOrganizations: boolean }): EffectGen<SessionStatus, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /** Succeeds only after the installed daemon confirms personal sign-out and SSH public key cleanup. */
  signOut(): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /**
   * Asks the daemon to sign this machine in for this program (`StartSignIn`): it opens the request, or adds this
   * program to the one waiting. Answers with the page to approve it on and when it expires (epoch milliseconds).
   */
  startSignIn(): EffectGen<SignInPage & { readonly expiresAt: number }, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed>;
  /** Waits, until `until` (epoch milliseconds) and a little after, for the daemon's sign-in to store its session (`AwaitSignIn`). */
  awaitSignIn(input: { readonly until: number }): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed>;
  /**
   * Asks the daemon to provision with this machine's session, a person's, for the pipeline named (`Provision`). The
   * session token never leaves the daemon. The answer's outputs may be secret: never logged.
   */
  provision(input: {
    readonly kind: string;
    readonly instance: unknown;
    readonly pipeline: NamedPipeline;
  }): EffectGen<ProvisionAnswer, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /**
   * Asks the daemon to create an organization with this machine's session (`CreateOrganization`), and answers with its
   * Convex server's address. The session token never leaves the daemon; the server's refusal is a `DaemonRefused`.
   */
  createOrganization(organization: NewOrganization): EffectGen<{ readonly url: string }, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  chooseOrganizationRepository(input: OrganizationRepositoryRequest): EffectGen<RepositorySelection, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /** The one Jive organization whose server declares this Git host owner for the signed-in user. */
  resolveGitHostOrganization(owner: string): EffectGen<string, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /** One local snapshot for Tab. Missing private fields never trigger a remote lookup. */
  completions(input: CompletionRequest): EffectGen<CompletionSnapshot, DaemonNotRunning | DaemonDidNotAnswer>;
  /** The packages the daemon's create cache holds that `jive create` can use (`ListCreatablePackages`). */
  listCreatablePackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>, DaemonNotRunning | DaemonDidNotAnswer>;
  /** One package and its create options from the daemon's create cache (`GetCreatablePackage`), loaded there first when it holds none. */
  getCreatablePackage(input: { readonly name: string }): EffectGen<CreatablePackage, DaemonNotRunning | DaemonDidNotAnswer | PackageNotCreatable>;
  /**
   * Answers one WebAuthn create or get using an organization's passkey (`AnswerSecurityKey`), for local automated
   * browser processes.
   */
  answerSecurityKey(
    input: Omit<Extract<DaemonRequest, { readonly _tag: "AnswerSecurityKey" }>, "_tag">,
  ): EffectGen<Extract<DaemonResponse, { readonly _tag: "SecurityKeyAnswer" | "SecurityKeyRefused" }>, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /**
   * Fetches and caches `organization`'s OpenSSH public key (`GetOrganizationSshPublicKey`) via `jive-daemon`'s saved
   * session so `jive org <organization> ssh`, `jive-ssh-sign`, and the signing agent can sign with it.
   */
  getOrganizationSshPublicKey(input: { readonly organization: string }): EffectGen<OrganizationSshKey, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
}
