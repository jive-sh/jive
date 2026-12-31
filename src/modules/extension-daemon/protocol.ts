import * as e from "effect";
import { CompletionRequest, CompletionSnapshot } from "../completion-cache/schema";
import { Memberships, OrganizationDomains } from "../jive-server/memberships";
import { CreatablePackage, CreatablePackageVersion } from "../create-cache/schema";
import { OrganizationRepositoryRequest, RepositorySelection } from "../organizations/repository";

/**
 * The protocol of `jive-daemon`'s API socket (`~/.jive/jive-daemon.sock`). `jive`, `jive-ssh-sign`,
 * `jive user whoami`, `jive create`, `jive org`, `skill-sync`, and local automated browser processes talk to the daemon
 * directly over this owner-only UNIX socket. `jive org <organization> ssh`, `jive-ssh-sign`, and `jive user whoami` send `GetSession` /
 * `WhoAmI` (`modules/daemon-client`). The installed CLI resolves a Git host owner with `ResolveGitHostOrganization`.
 * `jive org <organization> ssh` asks for `GetOrganizationSshPublicKey` for the selected organization. `jive pkg create` asks for the create cache
 * (`modules/create-cache`). Automated browsers can send `AnswerSecurityKey` on the daemon socket directly. The
 * skill-sync daemon asks for this machine's key (`DescribeMachine`) and its signatures (`SignAsMachine`), which name
 * the machine to skill-sync's service.
 *
 * Every request carries `protocolVersion`. A daemon refuses another version with a message saying which side to
 * upgrade; there is no compatibility layer.
 */

export const PROTOCOL_VERSION = 1;

/** An npm account credential: what Jive needs to act on npm as that account. */
export const NpmCredential = e.Schema.Struct({
  npmUser: e.Schema.NonEmptyString,
  token: e.Schema.NonEmptyString,
});
export type NpmCredential = typeof NpmCredential.Type;

/**
 * What a system's own sign-in page sends back with, and the PKCE verifier it is exchanged with: good once,
 * for minutes. Jive exchanges it, so no token of the person's account passes through the daemon. The
 * lengths bound what the daemon will carry.
 */
export const OneTimeCode = e.Schema.Struct({
  code: e.Schema.NonEmptyString.check(e.Schema.isMaxLength(512)),
  codeVerifier: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9._~-]{43,128}$/)),
  redirectUri: e.Schema.String.check(e.Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/)),
});
export type OneTimeCode = typeof OneTimeCode.Type;

