import type { CompletionIndex, WorkflowSummaries } from "./completion";
import type { WorkflowCounts, WorkflowRequest, WorkflowTask, WorkflowTaskRequest } from "./organization-workflows";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import type { GitIdentity } from "@/modules/git/identity";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import type { PendingOrganizationChallenge } from "./organization-two-factor";
import type { Memberships } from "./memberships";
import type { OrganizationIdentity } from "./organization-domain";
import type { OrganizationPasskey } from "./organization-keys";
import type { CreatedTask, CreateTaskRequest, MoveTaskRequest, TaskMove, WorkflowMutationReferences } from "./workflow-mutations";
import type { WorkflowPageRequest, WorkflowTaskRows } from "./workflow-task-pages";
import type { CiJobSession } from "@/modules/session/ci-job";
import type { ConnectRequest, ConnectResult, DisconnectResult, DiscoverResult, OnRequest, OnResult } from "./organization-connectors";
import type {
  DeployingRepository,
  PendingGitHostConnectionSummary,
  PendingGitHostConnector,
  PendingGitHostRepositoriesResult,
  PendingGitHostSignInResult,
} from "./org-init";

/**
 * The calls jive makes to `@jive-sh/server`, Jive's Convex backend. Every call that acts for a person takes a session
 * token and nothing else; a program gets one by claiming a sign-in request the person approved on jive.sh.
 */

/** A sign-in request this program opened. Only this program ever holds the claim secret. */
export interface OpenedSignInRequest {
  readonly requestId: string;
  readonly claimSecret: string;
  readonly loginUrl: string;
  readonly expiresAt: number;
  /** How many of the account's phones the server asked to approve it; 0 when it knows none, or the server predates it. */
  readonly approvalDevices: number;
}

/**
 * A program's session on the server: the token every call takes, and when the server last said it ends. Each use of a
 * person's session moves its end on, so a saved `expiresAt` can be in the past while the server still honours it.
 */
/** One program that asked to sign in: its process chain as program names, oldest ancestor first, the direct caller last. */
export interface SignInCaller {
  readonly executableNames: ReadonlyArray<string>;
}

export interface Session {
  readonly sessionToken: string;
  readonly expiresAt: number;
}

/** Whose a live session is, and when it ends unless used before then: each use moves its end a day on. */
export interface SessionAccount {
  readonly username: string;
  readonly sessionExpiresAt: number;
}

export type SignInClaim = e.Data.TaggedEnum<{
  Pending: {};
  Approved: { readonly session: Session };
  /** Unknown, expired or already claimed: the server answers the same for each. */
  Gone: {};
}>;
export const SignInClaim = e.Data.taggedEnum<SignInClaim>();

/**
 * The pipeline a person provisions for: the code repository it deploys from, which must be registered to an organization
 * their account owns, and the GitHub Actions environment, which a kind that needs none leaves out.
 */
export interface NamedPipeline {
  readonly repository: GitHubRepositoryName;
  readonly maybeEnvironment: e.Option.Option<string>;
}

/** What came of connecting a system: whose account it is now, or why not. Never a credential. */
export type SystemConnection = e.Data.TaggedEnum<{
  Connected: {
    readonly account: string;
    readonly maybePreviousNotEnded: e.Option.Option<string>;
  };
  Refused: { readonly reason: string };
}>;
export const SystemConnection = e.Data.taggedEnum<SystemConnection>();

/** What `provision` answers about one resource instance (docs/jive_server_provision_api.md, section 2). */
export type ProvisionAnswer = e.Data.TaggedEnum<{
  /** `outputs`: what the caller needs to use the instance (a convex-deployment's url and deployKey), `{}` when the kind has none. May be secret. */
  Ready: {
    readonly instanceId: string;
    readonly outputs: Readonly<Record<string, string>>;
  };
  InProgress: { readonly retryAfterSeconds: number };
  /** The outside system wants a person first, on its own page. */
  PersonNeeded: { readonly reason: string; readonly url: string };
  /** The organization's passkey must answer `url`. `maybePasskeyId` is none until the organization has registered one for `rpId`. */
  PasskeyApproval: {
    readonly reason: string;
    readonly url: string;
    readonly rpId: string;
    readonly maybePasskeyId: e.Option.Option<string>;
  };
  Refused: { readonly reason: string };
}>;
export const ProvisionAnswer = e.Data.taggedEnum<ProvisionAnswer>();

