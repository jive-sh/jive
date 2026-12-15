import * as e from "effect";
import { CreatablePackage, CreatablePackageVersion } from "../create-cache/schema";
import { ConnectorMounts } from "../organizations/connector-list";
import { MemberOrganizationName, MemberOrganizations, OrganizationRepositoryRequest, RepositorySelection } from "../organizations/repository";
import { DeclaredGitAnswer, DeclaredGitRead } from "../jive-server/declared-git-protocol";
import { OperatorReply, OperatorRequest } from "../jive-server/operator-protocol";
import { RepositoryAnswer, RepositoryRead } from "../organizations/repository-read";
import { WorkflowAnswer, WorkflowRead } from "../organizations/workflow-read";
import { OpenOrganizationAgent, OrganizationAgentKey, OrganizationAgentOpened, ReadOrganizationAgentKey } from "../signing-agent/organization-protocol";

/**
 * The protocol of `jive-daemon`'s API socket (`~/.jive/jive-daemon.sock`). The Jive browser extension is the client
 * for the session and for posting an npm credential: it reaches the daemon through Chrome native messaging, and the
 * native host (`jive-native-host`) relays each message to the daemon's socket. A program that opens npm's
 * security-key page sends `PrepareSigningPasskey` on that socket directly, not through the native host, because the
 * page does not name a repository. The native host relays only `RELAYED_REQUESTS`. `jive-ssh` and `jive-ssh-sign` send `GetSession` directly too
 * (`./client`), and `jive create` asks for the create cache (`modules/create-cache`). Both sides import this module,
 * so a message one side sends is exactly what the other decodes. It imports nothing but `effect` and the create
 * cache and organization schemas, which import only `effect`, so the extension can import it from jive's source.
 *
 * Every request carries `protocolVersion`. A daemon refuses another version with a message saying which side to
 * upgrade; there is no compatibility layer.
 */

export const PROTOCOL_VERSION = 1;

/** The name Chrome knows the native host by: the extension calls `chrome.runtime.connectNative(NATIVE_HOST_NAME)`. */
export const NATIVE_HOST_NAME = "sh.jive.daemon";

/**
 * The extension's public key, as `manifest.json`'s `key`. Chrome derives an unpacked extension's id from it, so the
 * id is the same on every machine and the daemon can allow only that extension to start its native host. No private
 * key exists for it: one is needed only to pack a `.crx`, and a packed release will get its own.
 */
export const EXTENSION_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqB2KyVVMWLKswJtyc+XHKhaan891abV1ie8Df7jb+aBglID17h1MPiytRRpsfNdx0955CwFWfb8XnVWAv5RHfy/0XyjG/0uGOyUvhYJ9tUVKQAeOKYT5W6Qk5Qw7+zqWPCxFVIj84c6aTpxZ9yA8846jTEKip8bvUDdMuO3FbMXAXpEBbLRIwkf4XAt0JnAcQHQpc0SvGDu4DUhxSNVOMXeytxOwDt67GysUbwXu03WJmsl2IGu0NJWe68BACxVd/eQ6RNHpTBdbZ20B5F9b1K311gdbDrusMPN6+QsSx3gUL+B2ciw4ukxkNZRQ02SmpMJWx7fgvRT8siQV9CVc8wIDAQAB";

/** The npm account the extension collected: what Jive needs to act on npm as that account. */
export const NpmCredential = e.Schema.Struct({
  npmUser: e.Schema.NonEmptyString,
  token: e.Schema.NonEmptyString,
});
export type NpmCredential = typeof NpmCredential.Type;

/**
 * What a system's own sign-in page sends the browser back with, and the PKCE verifier it is exchanged with: good once,
 * for minutes. Jive exchanges it, so no token of the person's account passes through the extension or the daemon. The
 * lengths bound what the daemon will carry.
 */
export const OneTimeCode = e.Schema.Struct({
  code: e.Schema.NonEmptyString.check(e.Schema.isMaxLength(512)),
  codeVerifier: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9._~-]{43,128}$/)),
  redirectUri: e.Schema.String.check(e.Schema.isPattern(/^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/)),
});
export type OneTimeCode = typeof OneTimeCode.Type;

/** Random per daemon attempt, independent of the server's claim secret and session token. */
const AttemptId = e.Schema.String.check(e.Schema.isUUID(4));

