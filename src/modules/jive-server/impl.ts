import * as e from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { api, convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { modules } from "@/modules";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import { version } from "../../../package.json";
import {
  accountGitIdentity,
  AccountValue,
  AddCallerValue,
  CheckInValue,
  ClaimValue,
  connectableGitHub,
  connectGitHub,
  ConnectableValue,
  ConnectValue,
  CreatedOrganizationValue,
  GitIdentityValue,
  MachineOpenValue,
  PipelineSignInValue,
  ProvisionValue,
  PublicKeyValue,
  SignatureValue,
} from "./contract";
import {
  createPasskey,
  listPasskeys,
  ListPasskeysValue,
  lookupPasskey,
  LookupPasskeyValue,
  organizationDeploymentUrl,
  OrganizationPasskey,
  organizationSshPublicKey,
  OrganizationSshPublicKeyValue,
  signPasskeyAssertion,
  signWithOrganizationSshKey,
} from "./organization-keys";
import {
  CI_CONNECTORS_DISCOVER_PATH,
  CI_CONNECTORS_ON_PATH,
  connectorsConnect,
  connectorsDisconnect,
  connectorsDiscover,
  connectorsOn,
  connectorsPollConnect,
  ConnectResultValue,
  DisconnectResultValue,
  DiscoverResultValue,
  OnResultValue,
  type ConnectResult,
  type DisconnectResult,
  type DiscoverResult,
  type OnResult,
  type RequestedResource,
} from "./organization-connectors";
import type { OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import {
  ChosenResource, ConnectorGroups, OrganizationAccess, OrganizationRole, OrganizationServers, RepositoryChoices, RequiredResources,
  connectorGroups, eligibleConnections, groupsFunctionMissing, mayCheckMissingGroups, repositoryChoices,
} from "./organization-repository";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import { JIVE_API_AUDIENCE, JiveServerRefused, JiveServerUnreachable, ProvisionAnswer, SignInClaim, SystemConnection, type IJiveServer, type JiveServerError, type OpenedSignInRequest, type NamedPipeline, type NewOrganization, type Session, type SessionAccount, type SignInCaller } from "./interface";

/**
 * Calls the server through Convex's HTTP API (`POST <deployment>/api/<query|action>`) in `convex_encoded_json`, the
 * format Convex's own clients use, encoded and decoded by `convex/values` (bytes travel as `{ "$bytes": … }`). Every
 * call names its function by `@jive-sh/server-client`'s `api`, so its path and arguments are the server's own types;
 * what comes back is decoded by `./contract`. The deployment URL comes from `@jive-sh/server-client` too.
 */

const ACCOUNT_CHECK_TIMEOUT = e.Duration.seconds(5);
/** Refresh cached 10-minute `organizations:accessToken` JWTs before expiry, matching `@jive-sh/app`'s org client. */
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const renewSession = makeFunctionReference<"mutation", { sessionToken: string }, typeof AccountValue.Type>("sessions:renew");
const authenticatedOrganization = makeFunctionReference<"query", Record<string, never>>("organizationBuildPlan:authenticatedOrganization");
const authenticatedUrl = makeFunctionReference<"query", { name: string }>("organizationBuildPlan:authenticatedUrl");
const OrganizationDirectoryValue = e.Schema.NullOr(e.Schema.Struct({ name: e.Schema.NonEmptyString, url: e.Schema.NonEmptyString }));
const NPM_PROVISION_PATH = "/ci/package-registry/provision";

const ConvexAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.Unknown }),
  e.Schema.Struct({ status: e.Schema.Literal("error"), errorMessage: e.Schema.String, errorData: e.Schema.optionalKey(e.Schema.Unknown) }),
  e.Schema.Struct({ code: e.Schema.String, message: e.Schema.String }),
]);

// The server still requires the legacy programs field. Only executableNames carries display data.
const signInCaller = (caller: SignInCaller) => ({ programs: [], executableNames: [...caller.executableNames] });

interface CachedOrganizationAccess {
  readonly sessionToken: string;
  readonly url: string;
  readonly token: string;
  readonly expiresAt: number;
}

export class JiveServerImpl extends implementing(modules.jiveServer).uses(HttpClient.HttpClient) implements IJiveServer {
  private readonly organizationAccessCache = new Map<string, CachedOrganizationAccess>();
  private cachedOrganizationSessionToken: string | undefined;

  clearOrganizationAccessCache(): void {
    this.organizationAccessCache.clear();
    this.cachedOrganizationSessionToken = undefined;
  }

