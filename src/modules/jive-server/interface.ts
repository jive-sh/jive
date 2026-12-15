import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import type { GitIdentity } from "@/modules/git/identity";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { ConnectorMounts } from "@/modules/organizations/connector-list";
import type { RepositoryAnswer } from "@/modules/organizations/repository-read";
import type { MemberRepositoryRead } from "./repository-inventory";
import type { DeclaredGitRequest } from "./declared-git-inventory";
import type { DeclaredGitAnswer } from "./declared-git-protocol";
import type { MemberOperation } from "./operator-membership";
import type { OperatorFailure, OperatorReply } from "./operator-protocol";
import type { MemberOrganizations, OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import type { WorkflowAnswer, WorkflowRead } from "@/modules/organizations/workflow-read";
import type { OrganizationSsh } from "@/modules/signing-agent/organization-authority";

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
  readonly programs: ReadonlyArray<string>;
}

export interface Session {
  readonly sessionToken: string;
  readonly expiresAt: number;
}

/** A daemon read stays bound to its original login. A standalone server session has no local generation. */
export interface MemberRead {
  readonly session: Session;
  readonly isCurrent?: (() => EffectGen<boolean>) | undefined;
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
  Connected: { readonly account: string; readonly maybePreviousNotEnded: e.Option.Option<string> };
  Refused: { readonly reason: string };
}>;
export const SystemConnection = e.Data.taggedEnum<SystemConnection>();

/** What `provision` answers about one resource instance (docs/jive_server_provision_api.md, section 2). */
export type ProvisionAnswer = e.Data.TaggedEnum<{
  /** `outputs`: what the caller needs to use the instance (a convex-deployment's url and deployKey), `{}` when the kind has none. May be secret. */
  Ready: { readonly instanceId: string; readonly outputs: Readonly<Record<string, string>> };
  InProgress: { readonly retryAfterSeconds: number };
  /** The outside system wants a person first, on its own page. */
  PersonNeeded: { readonly reason: string; readonly url: string };
  /** The organization's passkey must answer `url`. `passkeyId` is absent until the organization has registered one for `rpId`. */
  PasskeyApproval: { readonly reason: string; readonly url: string; readonly rpId: string; readonly passkeyId: string | undefined };
  Refused: { readonly reason: string };
}>;
export const ProvisionAnswer = e.Data.taggedEnum<ProvisionAnswer>();

/** A new organization's Convex server: one Jive creates and runs, or one the person runs, with the key that lets Jive deploy to it. */
export type ConvexServerChoice =
  | { readonly hosting: "managed" }
  | { readonly hosting: "selfHosted"; readonly url: string; readonly adminKey: string };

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

/** The audience a CI/CD job's ID token is minted for: it names Jive's API, whichever deployment serves it. */
export const JIVE_API_AUDIENCE = "https://api.jive.sh";

export interface IJiveServer {
  /** Proposal. Absent until the organization can independently authorize the exact operation. */
  readonly organizationSsh?: OrganizationSsh;
  /** Directs a signed publishing job to its organization's npm provisioning route. */
  provisionOrganizationNpm(input: {
    readonly packageName: string;
    readonly maybeOrganization: e.Option.Option<string>;
    readonly maybeRepositoryOwner: e.Option.Option<string>;
    readonly idToken: (audience: string) => EffectGen<string, string>;
  }): EffectGen<ProvisionAnswer, JiveServerError>;
  workerToken?(input: {
    readonly session: Session;
    readonly organization: "jive-sh";
    readonly purpose: "work" | "intake";
    readonly sign: (message: string) => EffectGen<string, JiveServerError>;
  }): EffectGen<{ readonly deployment: string; readonly token: string; readonly expiresAt: number }, JiveServerError>;
  /**
   * Opens this machine's sign-in request (`POST <site>/sign-in-requests`), naming the machine and the programs asking.
   * `signature` is the machine key's signature of `jive-sign-in-open\n<publicKey>\n<signedAt>`. Given the session this
   * machine last held, even an expired one, the server also asks that account's phones to approve it, unless that
   * session was revoked. A refusal fails with the server's reason.
   */
  openMachineSignInRequest(input: {
    readonly previousSession: e.Option.Option<Session>;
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
  /** The session's account (`accounts:me`), or none when the server no longer honours the session (expired or revoked). */
  accountOf(session: Session, input?: { readonly renew?: boolean }): EffectGen<e.Option.Option<SessionAccount>, JiveServerError>;
  /** The account's complete Git commit identity, or none if either field is unset. */
  gitIdentityOf(session: Session): EffectGen<e.Option.Option<GitIdentity>, JiveServerError>;
  /** The account's OpenSSH public key (`ssh:publicKey`); every account has one from sign-up. */
  sshPublicKey(session: Session): EffectGen<string, JiveServerError>;
  /**
   * Signs `data` with the account's SSH key on the server. The signature comes back in SSH's encoding
   * (`string "ssh-ed25519" || string <signature>`), what an SSH agent answers a sign request with.
   */
  signWithSshKey(session: Session, data: Uint8Array): EffectGen<Uint8Array, JiveServerError>;
  /**
   * The organization's signing passkey (`signingPasskey:ensure`), creating it on the first call. The private key
   * stays in the accountKeys component. `credentialId` is base64url and `publicKeySpki` is standard base64.
   */
  ensureSigningPasskey(input: {
    readonly session: Session;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
  }): EffectGen<{ readonly credentialId: string; readonly publicKeySpki: string }, JiveServerError>;
  /**
   * Signs `challenge` with that passkey (`signingPasskey:sign`). `challenge` is the bytes the passkey signs. The
   * server returns the raw ECDSA signature, `r‖s`, and does not interpret the bytes. Callers pass
   * `authenticatorData` concatenated with `sha256(clientDataJSON)`, because the server hashes the bytes once.
   */
  signWithSigningPasskey(input: {
    readonly session: Session;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly challenge: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError>;
  /**
   * Asks the server to make sure one instance of a resource kind exists (`provision`). The caller names the kind,
   * e.g. `connector-package-registry`, never the implementation: the organization has one configured. A person's session
   * names the pipeline it provisions for; a pipeline's names none, since its own claims say which it is.
   */
  /** The session account's memberships and registered repositories, independent of connector installation privileges. */
  memberOrganizations(session: Session): EffectGen<MemberOrganizations, JiveServerError>;
  /** Checks registration and repository metadata only. A readable connection cannot authorize checkout or signing. */
  readRegisteredRepositories(input: MemberRepositoryRead): EffectGen<RepositoryAnswer, JiveServerError>;
  /** Declaration and Git host reads for the installed CLI, independent of exclusive deployment registration. */
  readDeclaredGit(input: DeclaredGitRequest): EffectGen<DeclaredGitAnswer, JiveServerError>;
  /** Resolve the signed-in person and current managed deployment for each installed-peer operation. */
  operate(input: MemberOperation): EffectGen<OperatorReply, OperatorFailure>;
  listConnectors(input: MemberRead & { readonly name: string }): EffectGen<ConnectorMounts, JiveServerError>;
  listWorkflows(input: MemberRead & { readonly name: string }): EffectGen<ReadonlyArray<string>, JiveServerError>;
  readWorkflow(input: MemberRead & { readonly read: WorkflowRead }): EffectGen<WorkflowAnswer, JiveServerError>;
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
  /** Records the requested infrastructure repository only when one authorized connection lists one matching instance. */
  chooseOrganizationRepository(input: OrganizationRepositoryRequest & { readonly session: Session }): EffectGen<RepositorySelection, JiveServerError>;
}