export const DaemonRequest = e.Schema.Union([
  // Installed wrappers only. Neither operation may enter RELAYED_REQUESTS.
  ReadOrganizationAgentKey,
  OpenOrganizationAgent,
  e.Schema.TaggedStruct("GetWorkerToken", { organization: e.Schema.Literal("jive-sh"), purpose: e.Schema.Literals(["work", "intake"]) }),
  /**
   * Whether this machine is signed in to Jive and as whom, checked with the server, or waiting for a sign-in. Never
   * returns the token.
   */
  e.Schema.TaggedStruct("GetSession", {}),
  /** A direct whoami command counts as foreground use. The native host relays only GetSession. */
  e.Schema.TaggedStruct("WhoAmI", { includeOrganizations: e.Schema.optionalKey(e.Schema.Literal(true)) }),
  /**
   * Starts signing this machine in for the program asking: the daemon opens a sign-in request signed with the
   * machine's key, or adds that program to the request already waiting, and answers with the jive.sh page, where the
   * person signs in with their passkey. The daemon names the program from the socket's peer process, never from the
   * request. The session then goes from Jive to the daemon, never through the program.
   */
  e.Schema.TaggedStruct("StartSignIn", {
    bindAttempt: e.Schema.optionalKey(e.Schema.Literal(true)),
    requireOrganizationKeys: e.Schema.optionalKey(e.Schema.Literal(true)),
  }),
  /** Legacy v1 callers wait without an ID. A bound wait can only finish the attempt the caller started or joined. */
  e.Schema.TaggedStruct("AwaitSignIn", { attemptId: e.Schema.optionalKey(AttemptId) }),
  /** Cancels a personal login and forgets the person's session, preserving any published pipeline session. */
  e.Schema.TaggedStruct("SignOut", {}),
  /** Only the installed CLI can request explicit confirmation. Older daemons ignore errors on SignOut. */
  e.Schema.TaggedStruct("SignOutAndConfirm", {}),
  /** Whether a collected npm credential could be posted now; asked before anything on npm changes. */
  e.Schema.TaggedStruct("GetNpmConnectionReadiness", {}),
  /** Posts the credential to Jive with this machine's session. The daemon keeps no copy. */
  e.Schema.TaggedStruct("PostNpmCredential", { credential: NpmCredential }),
  /** The organizations the shared sign-in can serve. */
  e.Schema.TaggedStruct("ListConnectable", { system: e.Schema.Literal("github") }),
  /**
   * Connects the session account to a system. Takes a one-time code and nothing else: the
   * daemon sends on its three fields and drops any other, keeps no copy, and its answer names only the account.
   */
  e.Schema.TaggedStruct("ConnectSystem", { system: e.Schema.Literal("github"), oneTimeCode: OneTimeCode }),
  /**
   * Which repository's signing passkey answers the next security-key prompt. The npm page does not name a Jive
   * organization, and a person's session must not sign an arbitrary organization's key, so the program that knows
   * the repository sends this before the page asks.
   */
  e.Schema.TaggedStruct("PrepareSigningPasskey", {
    repositoryOwner: e.Schema.NonEmptyString,
    repositoryName: e.Schema.NonEmptyString,
  }),
  /**
   * Asks the daemon to answer one WebAuthn create or get. `challenge`, `rpId` and `origin` are the page's own
   * options. `challenge` is base64url. Nothing here logs it.
   */
  e.Schema.TaggedStruct("AnswerSecurityKey", {
    kind: e.Schema.Literals(["create", "get"]),
    challenge: e.Schema.NonEmptyString,
    rpId: e.Schema.NonEmptyString,
    origin: e.Schema.NonEmptyString,
    crossOrigin: e.Schema.Boolean,
  }),
  /**
   * Provisions with this machine's session for the pipeline named, as `jive provision` asks. The answer may carry a
   * credential, so the daemon answers it only to the `jive` installed beside it, and the native host never relays it.
   */
  e.Schema.TaggedStruct("Provision", {
    kind: e.Schema.NonEmptyString,
    instance: e.Schema.Unknown,
    repositoryOwner: e.Schema.NonEmptyString,
    repositoryName: e.Schema.NonEmptyString,
    environment: e.Schema.optionalKey(e.Schema.String),
  }),
  /**
   * Creates an organization with this machine's session, as `jive create organization` asks. It may carry a self-hosted
   * server's admin key, so the daemon answers it only to the `jive` installed beside it, and the native host never relays it.
   */
  e.Schema.TaggedStruct("CreateOrganization", {
    name: e.Schema.NonEmptyString,
    convexServer: e.Schema.Union([
      e.Schema.Struct({ hosting: e.Schema.Literal("managed") }),
      e.Schema.Struct({ hosting: e.Schema.Literal("selfHosted"), url: e.Schema.NonEmptyString, adminKey: e.Schema.NonEmptyString }),
    ]),
  }),
  /** A separate installed-jive request after the CLI has received confirmation of creation. */
  e.Schema.TaggedStruct("ChooseOrganizationRepository", OrganizationRepositoryRequest.fields),
  /** Installed CLI only. The daemon resolves the server and keeps both session and organization credentials. */
  e.Schema.TaggedStruct("ListMemberOrganizations", {}),
  e.Schema.TaggedStruct("ReadDeclaredGit", { read: DeclaredGitRead }),
  e.Schema.TaggedStruct("OrganizationOperation", { operation: OperatorRequest }),
  e.Schema.TaggedStruct("ReadRegisteredRepositories", { read: RepositoryRead }),
  e.Schema.TaggedStruct("ListConnectors", { name: e.Schema.NonEmptyString }),
  e.Schema.TaggedStruct("ListWorkflows", { name: e.Schema.NonEmptyString }),
  e.Schema.TaggedStruct("ReadWorkflow", { read: WorkflowRead }),
  /** The packages `jive create` can use, from the create cache. */
  e.Schema.TaggedStruct("ListCreatablePackages", {}),
  /** One package `jive create` can use and its create options, from the create cache, which loads it first when it holds none. */
  e.Schema.TaggedStruct("GetCreatablePackage", { name: e.Schema.NonEmptyString }),
]);
export type DaemonRequest = typeof DaemonRequest.Type;