  *listOrganizations(session: Session): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    return [...new Set(directory.map((entry) => entry.name))].sort();
  }

  *discoverOrganizationConnectors(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<DiscoverResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: connectorsDiscover,
      args: {},
      value: DiscoverResultValue,
    });
  }

  *connectOrganizationConnector(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connector: string;
    readonly id?: string;
    readonly inputs?: Readonly<Record<string, string>>;
    readonly requested?: ReadonlyArray<RequestedResource>;
    readonly blob?: string;
    readonly reach?: ReadonlyArray<string>;
  }): EffectGen<ConnectResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsConnect,
      args: {
        connector: input.connector,
        ...(input.id === undefined ? {} : { id: input.id }),
        ...(input.inputs === undefined ? {} : { inputs: { ...input.inputs } }),
        ...(input.requested === undefined ? {} : { requested: input.requested.map((item) => ({ ...item })) }),
        ...(input.blob === undefined ? {} : { blob: input.blob }),
        ...(input.reach === undefined ? {} : { reach: [...input.reach] }),
      },
      value: ConnectResultValue,
    });
  }

  *pollOrganizationConnect(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connector: string;
    readonly requestId: string;
    readonly id?: string;
  }): EffectGen<ConnectResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsPollConnect,
      args: {
        connector: input.connector,
        requestId: input.requestId,
        ...(input.id === undefined ? {} : { id: input.id }),
      },
      value: ConnectResultValue,
    });
  }

  *disconnectOrganizationConnector(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connection: string;
    readonly forgetUnreadable?: boolean;
  }): EffectGen<DisconnectResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsDisconnect,
      args: {
        connection: input.connection,
        ...(input.forgetUnreadable === true ? { forgetUnreadable: true } : {}),
      },
      value: DisconnectResultValue,
    });
  }

  *invokeOrganizationConnector(input: {
    readonly session: Session;
    readonly organization: string;
    readonly provider: string;
    readonly resource: string;
    readonly action: string;
    readonly connector?: string;
    readonly workflow?: string;
    readonly args?: unknown;
  }): EffectGen<OnResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsOn,
      args: {
        provider: input.provider,
        resource: input.resource,
        action: input.action,
        ...(input.connector === undefined ? {} : { connector: input.connector }),
        ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
        ...(input.args === undefined ? {} : { args: input.args }),
      },
      value: OnResultValue,
    });
  }

  *discoverOrganizationConnectorsAsCi(input: {
    readonly organization: string;
    readonly idToken: (audience: string) => EffectGen<string, string>;
  }): EffectGen<DiscoverResult, JiveServerError> {
    return yield* this.callOrganizationCiHttp({
      organization: input.organization,
      idToken: input.idToken,
      path: CI_CONNECTORS_DISCOVER_PATH,
      body: {},
      value: DiscoverResultValue,
    });
  }

  *invokeOrganizationConnectorAsCi(input: {
    readonly organization: string;
    readonly idToken: (audience: string) => EffectGen<string, string>;
    readonly provider: string;
    readonly resource: string;
    readonly action: string;
    readonly connector?: string;
    readonly args?: unknown;
  }): EffectGen<OnResult, JiveServerError> {
    return yield* this.callOrganizationCiHttp({
      organization: input.organization,
      idToken: input.idToken,
      path: CI_CONNECTORS_ON_PATH,
      body: {
        provider: input.provider,
        resource: input.resource,
        action: input.action,
        ...(input.connector === undefined ? {} : { connector: input.connector }),
        ...(input.args === undefined ? {} : { args: input.args }),
      },
      value: OnResultValue,
    });
  }
  *provisionOrganizationNpm({ packageName, maybeOrganization, maybeRepositoryOwner, idToken }: Parameters<IJiveServer["provisionOrganizationNpm"]>[0]): EffectGen<ProvisionAnswer, JiveServerError> {
    const refused = (reason: string) => new JiveServerRefused({ call: NPM_PROVISION_PATH, reason });
    const tokenFor = (audience: string) => e.pipe(e.Effect.gen(() => idToken(audience)), e.Effect.mapError(refused));
    const directoryToken = yield* tokenFor(JIVE_API_AUDIENCE);
    const bearer = e.Option.some(directoryToken);
    const named = (name: string) => {
      const self = this;
      return e.Effect.gen(function* () {
        const url = yield* self.call("query", authenticatedUrl, { name }, e.Schema.NullOr(e.Schema.NonEmptyString), bearer);
        return url === null ? null : { name, url };
      });
    };
    const self = this;
    const record = yield* e.Option.match(maybeOrganization, {
      onSome: named,
      onNone: () => e.pipe(
        e.Effect.gen(() => self.call("query", authenticatedOrganization, {}, OrganizationDirectoryValue, bearer)),
        e.Effect.catchTag("JiveServerRefused", (error) => {
          // Older directories can resolve a name but cannot discover it from the repository alone.
          if (!error.reason.includes("Could not find public function") || !error.reason.includes("organizationBuildPlan:authenticatedOrganization")) {
            return e.Effect.fail(error);
          }
          return e.Option.match(maybeRepositoryOwner, {
            onSome: (owner) => named(owner.toLowerCase()),
            onNone: () => e.Effect.fail(refused("set JIVE_ORGANIZATION to the organization's name for this job")),
          });
        }),
      ),
    });
    if (record === null) return yield* refused("Jive has no organization deployment registered for this publishing job");
    const url = yield* e.Effect.try({
      try: () => organizationActionsOrigin(record.url) + NPM_PROVISION_PATH,
      catch: () => refused("the organization does not have a valid Convex HTTP Actions origin"),
    });
    const token = yield* tokenFor(`jive-organization:${record.name}`);
    const request = e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({ packageName }), HttpClientRequest.bearerToken(token));
    const response = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.mapError((error) => new JiveServerUnreachable({ call: NPM_PROVISION_PATH, url, transportFailure: error.reason._tag })),
    );
    const { body } = yield* e.pipe(
      HttpClientResponse.schemaJson(e.Schema.Struct({ body: ProvisionValue }))(response),
      e.Effect.mapError(() => refused(`the organization's npm provisioning route returned an unexpected answer (HTTP ${response.status})`)),
    );
    if (response.status !== 200 && body.status !== "refused") return yield* refused(`the organization's npm provisioning route returned HTTP ${response.status}`);
    return provisionAnswer(body);
  }

  *workerToken({ session, organization, purpose, sign }: Parameters<NonNullable<IJiveServer["workerToken"]>>[0]) {
    const call = "/worker/token";
    const refused = () => new JiveServerRefused({ call, reason: "The organization could not grant worker access." });
    const access = yield* this.call("action", makeFunctionReference<"action">("organizations:accessToken"), {
      organization, sessionToken: session.sessionToken, deviceBound: true,
    }, e.Schema.Struct({ workerDeployment: e.Schema.String, token: e.Schema.NonEmptyString, expiresAt: e.Schema.Number }));
    if (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(access.workerDeployment)) return yield* refused();
    const url = organizationActionsOrigin(access.workerDeployment) + call;
    const signedAt = Date.now();
    const tokenHash = new Bun.CryptoHasher("sha256").update(access.token).digest("hex");
    const signature = yield* sign(["jive-organization-worker", organization, purpose, signedAt, tokenHash].join("\n"));
    const request = e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({ purpose, signedAt, signature }), HttpClientRequest.bearerToken(access.token));
    const response = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.mapError(() => refused()),
    );
    if (response.status !== 200) return yield* refused();
    const grant = yield* e.pipe(
      HttpClientResponse.schemaBodyJson(e.Schema.Struct({ token: e.Schema.NonEmptyString, expiresAt: e.Schema.Number }))(response),
      e.Effect.mapError(() => refused()),
    );
    if (grant.expiresAt <= Date.now() || grant.expiresAt > access.expiresAt) return yield* refused();
    return { deployment: access.workerDeployment, ...grant };
  }

  *openMachineSignInRequest(input: {
    readonly previousSession: e.Option.Option<Session>;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
    readonly callers: ReadonlyArray<SignInCaller>;
  }): EffectGen<OpenedSignInRequest, JiveServerError> {
    const call = "POST /sign-in-requests";
    const url = `${convexSiteUrl}/sign-in-requests`;
    const client = this.getDependency(HttpClient.HttpClient);
    const body = {
      ...e.Option.match(input.previousSession, { onNone: () => ({}), onSome: (session) => ({ previousSessionToken: session.sessionToken }) }),
      machine: input.machine,
      signedAt: input.signedAt,
      signature: input.signature,
      callers: input.callers.map(signInCaller),
      jiveVersion: version,
    };
    const answer = yield* e.pipe(
      client.execute(e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe(body))),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // A refusal answers 403 with its reason in the same shape, so the status is not checked here.
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: MachineOpenValue }))),
      // Neither error quotes the body, which holds the previous session token.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(new JiveServerRefused({ call, reason: `${url} answered in an unexpected shape` }))),
    );
    if (answer.body.status === "refused") return yield* new JiveServerRefused({ call, reason: answer.body.reason });
    const opened = answer.body.request;
    return { ...opened, approvalDevices: opened.approvalDevices !== undefined ? opened.approvalDevices : 0 };
  }

  *checkInMachine(input: {
    readonly session: Session;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
  }): EffectGen<void, JiveServerError> {
    const call = "POST /computer-check-in";
    const url = `${convexSiteUrl}/computer-check-in`;
    const client = this.getDependency(HttpClient.HttpClient);
    const { machine, signedAt, signature } = input;
    const answer = yield* e.pipe(
      client.execute(e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({ sessionToken: input.session.sessionToken, machine, signedAt, signature }))),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // A refusal answers 403 with its reason in the same shape, so the status is not checked here.
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: CheckInValue }))),
      // Neither error quotes the body, which holds the session token.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(new JiveServerRefused({ call, reason: `${url} answered in an unexpected shape` }))),
    );
    if (answer.body.status === "refused") return yield* new JiveServerRefused({ call, reason: answer.body.reason });
  }

  *addSignInCaller({ request, caller }: { readonly request: OpenedSignInRequest; readonly caller: SignInCaller }): EffectGen<boolean, JiveServerError> {
    const added = yield* this.call("action", api.signInRequests.addCaller, {
      requestId: request.requestId,
      claimSecret: request.claimSecret,
      caller: signInCaller(caller),
    }, AddCallerValue);
    return added === "added";
  }

  *claimSignInRequest({ request, signature }: { readonly request: OpenedSignInRequest; readonly signature: string }): EffectGen<SignInClaim, JiveServerError> {
    const claim = yield* this.call("action", api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret, signature }, ClaimValue);
    switch (claim.status) {
      case "pending": return SignInClaim.Pending();
      case "gone": return SignInClaim.Gone();
      case "approved": return SignInClaim.Approved({ session: { sessionToken: claim.sessionToken, expiresAt: claim.expiresAt } });
    }
  }

  *signInPipeline(idToken: string): EffectGen<Session, JiveServerError> {
    const outcome = yield* this.call("action", api.pipelineSessions.signIn, {}, PipelineSignInValue, e.Option.some(idToken));
    if (outcome.status === "refused") {
      return yield* new JiveServerRefused({ call: "pipelineSessions:signIn", reason: `Jive refused to sign this job in: ${outcome.reason}` });
    }
    return { sessionToken: outcome.sessionToken, expiresAt: outcome.expiresAt };
  }

  *accountOf(session: Session, { renew = false }: { readonly renew?: boolean } = {}): EffectGen<e.Option.Option<SessionAccount>, JiveServerError> {
    const args = { sessionToken: session.sessionToken };
    const readAccount = () => renew
      ? this.call("mutation", renewSession, args, AccountValue)
      : this.call("query", api.accounts.me, args, AccountValue);
    const account = yield* e.Effect.timeoutOrElse(e.Effect.gen(readAccount), {
      // git and ssh wait on this answer before they sign, so a network that swallows the request counts as no network.
      duration: ACCOUNT_CHECK_TIMEOUT,
      orElse: () => e.Effect.fail(new JiveServerUnreachable({
        call: getFunctionName(renew ? renewSession : api.accounts.me),
        url: convexUrl,
        transportFailure: `no answer within ${e.Duration.format(ACCOUNT_CHECK_TIMEOUT)}`,
      })),
    });
    return e.Option.fromNullOr(account);
  }

  *gitIdentityOf(session: Session): EffectGen<e.Option.Option<GitIdentity>, JiveServerError> {
    const { gitUsername, gitEmail } = yield* e.Effect.timeoutOrElse(
      e.Effect.gen(() => this.call("query", accountGitIdentity, { sessionToken: session.sessionToken }, GitIdentityValue)),
      {
        duration: ACCOUNT_CHECK_TIMEOUT,
        orElse: () => e.Effect.fail(new JiveServerUnreachable({
          call: getFunctionName(accountGitIdentity),
          url: convexUrl,
          transportFailure: "no answer within " + e.Duration.format(ACCOUNT_CHECK_TIMEOUT),
        })),
      },
    );
    if (gitUsername === null || gitEmail === null) return e.Option.none();
    return e.Result.getSuccess(parseGitIdentity({ name: gitUsername, email: gitEmail }));
  }

  *sshPublicKey(session: Session): EffectGen<string, JiveServerError> {
    const { publicKey } = yield* this.call("query", api.ssh.publicKey, { sessionToken: session.sessionToken }, PublicKeyValue);
    return publicKey;
  }

  *createOrganizationPasskey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
    readonly origin?: string;
    readonly challenge?: string;
  }): EffectGen<OrganizationPasskey, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: createPasskey,
      args: {
        rpId: input.rpId,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.challenge === undefined ? {} : { challenge: input.challenge }),
      },
      value: OrganizationPasskey,
    });
  }

  *lookupOrganizationPasskey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
  }): EffectGen<e.Option.Option<OrganizationPasskey>, JiveServerError> {
    const found = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: lookupPasskey,
      args: { rpId: input.rpId },
      value: LookupPasskeyValue,
    });
    return e.Option.fromNullOr(found);
  }

  *listOrganizationPasskeys(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<ReadonlyArray<OrganizationPasskey>, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: listPasskeys,
      args: {},
      value: ListPasskeysValue,
    });
  }

  *signOrganizationPasskeyAssertion(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
    readonly credentialId: string;
    readonly signedBytes: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError> {
    const { signature } = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: signPasskeyAssertion,
      args: {
        rpId: input.rpId,
        credentialId: input.credentialId,
        signedBytes: Uint8Array.from(input.signedBytes).buffer,
      },
      value: SignatureValue,
    });
    return new Uint8Array(signature);
  }

  *organizationSshPublicKey(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<e.Option.Option<string>, JiveServerError> {
    const found = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: organizationSshPublicKey,
      args: {},
      value: OrganizationSshPublicKeyValue,
    });
    return e.Option.map(e.Option.fromNullOr(found), ({ publicKey }) => publicKey);
  }

  *signWithOrganizationSshKey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly data: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError> {
    const { signature } = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: signWithOrganizationSshKey,
      args: { data: Uint8Array.from(input.data).buffer },
      value: SignatureValue,
    });
    return new Uint8Array(signature);
  }

  *signWithSshKey(session: Session, data: Uint8Array): EffectGen<Uint8Array, JiveServerError> {
    const { signature } = yield* this.call("action", api.ssh.sign, { sessionToken: session.sessionToken, data: Uint8Array.from(data).buffer }, SignatureValue);
    return new Uint8Array(signature);
  }

  *connectable({ session, system }: { readonly session: Session; readonly system: "github" }): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const answer = yield* this.call("query", connectableGitHub, { sessionToken: session.sessionToken, system }, ConnectableValue);
    return answer.organizations;
  }

  *connectSystem({ session, system, oneTimeCode }: {
    readonly session: Session;
    readonly system: "github";
    readonly oneTimeCode: OneTimeCode;
  }): EffectGen<SystemConnection, JiveServerError> {
    const blob = JSON.stringify({ code: oneTimeCode.code, codeVerifier: oneTimeCode.codeVerifier, redirectUri: oneTimeCode.redirectUri });
    const answer = yield* this.call("action", connectGitHub, { sessionToken: session.sessionToken, system, blob }, ConnectValue);
    switch (answer.status) {
      case "connected": return SystemConnection.Connected({ account: answer.account, maybePreviousNotEnded: e.Option.fromUndefinedOr(answer.previousNotEnded) });
      case "refused": return SystemConnection.Refused({ reason: answer.reason });
    }
  }

  *provision({ session, kind, instance, maybePipeline }: {
    readonly session: Session;
    readonly kind: string;
    readonly instance: unknown;
    readonly maybePipeline: e.Option.Option<NamedPipeline>;
  }): EffectGen<ProvisionAnswer, JiveServerError> {
    const pipeline = e.Option.match(maybePipeline, {
      onNone: () => ({}),
      onSome: ({ repository, maybeEnvironment }) => ({
        pipeline: {
          repository: { owner: repository.owner, name: repository.name },
          ...e.Option.match(maybeEnvironment, { onNone: () => ({}), onSome: (environment) => ({ environment }) }),
        },
      }),
    });
    const answer = yield* this.call("action", api.provision.default, { sessionToken: session.sessionToken, kind, instance, ...pipeline }, ProvisionValue);
    return provisionAnswer(answer);
  }

  *createOrganization({ session, name, convexServer }: NewOrganization & { readonly session: Session }): EffectGen<{ readonly url: string }, JiveServerError> {
    const created = yield* this.call("action", api.organizations.create, { sessionToken: session.sessionToken, name, convexServer }, CreatedOrganizationValue);
    if (created.name !== name || created.convexServer.hosting !== convexServer.hosting) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.create), reason: "Jive did not confirm the requested organization and hosting." });
    }
    return { url: created.convexServer.url };
  }

  *chooseOrganizationRepository({ session, name, repository }: OrganizationRepositoryRequest & { readonly session: Session }): EffectGen<RepositorySelection, JiveServerError> {
    const named = { name, sessionToken: session.sessionToken };
    const required = yield* this.call("query", api.organizations.requiredResources, named, RequiredResources);
    const pending = required.filter(({ chosen }) => !chosen);
    if (pending.length === 0) return { status: "satisfied" };
    const infrastructure = pending.filter(({ name }) => name === "infrastructureRepository");
    const [resource] = infrastructure;
    if (infrastructure.length !== 1 || resource?.provider !== "git-host" || resource.type !== "repository") {
      return { status: "needsChoice", reason: `Choose the organization's required resources in the app: ${pending.map(({ label }) => label).join(", ")}.` };
    }

    // Resolve the deployment through Jive. An IPC caller cannot supply a destination for the organization's token.
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    const matches = directory.filter((entry) => entry.name === name);
    const server = matches[0]?.convexServer;
    if (matches.length !== 1 || server?.hosting !== "managed" || !/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(server.url)) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.list), reason: "Jive did not return a managed organization server address." });
    }
    const { url } = server;
    const { token, expiresAt } = yield* this.call("action", api.organizations.accessToken, { sessionToken: session.sessionToken, organization: name }, OrganizationAccess);
    if (expiresAt <= Date.now()) return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.accessToken), reason: "The organization access token has expired." });
    const bearer = e.Option.some(token);
    const reply = yield* this.convexReply("query", connectorGroups, {}, bearer, url);
    const check = mayCheckMissingGroups(reply)
      ? yield* this.convexReply("query", connectorGroups, {}, e.Option.none(), url)
      : reply;
    if (groupsFunctionMissing(check)) {
      // The unavailable groups query cannot check the caller's role. Ask core before offering the owner handoff.
      const { role } = yield* this.call("query", api.organizationMemberships.list, named, OrganizationRole);
      if (role !== "owner") return yield* new JiveServerRefused({ call: getFunctionName(api.organizationMemberships.list), reason: "Only an organization owner can choose the infrastructure repository." });
      return { status: "needsChoice", reason: "The organization's connector is available after server setup finishes." };
    }
    const groups = yield* decodeConvexReply(reply, ConnectorGroups);
    if (!groups.canConnect) return yield* new JiveServerRefused({ call: getFunctionName(connectorGroups), reason: "Only an organization owner can choose the infrastructure repository." });
    const connections = eligibleConnections({ groups, resource });
    if (connections.size === 0) return { status: "needsChoice", reason: "No git host connection has repositories enabled for this organization." };

    const requested = `${repository.owner}/${repository.name}`;
    const requestedName = requested.toLowerCase();
    let maybeChoice = e.Option.none<{ readonly connection: string; readonly instance: string }>();
    for (const connection of connections) {
      const listed = yield* this.call("action", repositoryChoices, { resource: resource.name, connection }, RepositoryChoices, bearer, url);
      if (listed.status === "refused") return yield* new JiveServerRefused({ call: getFunctionName(repositoryChoices), reason: listed.reason });
      for (const choice of listed.repositories) {
        if (choice.name.toLowerCase() !== requestedName) continue;
        if (e.Option.isSome(maybeChoice)) return { status: "needsChoice", reason: `More than one repository choice matches ${requested}.` };
        maybeChoice = e.Option.some({ connection, instance: choice.id });
      }
    }
    if (e.Option.isNone(maybeChoice)) return { status: "needsChoice", reason: `No eligible connection lists ${requested}.` };
    const answer = yield* this.call("action", api.organizations.chooseRequiredResource, { ...named, resource: resource.name, ...maybeChoice.value }, ChosenResource);
    if (answer.status === "refused") return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.chooseRequiredResource), reason: answer.reason });
    const remaining = pending.filter((other) => other.name !== resource.name).map(({ label }) => label);
    return remaining.length === 0 ? answer : { ...answer, remaining };
  }

  /**
   * Resolves `organization`'s deployment URL via `@jive-sh/server` using the job's `JIVE_API_AUDIENCE` OIDC token,
   * then POSTs to `<orgHttpBase><path>` authenticated with a separate OIDC token minted for
   * `jive-organization:<organization>`. Neither token is ever logged or allowed to echo back in a reply.
   */
  private *callOrganizationCiHttp<A>(input: {
    readonly organization: string;
    readonly idToken: (audience: string) => EffectGen<string, string>;
    readonly path: string;
    readonly body: Readonly<Record<string, unknown>>;
    readonly value: e.Schema.Codec<A, unknown>;
  }): EffectGen<A, JiveServerError> {
    const refused = (reason: string) => new JiveServerRefused({ call: input.path, reason });
    const tokenFor = (audience: string) => e.pipe(e.Effect.gen(() => input.idToken(audience)), e.Effect.mapError(refused));
    const directoryToken = yield* tokenFor(JIVE_API_AUDIENCE);
    const recordedUrl = yield* this.call(
      "query",
      authenticatedUrl,
      { name: input.organization },
      e.Schema.NullOr(e.Schema.NonEmptyString),
      e.Option.some(directoryToken),
    );
    if (recordedUrl === null) {
      return yield* refused(`Jive returned no organization deployment URL for ${input.organization} for this CI job`);
    }
    const url = yield* e.Effect.try({
      try: () => organizationActionsOrigin(recordedUrl) + input.path,
      catch: () => refused("the organization does not have a valid Convex HTTP Actions origin"),
    });
    const orgToken = yield* tokenFor(`jive-organization:${input.organization}`);
    const request = e.pipe(
      HttpClientRequest.post(url),
      HttpClientRequest.bodyJsonUnsafe(input.body),
      HttpClientRequest.bearerToken(orgToken),
    );
    const response = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.mapError((error) => new JiveServerUnreachable({ call: input.path, url, transportFailure: error.reason._tag })),
    );
    const raw = yield* e.pipe(
      HttpClientResponse.schemaJson(e.Schema.Struct({ body: e.Schema.Unknown }))(response),
      e.Effect.mapError(() => refused(`the organization's ${input.path} route returned an unexpected answer (HTTP ${response.status})`)),
    );
    const credentials = [directoryToken, orgToken].filter((entry) => entry.length > 0);
    if (credentials.length > 0 && repeatsCredential(raw.body, credentials)) {
      return yield* refused("The server returned a credential in its reply.");
    }
    const decoded = yield* e.pipe(
      e.Schema.decodeUnknownEffect(input.value)(raw.body),
      e.Effect.mapError(() => refused(`the organization's ${input.path} route returned an unexpected answer (HTTP ${response.status})`)),
    );
    const status = typeof raw.body === "object" && raw.body !== null && "status" in raw.body ? raw.body.status : undefined;
    if (response.status !== 200 && status !== "refused") {
      return yield* refused(`the organization's ${input.path} route returned HTTP ${response.status}`);
    }
    return decoded;
  }

  /**
   * Resolves `organization`'s Convex deployment URL (`organizations:list`) and exchanges `session` for a 10-minute
   * org-scoped bearer token (`organizations:accessToken`), reusing cached tokens until near expiry and clearing them
   * whenever the session token changes.
   */
  private *resolveOrganizationAccess({ session, organization }: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<{ readonly url: string; readonly token: string; readonly fromCache: boolean }, JiveServerError> {
    if (this.cachedOrganizationSessionToken !== session.sessionToken) {
      this.organizationAccessCache.clear();
      this.cachedOrganizationSessionToken = session.sessionToken;
    }
    const cached = this.organizationAccessCache.get(organization);
    if (cached !== undefined && cached.sessionToken === session.sessionToken && cached.expiresAt - ACCESS_TOKEN_REFRESH_MARGIN_MS > Date.now()) {
      return { url: cached.url, token: cached.token, fromCache: true };
    }
    this.organizationAccessCache.delete(organization);
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    const matches = directory.filter((entry) => entry.name === organization);
    const server = matches[0]?.convexServer;
    const maybeUrl = matches.length === 1 && server !== undefined ? organizationDeploymentUrl(server) : e.Option.none<string>();
    if (e.Option.isNone(maybeUrl)) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.list), reason: `Jive has no valid server address for organization ${organization}.` });
    }
    const url = maybeUrl.value;
    const { token, expiresAt } = yield* this.call("action", api.organizations.accessToken, {
      sessionToken: session.sessionToken,
      organization,
    }, OrganizationAccess);
    if (expiresAt <= Date.now()) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.accessToken), reason: "The organization access token has expired." });
    }
    this.organizationAccessCache.set(organization, { sessionToken: session.sessionToken, url, token, expiresAt });
    return { url, token, fromCache: false };
  }

  /**
   * Calls a function on `organization`'s Convex server authenticated with `organizations:accessToken`. Clears the
   * cached token on refusal, retrying once when the failed call used a cached token.
   */
  private *callOrganizationServer<F extends FunctionReference<"query" | "action" | "mutation">, A>(input: {
    readonly session: Session;
    readonly organization: string;
    readonly kind: F["_type"];
    readonly fn: F;
    readonly args: FunctionArgs<F>;
    readonly value: e.Schema.Codec<A, unknown>;
  }): EffectGen<A, JiveServerError> {
    const first = yield* this.resolveOrganizationAccess({ session: input.session, organization: input.organization });
    const attempt = yield* e.Effect.result(e.Effect.gen(() => this.call(input.kind, input.fn, input.args, input.value, e.Option.some(first.token), first.url)));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    if (attempt.failure._tag === "JiveServerRefused") {
      this.organizationAccessCache.delete(input.organization);
      if (first.fromCache) {
        const fresh = yield* this.resolveOrganizationAccess({ session: input.session, organization: input.organization });
        const retry = yield* e.Effect.result(e.Effect.gen(() => this.call(input.kind, input.fn, input.args, input.value, e.Option.some(fresh.token), fresh.url)));
        if (e.Result.isSuccess(retry)) return retry.success;
        if (retry.failure._tag === "JiveServerRefused") this.organizationAccessCache.delete(input.organization);
        return yield* e.Effect.fail(retry.failure);
      }
    }
    return yield* e.Effect.fail(attempt.failure);
  }

  /** `kind` is the function's own (`F["_type"]`), passed because `api` only carries it in types. An organization's deployment accepts its own bearer token. */
  private *call<F extends FunctionReference<"query" | "action" | "mutation">, A>(
    kind: F["_type"],
    fn: F,
    args: FunctionArgs<F>,
    value: e.Schema.Codec<A, unknown>,
    bearer: e.Option.Option<string> = e.Option.none(),
    url = convexUrl,
  ): EffectGen<A, JiveServerError> {
    const reply = yield* this.convexReply(kind, fn, args, bearer, url);
    return yield* decodeConvexReply(reply, value);
  }

  private *convexReply<F extends FunctionReference<"query" | "action" | "mutation">>(
    kind: F["_type"], fn: F, args: FunctionArgs<F>, bearer: e.Option.Option<string>, url: string,
  ) {
    const client = this.getDependency(HttpClient.HttpClient);
    const path = getFunctionName(fn);
    const failure = (reason: string) => new JiveServerRefused({ call: path, reason });
    const request = e.pipe(
      HttpClientRequest.post(`${url}/api/${kind}`),
      HttpClientRequest.bodyJsonUnsafe({ path, args: convexToJson(args as Value), format: "convex_encoded_json" }),
    );
    const answer = yield* e.pipe(
      client.execute(e.Option.isSome(bearer) ? HttpClientRequest.bearerToken(request, bearer.value) : request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ status: e.Schema.Number, body: e.Schema.Unknown }))),
      // Neither error quotes the body or the request, which can hold a token, claim secret or signature.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call: path, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(failure(`${url} answered in an unexpected shape`))),
    );
    // A validation error, a connector's refusal, or even a malformed success may echo a submitted credential.
    // Reject it before any field is printed, used as a destination or passed to another server.
    const credentials = [args.sessionToken, args.convexServer?.adminKey, args.blob, e.Option.getOrUndefined(bearer)]
      .filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    if (credentials.length && repeatsCredential(answer.body, credentials)) return yield* failure("The server returned a credential in its reply.");
    return { ...answer, path, url };
  }
}

