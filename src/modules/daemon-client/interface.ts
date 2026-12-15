import * as e from "effect";
import type { MemberOrganizations, OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import type { EffectGen } from "effective-modules";
import type { NamedPipeline, NewOrganization, ProvisionAnswer } from "@/modules/jive-server/interface";
import type { SessionStatus } from "@/modules/extension-daemon/protocol";
import type { DeclaredGitAnswer, DeclaredGitRead } from "@/modules/jive-server/declared-git-protocol";
import type { OperatorReply, OperatorRequest } from "@/modules/jive-server/operator-protocol";
import type { RepositoryAnswer, RepositoryRead } from "@/modules/organizations/repository-read";
import type { IConnectorClient } from "./connectors";
import type { IWorkflowClient } from "./workflows";
import type { SessionCheck, SignInAttempt, SignInFailed } from "@/modules/session/interface";
import type { PackageNotCreatable } from "@/modules/create-cache/interface";
import type { CreatablePackage, CreatablePackageVersion } from "@/modules/create-cache/schema";

/**
 * Asks `jive-daemon` on its API socket (`~/.jive/jive-daemon.sock`), for the commands that run outside it:
 * `jive-ssh`, `jive-ssh-sign` and `jive whoami` all learn who this machine is signed in as here, so they say the
 * same thing and none of them reaches the server itself. `jive create` asks it for the create cache it holds.
 */

/** Nothing listens on the daemon's socket: the daemon is not running. */
export class DaemonNotRunning extends e.Data.TaggedError("DaemonNotRunning")<{ readonly socketPath: string }> {}

/** The daemon's socket was reached but no readable answer came back; `detail` says what happened instead. */
export class DaemonDidNotAnswer extends e.Data.TaggedError("DaemonDidNotAnswer")<{ readonly detail: string }> {}

/** The daemon answered that it could not handle the request, with its own words. */
export class DaemonRefused extends e.Data.TaggedError("DaemonRefused")<{ readonly message: string }> {}

export interface IDaemonClient extends IConnectorClient, IWorkflowClient {
  /** The daemon's `GetSession` answer: signed out, waiting for a sign-in, or signed in and as whom. */
  getSession(input?: SessionCheck): EffectGen<SessionStatus, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /** Requires confirmation that the daemon cancelled pending personal sign-in and cleared the personal session and SSH public key cache. */
  signOut(): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /**
   * Asks the daemon to sign this machine in for this program (`StartSignIn`): it opens the request, or adds this
   * program to the one waiting. Answers with the page to approve it on and when it expires (epoch milliseconds).
   */
  startSignIn(input?: { readonly requireOrganizationKeys?: boolean }): EffectGen<SignInAttempt, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed>;
  /** Wait for this attempt's publication, with a short margin after its expiry (epoch milliseconds). */
  awaitSignIn(input: { readonly attemptId: string; readonly until: number }): EffectGen<{ readonly generation: number }, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed>;
  /**
   * Asks the daemon to provision with this machine's session, a person's, for the pipeline named (`Provision`). The
   * session token never leaves the daemon. The answer's outputs may be secret: never logged.
   */
  provision(input: { readonly kind: string; readonly instance: unknown; readonly pipeline: NamedPipeline }): EffectGen<ProvisionAnswer, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /**
   * Asks the daemon to create an organization with this machine's session (`CreateOrganization`), and answers with its
   * Convex server's address. The session token never leaves the daemon; the server's refusal is a `DaemonRefused`.
   */
  createOrganization(organization: NewOrganization): EffectGen<{ readonly url: string }, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  memberOrganizations(): EffectGen<MemberOrganizations, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  readDeclaredGit(read: DeclaredGitRead): EffectGen<DeclaredGitAnswer, "refused" | "unavailable">;
  operate(operation: OperatorRequest): EffectGen<OperatorReply>;
  readRegisteredRepositories(read: RepositoryRead): EffectGen<RepositoryAnswer, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  chooseOrganizationRepository(input: OrganizationRepositoryRequest): EffectGen<RepositorySelection, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
  /** The packages the daemon's create cache holds that `jive create` can use (`ListCreatablePackages`). */
  listCreatablePackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>, DaemonNotRunning | DaemonDidNotAnswer>;
  /** One package and its create options from the daemon's create cache (`GetCreatablePackage`), loaded there first when it holds none. */
  getCreatablePackage(input: { readonly name: string }): EffectGen<CreatablePackage, DaemonNotRunning | DaemonDidNotAnswer | PackageNotCreatable>;
  /**
   * Stores which repository's passkey answers the next npm security-key prompt (`PrepareSigningPasskey`). The npm
   * page does not name a repository. The private key stays on the organization's server; this only names the repository.
   */
  prepareSigningPasskey(input: { readonly repositoryOwner: string; readonly repositoryName: string }): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
}