export const DaemonRequest = e.Schema.Union([
  /**
   * Proxies an allowlisted worker Convex function (`workers:*`, `workflowComments:comment*`) to `organization`'s Convex
   * deployment using a derived per-organization session token held strictly inside `jive-daemon`. Available ONLY to
   * the installed `skill-sync` daemon/worker binary verified via `peer-program.ts`.
   */
  e.Schema.TaggedStruct("ProxyOrganizationWorkerFunction", {
    organization: e.Schema.NonEmptyString,
    kind: e.Schema.Literals(["query", "mutation", "action"]),
    path: e.Schema.NonEmptyString,
    argsJson: e.Schema.String,
  }),
  /**
   * Proxies an allowlisted worker HTTP request (`/worker/files`, `/worker/feedback`, `/worker/feedback/retract`) to
   * `organization`'s `.convex.site` deployment with `Authorization: Bearer <derivedOrgToken>`. Available ONLY to the
   * installed `skill-sync` daemon/worker binary verified via `peer-program.ts`.
   */
  e.Schema.TaggedStruct("ProxyOrganizationWorkerHttp", {
    organization: e.Schema.NonEmptyString,
    method: e.Schema.Literals(["GET", "POST"]),
    pathAndQuery: e.Schema.NonEmptyString,
    contentType: e.Schema.OptionFromOptionalKey(e.Schema.String),
    bodyBase64: e.Schema.OptionFromOptionalKey(e.Schema.String),
  }),
  /**
   * Waits on an allowlisted worker query (`workers:waiting`) of `organization`'s Convex deployment, live, with a derived
   * per-organization session token held strictly inside `jive-daemon`, and answers its first answer that differs from
   * `skipJson`, or that the wait ended after `waitSeconds` (10 minutes at most). Available ONLY to the installed
   * `skill-sync` daemon verified via `peer-program.ts`. One wait per organization and program: a new one ends the one
   * before, and a wait ends with the connection that asked it.
   */
  e.Schema.TaggedStruct("AwaitOrganizationWorkerQuery", {
    organization: e.Schema.NonEmptyString,
    path: e.Schema.NonEmptyString,
    argsJson: e.Schema.String,
    skipJson: e.Schema.OptionFromOptionalKey(e.Schema.String),
    waitSeconds: e.Schema.Number,
  }),
  /**
   * Whether this machine is signed in to Jive and as whom, checked with the server, or waiting for a sign-in. Never
   * returns the token.
   */
  e.Schema.TaggedStruct("GetSession", {}),
  /** A direct whoami command counts as foreground use and renews a confirmed session by one day. */
  e.Schema.TaggedStruct("WhoAmI", {
    includeOrganizations: e.Schema.optionalKey(e.Schema.Literal(true)),
  }),
  /**
   * Starts signing this machine in for the program asking: the daemon opens a sign-in request signed with the
   * machine's key, or adds that program to the request already waiting, and answers with the jive.sh page, where the
   * person signs in with their passkey. The daemon names the program from the socket's peer process, never from the
   * request. The session then goes from Jive to the daemon, never through the program.
   */
  e.Schema.TaggedStruct("StartSignIn", {}),
  /** Answers when the sign-in under way ends: `SignInFinished` once the session is stored, or `SignInFailed`. */
  e.Schema.TaggedStruct("AwaitSignIn", {}),
  /** Signs this machine out of Jive: the session `jive user login` stores is forgotten. */
  e.Schema.TaggedStruct("SignOut", {}),
  /** Older daemons cannot confirm that they removed the cached public keys. */
  e.Schema.TaggedStruct("SignOutAndConfirm", {}),
  /** Whether a collected npm credential could be posted now; asked before anything on npm changes. */
  e.Schema.TaggedStruct("GetNpmConnectionReadiness", {}),
  /** Posts the credential to Jive with this machine's session. The daemon keeps no copy. */
  e.Schema.TaggedStruct("PostNpmCredential", { credential: NpmCredential }),
  /** The organizations the shared sign-in can serve. */
  e.Schema.TaggedStruct("ListConnectable", {
    system: e.Schema.Literal("github"),
  }),
  /**
   * Connects the session account to a system. Takes a one-time code and nothing else: the
   * daemon sends on its three fields and drops any other, keeps no copy, and its answer names only the account.
   */
  e.Schema.TaggedStruct("ConnectSystem", {
    system: e.Schema.Literal("github"),
    oneTimeCode: OneTimeCode,
  }),
  /**
   * Asks the daemon to answer one WebAuthn create or get using `organization`'s passkey on that organization's Convex
   * server (`keys:createPasskey`, `keys:lookupPasskey`, `keys:signPasskeyAssertion`). `challenge`, `rpId` and `origin`
   * are the page's own options (`challenge` is base64url). On `get`, `allowCredentials` (base64url credential IDs from
   * `publicKey.allowCredentials`) lets the daemon refuse non-matching requests so personal passkeys fall through.
   * Nothing here logs the challenge.
   */
  e.Schema.TaggedStruct("AnswerSecurityKey", {
    kind: e.Schema.Literals(["create", "get"]),
    organization: e.Schema.NonEmptyString,
    challenge: e.Schema.NonEmptyString,
    rpId: e.Schema.NonEmptyString,
    origin: e.Schema.NonEmptyString,
    crossOrigin: e.Schema.Boolean,
    allowCredentials: e.Schema.OptionFromOptionalKey(e.Schema.Array(e.Schema.NonEmptyString)),
  }),
  /**
   * Fetches and caches `organization`'s OpenSSH public key (`keys:sshPublicKey` on the organization's Convex server)
   * at `~/.jive/ssh/orgs/<organization>.pub` so `jive org <organization> ssh` / `jive-ssh-sign` and the signing agent can authenticate
   * with it.
   */
  e.Schema.TaggedStruct("GetOrganizationSshPublicKey", {
    organization: e.Schema.NonEmptyString,
  }),
  /** Only the installed CLI can ask which Jive organization declares this Git host owner. */
  e.Schema.TaggedStruct("ResolveGitHostOrganization", {
    owner: e.Schema.NonEmptyString,
  }),
  /**
   * Provisions with this machine's session for the pipeline named, as `jive provision` asks. The answer may carry a
   * credential, so the daemon answers it only to the `jive` installed beside it.
   */
  e.Schema.TaggedStruct("Provision", {
    kind: e.Schema.NonEmptyString,
    instance: e.Schema.Unknown,
    repositoryOwner: e.Schema.NonEmptyString,
    repositoryName: e.Schema.NonEmptyString,
    environment: e.Schema.OptionFromOptionalKey(e.Schema.String),
  }),
  /**
   * Creates an organization with this machine's session, as `jive create organization` asks. It may carry a self-hosted
   * server's admin key, so the daemon answers it only to the `jive` installed beside it.
   */
  e.Schema.TaggedStruct("CreateOrganization", {
    name: e.Schema.NonEmptyString,
    convexServer: e.Schema.Union([
      e.Schema.Struct({ hosting: e.Schema.Literal("managed") }),
      e.Schema.Struct({
        hosting: e.Schema.Literal("selfHosted"),
        url: e.Schema.NonEmptyString,
        adminKey: e.Schema.NonEmptyString,
      }),
    ]),
  }),
  /** A separate installed-jive request after the CLI has received confirmation of creation. */
  e.Schema.TaggedStruct("ChooseOrganizationRepository", OrganizationRepositoryRequest.fields),
  /** This machine's key's public half and where it is kept, and the machine's name (`modules/machine-identity`). */
  e.Schema.TaggedStruct("DescribeMachine", {}),
  /**
   * Signs `message` with this machine's key, for a program that names this machine to its own service by that key.
   * The daemon signs `programSignedMessage({ program, message })`, never `message` alone, so no program can obtain a
   * signature of one of Jive's own machine messages. Only the installed program named may ask.
   */
  e.Schema.TaggedStruct("SignAsMachine", {
    program: e.Schema.Literal("skill-sync"),
    message: e.Schema.NonEmptyString.check(e.Schema.isMaxLength(4096)),
  }),
  /** A local-only completion read. The peer check gates private data, never a field of the request. */
  e.Schema.TaggedStruct("GetCompletions", CompletionRequest.fields),
  /** The packages `jive create` can use, from the create cache. */
  e.Schema.TaggedStruct("ListCreatablePackages", {}),
  /** One package `jive create` can use and its create options, from the create cache, which loads it first when it holds none. */
  e.Schema.TaggedStruct("GetCreatablePackage", {
    name: e.Schema.NonEmptyString,
  }),
]);
export type DaemonRequest = typeof DaemonRequest.Type;