function repeatsCredential(value: unknown, credentials: readonly string[]): boolean {
  if (typeof value === "string") return credentials.some((credential) => value.includes(credential));
  return value !== null && typeof value === "object" && Object.values(value).some((entry) => repeatsCredential(entry, credentials));
}

function* decodeConvexReply<A>(
  { path, url, status, body }: { path: string; url: string; status: number; body: unknown },
  value: e.Schema.Codec<A, unknown>,
): EffectGen<A, JiveServerRefused> {
  const failure = (reason: string) => new JiveServerRefused({ call: path, reason });
  const answer = yield* e.pipe(e.Schema.decodeUnknownEffect(ConvexAnswer)(body), e.Effect.mapError(() => failure(`${url} answered in an unexpected shape`)));
  if ("code" in answer) return yield* failure(`Convex returned HTTP ${status}: ${answer.message}`);
  if (answer.status === "error") return yield* failure(convexErrorReason(answer.errorData, answer.errorMessage));
  if (status !== 200) return yield* failure(`Convex returned HTTP ${status}.`);
  const decoded = yield* e.Effect.try({
    try: () => jsonToConvex(answer.value as Parameters<typeof jsonToConvex>[0]),
    catch: () => failure(`${path} answered in an unexpected encoding`),
  });
  return yield* e.pipe(e.Schema.decodeUnknownEffect(value)(decoded), e.Effect.mapError(() => failure(`${path} answered in an unexpected shape`)));
}

