import * as e from "effect";
import { CreatablePackage, CreatablePackageVersion } from "../create-cache/schema";
import { OrganizationRepositoryRequest, RepositorySelection } from "../organizations/repository";

/**
 * The protocol of `jive-daemon`'s API socket (`~/.jive/jive-daemon.sock`). The Jive browser extension is the client
 * for the session, connecting systems, and answering organization security-key prompts: it reaches the daemon through
 * Chrome native messaging, and the native host (`jive-native-host`) relays each message in `RELAYED_REQUESTS` to the
 * daemon's socket. Automated browser processes can also send `AnswerSecurityKey` on the daemon socket directly.
 * `jive-ssh`, `jive-ssh-sign` and `jive whoami` send `GetSession` directly too (`./client`), and `jive-ssh` asks for
 * `GetOrganizationSshPublicKey` when `JIVE_SSH_ORGANIZATION` selects an organization SSH key. `jive create` asks for
 * the create cache (`modules/create-cache`). The skill-sync daemon asks for this machine's key (`DescribeMachine`) and
 * its signatures (`SignAsMachine`), which name the machine to skill-sync's service. Both sides import this module, so
 * a message one side sends is exactly what the other decodes. It imports nothing but `effect` and the create cache's
 * schema, which imports only `effect`, so the extension can import it from jive's source.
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

export const DaemonRequest = e.Schema.Union([
  e.Schema.TaggedStruct("GetWorkerToken", { organization: e.Schema.Literal("jive-sh"), purpose: e.Schema.Literals(["work", "intake"]) }),
  /**
   * Whether this machine is signed in to Jive and as whom, checked with the server, or waiting for a sign-in. Never
   * returns the token.
   */
  e.Schema.TaggedStruct("GetSession", {}),
  /** A direct whoami command counts as foreground use. The native host relays only GetSession. */
  e.Schema.TaggedStruct("WhoAmI", {}),
  /**
   * Starts signing this machine in for the program asking: the daemon opens a sign-in request signed with the
   * machine's key, or adds that program to the request already waiting, and answers with the jive.sh page, where the
   * person signs in with their passkey. The daemon names the program from the socket's peer process, never from the
   * request. The session then goes from Jive to the daemon, never through the program.
   */
  e.Schema.TaggedStruct("StartSignIn", {}),
  /** Answers when the sign-in under way ends: `SignInFinished` once the session is stored, or `SignInFailed`. */
  e.Schema.TaggedStruct("AwaitSignIn", {}),
  /** Signs this machine out of Jive: the session `jive login` and the extension share is forgotten. */
  e.Schema.TaggedStruct("SignOut", {}),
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
    allowCredentials: e.Schema.optionalKey(e.Schema.Array(e.Schema.NonEmptyString)),
  }),
  /**
   * Fetches and caches `organization`'s OpenSSH public key (`keys:sshPublicKey` on the organization's Convex server)
   * at `~/.jive/ssh/orgs/<organization>.pub` so `jive-ssh` / `jive-ssh-sign` and the signing agent can authenticate
   * with it. Not relayed by `jive-native-host`.
   */
  e.Schema.TaggedStruct("GetOrganizationSshPublicKey", {
    organization: e.Schema.NonEmptyString,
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
  /** The packages `jive create` can use, from the create cache. */
  e.Schema.TaggedStruct("ListCreatablePackages", {}),
  /** One package `jive create` can use and its create options, from the create cache, which loads it first when it holds none. */
  e.Schema.TaggedStruct("GetCreatablePackage", { name: e.Schema.NonEmptyString }),
]);
export type DaemonRequest = typeof DaemonRequest.Type;

/**
 * The requests the browser extension sends, and the only ones the native host relays for it: none is answered with
 * the session token or a deploy key. Provisioning, organization creation and repository selection require the installed
 * CLI on the socket. `GetOrganizationSshPublicKey` and the create cache's requests come from local programs on the socket.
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
  e.Schema.TaggedStruct("SigningIn", { loginUrl: e.Schema.String, expiresAt: e.Schema.String, approvalDevices: e.Schema.optionalKey(e.Schema.Number) }),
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
  e.Schema.TaggedStruct("WorkerToken", {
    organization: e.Schema.Literal("jive-sh"), purpose: e.Schema.Literals(["work", "intake"]),
    deployment: e.Schema.String, token: e.Schema.String, expiresAt: e.Schema.Number,
  }),
  ...SessionStatus.members,
  /** Sign-in could not start or did not finish, for example because Jive could not be reached or the request expired. */
  e.Schema.TaggedStruct("SignInFailed", { reason: e.Schema.String }),
  /** The sign-in finished: the session is stored. */
  e.Schema.TaggedStruct("SignInFinished", {}),
  ...NpmConnectionReadiness.members,
  ...PostOutcome.members,
  ...ProvisionOutcome.members,
  ...ConnectOutcome.members,
  e.Schema.TaggedStruct("Connectables", { organizations: e.Schema.Array(e.Schema.NonEmptyString) }),
  ...CreateOrganizationOutcome.members,
  e.Schema.TaggedStruct("OrganizationRepositorySelection", { selection: RepositorySelection }),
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
    signature: e.Schema.optionalKey(e.Schema.NonEmptyString),
    attestationObject: e.Schema.optionalKey(e.Schema.NonEmptyString),
  }),
  e.Schema.TaggedStruct("SecurityKeyRefused", { reason: e.Schema.String }),
  /** `GetOrganizationSshPublicKey`'s answer: the organization's OpenSSH public key and its cached file path. */
  e.Schema.TaggedStruct("OrganizationSshPublicKey", {
    organization: e.Schema.NonEmptyString,
    publicKey: e.Schema.NonEmptyString,
    publicKeyFile: e.Schema.NonEmptyString,
  }),
  /** The packages the create cache holds that `jive create` can use, at the versions it holds. */
  e.Schema.TaggedStruct("CreatablePackages", { packages: e.Schema.Array(CreatablePackageVersion) }),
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
  e.Schema.TaggedStruct("MachineSigned", { signature: e.Schema.NonEmptyString }),
]);
export type DaemonResponse = typeof DaemonResponse.Type;

export const ResponseEnvelope = e.Schema.Struct({
  requestId: e.Schema.String,
  response: DaemonResponse,
});
export type ResponseEnvelope = typeof ResponseEnvelope.Type;

/**
 * What `SignAsMachine` signs. Its first line is none of Jive's own machine messages' (`jive-sign-in-open`,
 * `jive-sign-in-claim`, `jive-device-check-in`, `jive-organization-worker`), and the program's name follows, so a
 * signature made for one program counts neither for Jive nor for another program. The program's service checks the
 * signature over this same text.
 */
export const programSignedMessage = (input: { readonly program: string; readonly message: string }): string =>
  `jive-program-signature\n${input.program}\n${input.message}`;

/** One request, as the daemon's socket reads it: one JSON object, no trailing newline. */
export const encodeRequestLine = (envelope: RequestEnvelope): string =>
  e.Schema.encodeSync(e.Schema.fromJsonString(RequestEnvelope))(envelope);

/** Sent by the native host, in place of any response, when it cannot reach the daemon; the host then exits. */
export const DaemonUnreachable = e.Schema.TaggedStruct("DaemonUnreachable", { message: e.Schema.String });
export type DaemonUnreachable = typeof DaemonUnreachable.Type;

/** Everything the extension can receive on its native messaging port. */
export const NativePortMessage = e.Schema.Union([ResponseEnvelope, DaemonUnreachable]);
export type NativePortMessage = typeof NativePortMessage.Type;