/** A new organization's Convex server: one Jive creates and runs, or one the person runs, with the key that lets Jive deploy to it. */
export type ConvexServerChoice =
  | { readonly hosting: "managed" }
  | {
      readonly hosting: "selfHosted";
      readonly url: string;
      readonly adminKey: string;
    };

/** What creating an organization takes. Its admin key, when it has one, is never logged. */
export interface NewOrganization {
  readonly name: string;
  readonly convexServer: ConvexServerChoice;
}

/**
 * No answer came from the server at `url`: offline, DNS, TLS or a dropped connection. `transportFailure` is the HTTP
 * client's own name for it (`TransportError`). Never carries a token, claim secret or signature.
 */
export class JiveServerUnreachable extends e.Data.TaggedError("JiveServerUnreachable")<{
  readonly call: string;
  readonly url: string;
  readonly transportFailure: string;
}> {}

/** The server answered, but with an error or in a shape jive doesn't read. Never carries a token, claim secret or signature. */
export class JiveServerRefused extends e.Data.TaggedError("JiveServerRefused")<{
  readonly call: string;
  readonly reason: string;
}> {}

export type JiveServerError = JiveServerUnreachable | JiveServerRefused;

/** What went wrong with a server call, in words for a log or a person. */
export function jiveServerFailure(error: JiveServerError): string {
  switch (error._tag) {
    case "JiveServerUnreachable":
      return `could not reach ${error.url}: ${error.transportFailure}`;
    case "JiveServerRefused":
      return error.reason;
  }
}

export interface CiConnectorRequest {
  readonly organization: string;
  readonly session: CiJobSession;
}

export interface WorkflowPageInput {
  readonly organization: string;
  readonly request: WorkflowPageRequest;
}

/** The audience a CI/CD job's ID token is minted for: it names Jive's API, whichever deployment serves it. */
export const JIVE_API_AUDIENCE = "https://api.jive.sh";