function convexErrorReason(errorData: unknown, fallback: string): string {
  if (typeof errorData === "string") return errorData;
  if (errorData !== null && typeof errorData === "object" && "message" in errorData && typeof errorData.message === "string") {
    return errorData.message;
  }
  return fallback;
}

function provisionAnswer(answer: typeof ProvisionValue.Type): ProvisionAnswer {
  switch (answer.status) {
    case "ready": return ProvisionAnswer.Ready({ instanceId: answer.instanceId, outputs: answer.outputs ?? {} });
    case "inProgress": return ProvisionAnswer.InProgress({ retryAfterSeconds: answer.retryAfterSeconds });
    case "personNeeded": return ProvisionAnswer.PersonNeeded({ reason: answer.reason, url: answer.url });
    case "passkeyApproval": return ProvisionAnswer.PasskeyApproval({
      reason: answer.reason, url: answer.url, rpId: answer.rpId, passkeyId: answer.passkeyId,
    });
    case "refused": return ProvisionAnswer.Refused({ reason: answer.reason });
  }
}

function organizationActionsOrigin(recorded: string): string {
  const url = new URL(recorded);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Expected a Convex HTTP Actions origin");
  }
  if (url.hostname.endsWith(".convex.cloud")) url.hostname = url.hostname.replace(/\.convex\.cloud$/, ".convex.site");
  if (!url.hostname.endsWith(".convex.site")) throw new Error("Expected a .convex.site origin");
  return url.origin;
}