export const RequestEnvelope = e.Schema.Struct({
  protocolVersion: e.Schema.Number,
  requestId: e.Schema.NonEmptyString,
  request: DaemonRequest,
});
export type RequestEnvelope = typeof RequestEnvelope.Type;

export const SessionStatus = e.Schema.Union([
  e.Schema.TaggedStruct("SignedOut", {}),
  /**
   * Waiting for the person to sign in on `loginUrl` before `expiresAt` (ISO-8601); `approvalDevices` is how many of
   * the account's phones were asked.
   */
  e.Schema.TaggedStruct("SigningIn", {
    loginUrl: e.Schema.String,
    expiresAt: e.Schema.String,
    approvalDevices: e.Schema.OptionFromOptionalKey(e.Schema.Number),
  }),
  /**
   * Signed in as `username`; `expiresAt` (ISO-8601) is when Jive ends this machine's session unless it is used before
   * then. `confirmedByServer` is false when the server at `unreachableServerUrl` could not be reached: `username` and
   * `expiresAt` are then the ones saved when it last confirmed the session, and `username` is absent for a session
   * file saved before jive kept usernames. `unreachableServerUrl` is present exactly when `confirmedByServer` is false.
   */
  e.Schema.TaggedStruct("SignedIn", {
    username: e.Schema.OptionFromOptionalKey(e.Schema.NonEmptyString),
    expiresAt: e.Schema.String,
    confirmedByServer: e.Schema.Boolean,
    unreachableServerUrl: e.Schema.OptionFromOptionalKey(e.Schema.String),
    organizations: e.Schema.optionalKey(Memberships.fields.organizations),
    organizationTeams: e.Schema.optionalKey(Memberships.fields.organizationTeams),
    organizationDomains: e.Schema.optionalKey(OrganizationDomains),
  }),
]);
export type SessionStatus = typeof SessionStatus.Type;