/**
 * The requests the browser extension sends, and the only ones the native host relays for it: none is answered with
 * the session token or a deploy key. Provisioning and organization reads and changes require the installed
 * CLI on the socket. `PrepareSigningPasskey` and the create cache's requests also come from programs on the socket.
 */
export const RELAYED_REQUESTS = ["GetSession", "StartSignIn", "AwaitSignIn", "SignOut", "GetNpmConnectionReadiness", "PostNpmCredential", "AnswerSecurityKey", "ListConnectable", "ConnectSystem"] as const satisfies ReadonlyArray<DaemonRequest["_tag"]>;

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
    loginUrl: e.Schema.String, expiresAt: e.Schema.String, approvalDevices: e.Schema.optionalKey(e.Schema.Number),
    attemptId: e.Schema.optionalKey(AttemptId),
  }),
  /**
   * Signed in as `username`; `expiresAt` (ISO-8601) is when Jive ends this machine's session unless it is used before
   * then. `confirmedByServer` is false when the server at `unreachableServerUrl` could not be reached: `username` and
   * `expiresAt` are then the ones saved when it last confirmed the session, and `username` is absent for a session
   * file saved before jive kept usernames. `unreachableServerUrl` is present exactly when `confirmedByServer` is false.
   */
  e.Schema.TaggedStruct("SignedIn", {
    username: e.Schema.optionalKey(e.Schema.NonEmptyString),
    expiresAt: e.Schema.String,
    confirmedByServer: e.Schema.Boolean,
    /** Only for the installed CLI's explicit WhoAmI request. Missing means unconfirmed, [] means no memberships. */
    organizations: e.Schema.optionalKey(e.Schema.Array(MemberOrganizationName)),
    unreachableServerUrl: e.Schema.optionalKey(e.Schema.String),
  }),
]);
export type SessionStatus = typeof SessionStatus.Type;

export const NpmConnectionReadiness = e.Schema.Union([
  e.Schema.TaggedStruct("Ready", {}),
  e.Schema.TaggedStruct("NotReady", { reason: e.Schema.String }),
]);
export type NpmConnectionReadiness = typeof NpmConnectionReadiness.Type;

export const PostOutcome = e.Schema.Union([
  e.Schema.TaggedStruct("Posted", {}),
  e.Schema.TaggedStruct("Refused", { reason: e.Schema.String }),
]);
export type PostOutcome = typeof PostOutcome.Type;

/** What came of connecting a system. Nothing in it comes from the code or from what it was exchanged for. */
export const ConnectOutcome = e.Schema.Union([
  /** `previousNotEnded`: why the sign-in this one replaced still works at the system. */
  e.Schema.TaggedStruct("SystemConnected", { account: e.Schema.String, previousNotEnded: e.Schema.optionalKey(e.Schema.String) }),
  e.Schema.TaggedStruct("SystemNotConnected", { reason: e.Schema.String }),
]);
export type ConnectOutcome = typeof ConnectOutcome.Type;