export interface IJiveServer {
  /** Public data only, fetched without any machine or user credential. */
  completionIndex(): EffectGen<CompletionIndex, JiveServerError>;
  listOrganizationWorkflows(input: { readonly session: Session; readonly organization: string }): EffectGen<WorkflowSummaries, JiveServerError>;
  organizationWorkflowCounts(input: WorkflowRequest & { readonly session: Session }): EffectGen<WorkflowCounts, JiveServerError>;
  organizationWorkflowTask(input: WorkflowTaskRequest & { readonly session: Session }): EffectGen<e.Option.Option<WorkflowTask>, JiveServerError>;
  readWorkflowTaskPages(input: WorkflowPageInput & { readonly session: Session }): EffectGen<WorkflowTaskRows, JiveServerError>;
  /** Directs a signed publishing job to its organization's npm provisioning route. */
  provisionOrganizationNpm(input: {
    readonly packageName: string;
    readonly maybeOrganization: e.Option.Option<string>;
    readonly maybeRepositoryOwner: e.Option.Option<string>;
    readonly idToken: (audience: string) => EffectGen<string, string>;
  }): EffectGen<ProvisionAnswer, JiveServerError>;
  /**
   * Proxies an allowlisted worker Convex function (`workers:*`, `workflowComments:comment*`) to `organization`'s Convex
   * deployment using a locally derived per-organization session token (`jive_org_...`). Never returns any session
   * token or derived token to the caller.
   */
  proxyOrganizationWorkerFunction(input: {
    readonly session: Session;
    readonly organization: string;
    readonly kind: "query" | "mutation" | "action";
    readonly path: string;
    readonly argsJson: string;
  }): EffectGen<{ readonly status: number; readonly bodyJson: string }, JiveServerError>;
  /**
   * Where an allowlisted worker query (`workers:waiting`) is watched live on `organization`'s Convex deployment, and with
   * what: its URL and its arguments with a locally derived per-organization `sessionToken` (`jive_org_...`). Only for
   * `jive-daemon`'s own subscription (`liveQuery`): nothing it returns leaves the daemon, and an answer holding any of
   * `withheld` is refused.
   */
  liveWorkerQuery(input: {
    readonly session: Session;
    readonly organization: string;
    readonly path: string;
    readonly argsJson: string;
  }): EffectGen<{ readonly url: string; readonly args: Readonly<Record<string, unknown>>; readonly withheld: ReadonlyArray<string> }, JiveServerError>;
  /**
   * Proxies an allowlisted worker HTTP request (`/worker/files`, `/worker/feedback`, `/worker/feedback/retract`) to
   * `organization`'s `.convex.site` deployment with `Authorization: Bearer <derivedOrgToken>`. Never returns any
   * session token or derived token to the caller.
   */
  proxyOrganizationWorkerHttp(input: {
    readonly session: Session;
    readonly organization: string;
    readonly method: "GET" | "POST";
    readonly pathAndQuery: string;
    readonly maybeContentType: e.Option.Option<string>;
    readonly maybeBodyBase64: e.Option.Option<string>;
  }): EffectGen<
    {
      readonly status: number;
      readonly maybeContentType: e.Option.Option<string>;
      readonly bodyBase64: string;
    },
    JiveServerError
  >;
  /**
   * Opens this machine's sign-in request (`POST <site>/sign-in-requests`), naming the machine and the programs asking.
   * `signature` is the machine key's signature of `jive-sign-in-open\n<publicKey>\n<signedAt>`. Given the session this
   * machine last held, even an expired one, the server also asks that account's phones to approve it, unless that
   * session was revoked. A refusal fails with the server's reason.
   */
  openMachineSignInRequest(input: {
    readonly maybePreviousSession: e.Option.Option<Session>;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
    readonly callers: ReadonlyArray<SignInCaller>;
  }): EffectGen<OpenedSignInRequest, JiveServerError>;
  /**
   * Tells the server which computer `session` is on (`POST /computer-check-in`). `signature` is the machine key's, of
   * `checkInMessage`. A refusal fails with the server's reason.
   */
  checkInMachine(input: {
    readonly session: Session;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
  }): EffectGen<void, JiveServerError>;
  /** Another program asked while `request` waits: it joins the request (`signInRequests:addCaller`); false when the request is gone. */
  addSignInCaller(input: { readonly request: OpenedSignInRequest; readonly caller: SignInCaller }): EffectGen<boolean, JiveServerError>;
  /** `signature` is the machine key's signature of `jive-sign-in-claim\n<requestId>`. */
  claimSignInRequest(input: { readonly request: OpenedSignInRequest; readonly signature: string }): EffectGen<SignInClaim, JiveServerError>;
  /**
   * Exchanges a CI/CD job's ID token, minted for `JIVE_API_AUDIENCE`, for a session of that job's pipeline
   * (`pipelineSessions:signIn`). The server checks the token's workflow, ref, runner and repository; a refusal fails
   * with its reason.
   */
  signInPipeline(idToken: string): EffectGen<Session, JiveServerError>;
  /** Sends a single organization-audience ID token to the CI exchange without retries or redirects. */
  exchangeCiJob(input: { readonly url: string; readonly idToken: string; readonly repositoryId: string }): EffectGen<Session, JiveServerError>;
  /**
   * The session's account (`accounts:me`), or none when the server no longer honours the session (expired or revoked).
   * `renew` moves the session's end a day on (`sessions:renew`).
   */
  accountOf(session: Session, input: { readonly renew: boolean }): EffectGen<e.Option.Option<SessionAccount>, JiveServerError>;
  /** The account's complete Git commit identity, or none if either field is unset. */
  gitIdentityOf(session: Session): EffectGen<e.Option.Option<GitIdentity>, JiveServerError>;
  /**
   * Registers or returns `organization`'s WebAuthn passkey for `rpId` on the organization's own Convex server
   * (`keys:createPasskey`), authenticated via a locally derived per-organization session token. WebAuthn `fmt: "none"` needs no signing.
   */
  createOrganizationPasskey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
    readonly origin: string;
    readonly challenge: string;
  }): EffectGen<OrganizationPasskey, JiveServerError>;
  /** Looks up `organization`'s registered passkey for `rpId` (`keys:lookupPasskey`), or none if unregistered. */
  lookupOrganizationPasskey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
  }): EffectGen<e.Option.Option<OrganizationPasskey>, JiveServerError>;
  /** Lists every passkey registered for `organization` (`keys:listPasskeys`). */
  listOrganizationPasskeys(input: { readonly session: Session; readonly organization: string }): EffectGen<ReadonlyArray<OrganizationPasskey>, JiveServerError>;
  /**
   * Signs WebAuthn assertion bytes (`authenticatorData || sha256(clientDataJSON)`) with `organization`'s passkey on
   * its Convex server (`keys:signPasskeyAssertion`). Returns the raw 64-byte ECDSA `r‖s` signature.
   */
  signOrganizationPasskeyAssertion(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
    readonly credentialId: string;
    readonly signedBytes: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError>;
  /** `organization`'s OpenSSH public key (`keys:sshPublicKey`), or none before key initialization. */
  organizationSshPublicKey(input: { readonly session: Session; readonly organization: string }): EffectGen<e.Option.Option<string>, JiveServerError>;
  /**
   * Signs `data` with `organization`'s SSH key on its Convex server (`keys:signWithSshKey`). Returns the RFC 8709
   * wire signature (`string "ssh-ed25519" || string <signature>`).
   */
  signWithOrganizationSshKey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly data: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError>;
  /** Clears cached organization deployment URL entries, e.g. when the machine signs out or rotates sessions. */
  clearOrganizationDirectoryCache(): void;
  /** Lists organization names accessible to `session` (`organizations:list`). */
  listOrganizations(session: Session): EffectGen<ReadonlyArray<string>, JiveServerError>;
  /** `organization`'s immutable UUID and `<uuid>.org.jive.sh` domain from `organizations:list`, or none when absent or invalid. */
  organizationIdentity(input: { readonly session: Session; readonly organization: string }): EffectGen<e.Option.Option<OrganizationIdentity>, JiveServerError>;
  /** Lists memberships and the caller’s own teams on each organization server that responds. */
  listMemberships(session: Session): EffectGen<Memberships, JiveServerError>;
  /** Lists unexpired challenges visible to the signed-in member at the organization's server time. */
  listPendingOrganizationChallenges(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<ReadonlyArray<PendingOrganizationChallenge>, JiveServerError>;
  /** Deny exactly one request as the signed-in member. Never replay this decision on a different deployment. */
  denyOrganizationChallenge(input: {
    readonly session: Session;
    readonly organization: string;
    readonly challengeId: string;
  }): EffectGen<void, JiveServerError>;
  /** The organization authorizes the owner and validates the event and fields in the workflow. */
  createTask(input: CreateTaskRequest & { readonly session: Session }): EffectGen<CreatedTask, JiveServerError, WorkflowMutationReferences>;
  /** The organization checks the current step and chooses the destination queue atomically. */
  moveTaskTo(input: MoveTaskRequest & { readonly session: Session }): EffectGen<TaskMove, JiveServerError, WorkflowMutationReferences>;
  /** Discovers installed connectors, live schemas, active connections, defaults, and bindings on `organization` (`connectors:discover`). */
  discoverOrganizationConnectors(input: { readonly session: Session; readonly organization: string }): EffectGen<DiscoverResult, JiveServerError>;
  /** Lists GitHub owner logins explicitly declared as Git host organizations on `organization` (`connectors:discover`). */
  declaredGitHostOrganizations(input: { readonly session: Session; readonly organization: string }): EffectGen<ReadonlyArray<string>, JiveServerError>;
  /** Starts connecting (or auto-installing) a connector on `organization` (`connectors:connect`). Owner-only. */
  connectOrganizationConnector(
    input: ConnectRequest & {
      readonly session: Session;
      readonly organization: string;
    },
  ): EffectGen<ConnectResult, JiveServerError>;
  /** Polls an in-flight device-code connect request on `organization` (`connectors:pollConnect`). Owner-only. */
  pollOrganizationConnect(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connector: string;
    readonly requestId: string;
    readonly id: string;
  }): EffectGen<ConnectResult, JiveServerError>;
  /** Disconnects a connected account on `organization` (`connectors:disconnect`). Owner-only. */
  disconnectOrganizationConnector(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connection: string;
    readonly forgetUnreadable: boolean;
  }): EffectGen<DisconnectResult, JiveServerError>;
  /** Invokes a dynamic resource provider action on `organization` (`connectors:on`). */
  invokeOrganizationConnector(
    input: OnRequest & {
      readonly session: Session;
      readonly organization: string;
      readonly maybeWorkflow: e.Option.Option<string>;
    },
  ): EffectGen<OnResult, JiveServerError>;
  /** Discovers connectors with the session issued for this job and organization. */
  discoverOrganizationConnectorsAsCi(input: CiConnectorRequest): EffectGen<DiscoverResult, JiveServerError>;
  /** The job session identifies the workflow. A caller cannot select another one. */
  invokeOrganizationConnectorAsCi(input: CiConnectorRequest & OnRequest): EffectGen<OnResult, JiveServerError>;
  /**
   * Asks the server to make sure one instance of a resource kind exists (`provision`). The caller names the kind,
   * e.g. `connector-package-registry`, never the implementation: the organization has one configured. A person's session
   * names the pipeline it provisions for; a pipeline's names none, since its own claims say which it is.
   */
  /** The organizations the session account can connect to GitHub. */
  connectable(input: { readonly session: Session; readonly system: "github" }): EffectGen<ReadonlyArray<string>, JiveServerError>;
  /** Connects the session account to GitHub with the one-time code its sign-in page gave. The server exchanges it. */
  connectSystem(input: {
    readonly session: Session;
    readonly system: "github";
    readonly oneTimeCode: OneTimeCode;
  }): EffectGen<SystemConnection, JiveServerError>;
  provision(input: {
    readonly session: Session;
    readonly kind: string;
    readonly instance: unknown;
    readonly maybePipeline: e.Option.Option<NamedPipeline>;
  }): EffectGen<ProvisionAnswer, JiveServerError>;
  /**
   * Creates an organization and its Convex server, owned by the session's account (`organizations:create`), and answers
   * with the server's address. The server decides whether that account may; a refusal fails with its reason.
   */
  createOrganization(input: NewOrganization & { readonly session: Session }): EffectGen<{ readonly url: string }, JiveServerError>;
  /** Lists `git-host` connectors available before an organization exists (`pendingGitHostConnections:options`). */
  listPendingGitHostConnectors(session: Session): EffectGen<ReadonlyArray<PendingGitHostConnector>, JiveServerError>;
  /** Lists live pending `git-host` connections owned by `session` (`pendingGitHostConnections:list`). */
  listPendingGitHostConnections(session: Session): EffectGen<ReadonlyArray<PendingGitHostConnectionSummary>, JiveServerError>;
  /** Starts a pending `git-host` connector sign-in before organization creation (`pendingGitHostConnections:startSignIn`). */
  startPendingGitHostSignIn(input: {
    readonly session: Session;
    readonly system: string;
    readonly inputs: Readonly<Record<string, string>>;
  }): EffectGen<PendingGitHostSignInResult, JiveServerError>;
  /** Polls an in-flight pending `git-host` connector sign-in (`pendingGitHostConnections:pollSignIn`). */
  pollPendingGitHostSignIn(input: {
    readonly session: Session;
    readonly system: string;
    readonly requestId: string;
  }): EffectGen<PendingGitHostSignInResult, JiveServerError>;
  /** Lists repositories accessible through a completed pending `git-host` connection (`pendingGitHostConnections:listRepositories`). */
  listPendingGitHostRepositories(input: {
    readonly session: Session;
    readonly pendingConnectionId: string;
    readonly maybeOwner: e.Option.Option<string>;
  }): EffectGen<PendingGitHostRepositoriesResult, JiveServerError>;
  /**
   * Creates an organization bound to `repository` using `pendingConnectionId` (`organizations:create`). The server
   * atomically binds the repository and hands off the pending connection; any credential is never logged or echoed.
   */
  createOrganizationWithRepository(
    input: NewOrganization & {
      readonly session: Session;
      readonly repository: DeployingRepository;
      readonly pendingConnectionId: string;
    },
  ): EffectGen<
    {
      readonly url: string;
      readonly maybeRepository: e.Option.Option<{
        readonly owner: string;
        readonly name: string;
      }>;
      readonly maybeStarterCommitSha: e.Option.Option<string>;
    },
    JiveServerError
  >;
  /** Records the requested infrastructure repository only when one authorized connection lists one matching instance. */
  chooseOrganizationRepository(input: OrganizationRepositoryRequest & { readonly session: Session }): EffectGen<RepositorySelection, JiveServerError>;
}