export const NpmConnectionReadiness = e.Schema.Union([e.Schema.TaggedStruct("Ready", {}), e.Schema.TaggedStruct("NotReady", { reason: e.Schema.String })]);
export type NpmConnectionReadiness = typeof NpmConnectionReadiness.Type;

export const PostOutcome = e.Schema.Union([e.Schema.TaggedStruct("Posted", {}), e.Schema.TaggedStruct("Refused", { reason: e.Schema.String })]);
export type PostOutcome = typeof PostOutcome.Type;

/** What came of connecting a system. Nothing in it comes from the code or from what it was exchanged for. */
export const ConnectOutcome = e.Schema.Union([
  /** `previousNotEnded`: why the sign-in this one replaced still works at the system. */
  e.Schema.TaggedStruct("SystemConnected", {
    account: e.Schema.String,
    previousNotEnded: e.Schema.OptionFromOptionalKey(e.Schema.String),
  }),
  e.Schema.TaggedStruct("SystemNotConnected", { reason: e.Schema.String }),
]);
export type ConnectOutcome = typeof ConnectOutcome.Type;

/** What the server answered a `Provision`. `outputs` may be secret: never logged, by the daemon or by who asked. */
export const ProvisionOutcome = e.Schema.Union([
  e.Schema.TaggedStruct("ProvisionReady", {
    instanceId: e.Schema.String,
    outputs: e.Schema.Record(e.Schema.String, e.Schema.String),
  }),
  e.Schema.TaggedStruct("ProvisionInProgress", {
    retryAfterSeconds: e.Schema.Number,
  }),
  e.Schema.TaggedStruct("ProvisionPersonNeeded", {
    reason: e.Schema.String,
    url: e.Schema.String,
  }),
  e.Schema.TaggedStruct("ProvisionPasskeyApproval", {
    reason: e.Schema.String,
    url: e.Schema.String,
    rpId: e.Schema.String,
    passkeyId: e.Schema.OptionFromOptionalKey(e.Schema.String),
  }),
  e.Schema.TaggedStruct("ProvisionRefused", { reason: e.Schema.String }),
]);
export type ProvisionOutcome = typeof ProvisionOutcome.Type;

/** What the server answered a `CreateOrganization`: the new organization's Convex server's address, or why there is none. */
export const CreateOrganizationOutcome = e.Schema.Union([
  e.Schema.TaggedStruct("OrganizationCreated", { url: e.Schema.String }),
  e.Schema.TaggedStruct("OrganizationRefused", { reason: e.Schema.String }),
]);
export type CreateOrganizationOutcome = typeof CreateOrganizationOutcome.Type;