/** What the server answered a `Provision`. `outputs` may be secret: never logged, by the daemon or by who asked. */
export const ProvisionOutcome = e.Schema.Union([
  e.Schema.TaggedStruct("ProvisionReady", { instanceId: e.Schema.String, outputs: e.Schema.Record(e.Schema.String, e.Schema.String) }),
  e.Schema.TaggedStruct("ProvisionInProgress", { retryAfterSeconds: e.Schema.Number }),
  e.Schema.TaggedStruct("ProvisionPersonNeeded", { reason: e.Schema.String, url: e.Schema.String }),
  e.Schema.TaggedStruct("ProvisionPasskeyApproval", {
    reason: e.Schema.String,
    url: e.Schema.String,
    rpId: e.Schema.String,
    passkeyId: e.Schema.optionalKey(e.Schema.String),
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
  OrganizationAgentKey,
  OrganizationAgentOpened,
  e.Schema.TaggedStruct("WorkerToken", {
    organization: e.Schema.Literal("jive-sh"), purpose: e.Schema.Literals(["work", "intake"]),
    deployment: e.Schema.String, token: e.Schema.String, expiresAt: e.Schema.Number,
  }),
  ...SessionStatus.members,
  /** Earlier v1 daemons confirmed session removal without clearing cached SSH public keys. */
  e.Schema.TaggedStruct("SessionRemoved", { sshKeyCacheCleared: e.Schema.optionalKey(e.Schema.Literal(true)) }),
  /** Sign-in could not start or did not finish, for example because Jive could not be reached or the request expired. */
  e.Schema.TaggedStruct("SignInFailed", { reason: e.Schema.String }),
  /** Bound waits echo the attempt and the generation committed with its session. Legacy replies omit both. */
  e.Schema.TaggedStruct("SignInFinished", {
    attemptId: e.Schema.optionalKey(AttemptId),
    generation: e.Schema.optionalKey(e.Schema.Int.check(e.Schema.isGreaterThan(0))),
  }),
  ...NpmConnectionReadiness.members,
  ...PostOutcome.members,
  ...ProvisionOutcome.members,
  ...ConnectOutcome.members,
  e.Schema.TaggedStruct("Connectables", { organizations: e.Schema.Array(e.Schema.NonEmptyString) }),
  ...CreateOrganizationOutcome.members,
  e.Schema.TaggedStruct("MemberOrganizations", { organizations: MemberOrganizations }),
  e.Schema.TaggedStruct("DeclaredGitAnswer", { answer: DeclaredGitAnswer }),
  e.Schema.TaggedStruct("OperatorReply", { answer: OperatorReply }),
  e.Schema.TaggedStruct("RepositoryAnswer", { answer: RepositoryAnswer }),
  e.Schema.TaggedStruct("Connectors", { mounts: ConnectorMounts }),
  e.Schema.TaggedStruct("Workflows", { names: e.Schema.Array(e.Schema.NonEmptyString) }),
  e.Schema.TaggedStruct("WorkflowAnswer", { answer: WorkflowAnswer }),
  e.Schema.TaggedStruct("OrganizationRepositorySelection", { selection: RepositorySelection }),
  /** The request could not be handled: malformed, another protocol version, or a failure inside the daemon. */
  e.Schema.TaggedStruct("Failed", { message: e.Schema.String }),
  e.Schema.TaggedStruct("SigningPasskeyPrepared", {}),
  /**
   * The assembled WebAuthn fields. Every byte string is standard base64. `attestationObject` is present for
   * `create` and omitted for `get`. `signature` is the raw ECDSA `r‖s` the server returned.
   */
  e.Schema.TaggedStruct("SecurityKeyAnswer", {
    credentialId: e.Schema.NonEmptyString,
    clientDataJSON: e.Schema.NonEmptyString,
    authenticatorData: e.Schema.NonEmptyString,
    signature: e.Schema.NonEmptyString,
    attestationObject: e.Schema.optionalKey(e.Schema.NonEmptyString),
  }),
  e.Schema.TaggedStruct("SecurityKeyRefused", { reason: e.Schema.String }),
  /** The packages the create cache holds that `jive create` can use, at the versions it holds. */
  e.Schema.TaggedStruct("CreatablePackages", { packages: e.Schema.Array(CreatablePackageVersion) }),
  /** One package `jive create` can use, with the inputs it asks for and each choice's options. */
  e.Schema.TaggedStruct("CreatablePackage", { package: CreatablePackage }),
  /** That name is no package `jive create` can use, and why. */
  e.Schema.TaggedStruct("NotCreatable", { reason: e.Schema.String }),
]);
export type DaemonResponse = typeof DaemonResponse.Type;

export const ResponseEnvelope = e.Schema.Struct({
  requestId: e.Schema.String,
  response: DaemonResponse,
});
export type ResponseEnvelope = typeof ResponseEnvelope.Type;

/** One request, as the daemon's socket reads it: one JSON object, no trailing newline. */
export const encodeRequestLine = (envelope: RequestEnvelope): string =>
  e.Schema.encodeSync(e.Schema.fromJsonString(RequestEnvelope))(envelope);

/** Sent by the native host, in place of any response, when it cannot reach the daemon; the host then exits. */
export const DaemonUnreachable = e.Schema.TaggedStruct("DaemonUnreachable", { message: e.Schema.String });
export type DaemonUnreachable = typeof DaemonUnreachable.Type;

/** Everything the extension can receive on its native messaging port. */
export const NativePortMessage = e.Schema.Union([ResponseEnvelope, DaemonUnreachable]);
export type NativePortMessage = typeof NativePortMessage.Type;