export const DaemonResponse = e.Schema.Union([
  e.Schema.TaggedStruct("ProxiedWorkerFunction", {
    status: e.Schema.Number,
    bodyJson: e.Schema.String,
  }),
  e.Schema.TaggedStruct("ProxiedWorkerHttp", {
    status: e.Schema.Number,
    contentType: e.Schema.OptionFromOptionalKey(e.Schema.String),
    bodyBase64: e.Schema.String,
  }),
  /** A watched worker query's answer that differs from the one skipped, as JSON. */
  e.Schema.TaggedStruct("WorkerQueryAnswer", { valueJson: e.Schema.String }),
  /** A wait on a worker query that ended with no new answer: its time ran out, or a newer wait replaced it. */
  e.Schema.TaggedStruct("WorkerQueryWaitEnded", {}),
  ...SessionStatus.members,
  e.Schema.TaggedStruct("SessionRemoved", {
    sshKeyCacheCleared: e.Schema.Literal(true),
  }),
  /** Sign-in could not start or did not finish, for example because Jive could not be reached or the request expired. */
  e.Schema.TaggedStruct("SignInFailed", { reason: e.Schema.String }),
  /** The sign-in finished: the session is stored. */
  e.Schema.TaggedStruct("SignInFinished", {}),
  ...NpmConnectionReadiness.members,
  ...PostOutcome.members,
  ...ProvisionOutcome.members,
  ...ConnectOutcome.members,
  e.Schema.TaggedStruct("Connectables", {
    organizations: e.Schema.Array(e.Schema.NonEmptyString),
  }),
  ...CreateOrganizationOutcome.members,
  e.Schema.TaggedStruct("OrganizationRepositorySelection", {
    selection: RepositorySelection,
  }),
  /** The request could not be handled: malformed, another protocol version, or a failure inside the daemon. */
  e.Schema.TaggedStruct("Failed", { message: e.Schema.String }),
  /**
   * The assembled WebAuthn fields. Every byte string is standard base64. `attestationObject` is present for `create`
   * and omitted for `get`. `signature` is present for `get` (raw ECDSA `r‖s` from `keys:signPasskeyAssertion`) and
   * omitted for `create` (`fmt: "none"` needs no signature).
   */
  e.Schema.TaggedStruct("SecurityKeyAnswer", {
    credentialId: e.Schema.NonEmptyString,
    clientDataJSON: e.Schema.NonEmptyString,
    authenticatorData: e.Schema.NonEmptyString,
    signature: e.Schema.OptionFromOptionalKey(e.Schema.NonEmptyString),
    attestationObject: e.Schema.OptionFromOptionalKey(e.Schema.NonEmptyString),
  }),
  e.Schema.TaggedStruct("SecurityKeyRefused", { reason: e.Schema.String }),
  e.Schema.TaggedStruct("GitHostOrganization", {
    organization: e.Schema.NonEmptyString,
  }),
  /** `GetOrganizationSshPublicKey`'s answer: the organization's OpenSSH public key and its cached file path. */
  e.Schema.TaggedStruct("OrganizationSshPublicKey", {
    organization: e.Schema.NonEmptyString,
    publicKey: e.Schema.NonEmptyString,
    publicKeyFile: e.Schema.NonEmptyString,
  }),
  e.Schema.TaggedStruct("Completions", { snapshot: CompletionSnapshot }),
  /** The packages the create cache holds that `jive create` can use, at the versions it holds. */
  e.Schema.TaggedStruct("CreatablePackages", {
    packages: e.Schema.Array(CreatablePackageVersion),
  }),
  /** One package `jive create` can use, with the inputs it asks for and each choice's options. */
  e.Schema.TaggedStruct("CreatablePackage", { package: CreatablePackage }),
  /** That name is no package `jive create` can use, and why. */
  e.Schema.TaggedStruct("NotCreatable", { reason: e.Schema.String }),
  /** `DescribeMachine`'s answer: `publicKey` is base64url of the raw uncompressed P-256 point (65 bytes). */
  e.Schema.TaggedStruct("MachineDescribed", {
    publicKey: e.Schema.NonEmptyString,
    keyStorage: e.Schema.Literals(["secure-enclave", "tpm", "file"]),
    osName: e.Schema.String,
  }),
  /** `SignAsMachine`'s answer: the key's ECDSA P-256 SHA-256 signature of `programSignedMessage`, raw `r‖s`, base64url. */
  e.Schema.TaggedStruct("MachineSigned", {
    signature: e.Schema.NonEmptyString,
  }),
]);
export type DaemonResponse = typeof DaemonResponse.Type;

export const ResponseEnvelope = e.Schema.Struct({
  requestId: e.Schema.String,
  response: DaemonResponse,
});
export type ResponseEnvelope = typeof ResponseEnvelope.Type;

/**
 * What `SignAsMachine` signs. Its first line is none of Jive's own machine messages' (`jive-sign-in-open`,
 * `jive-sign-in-claim`, `jive-device-check-in`), and the program's name follows, so a
 * signature made for one program counts neither for Jive nor for another program. The program's service checks the
 * signature over this same text.
 */
export const programSignedMessage = (input: { readonly program: string; readonly message: string }): string =>
  `jive-program-signature\n${input.program}\n${input.message}`;

/** One request, as the daemon's socket reads it: one JSON object, no trailing newline. */
export const encodeRequestLine = (envelope: RequestEnvelope): string => e.Schema.encodeSync(e.Schema.fromJsonString(RequestEnvelope))(envelope);
