import * as e from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import { convexToJson, jsonToConvex } from "convex/values";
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
  connectArguments,
  ConnectResultValue,
  DeclaredResourcesResultValue,
  disconnectArguments,
  DisconnectResultValue,
  DiscoverResultValue,
  isGitHubOwnerLogin,
  onArguments,
  OnResultValue,
  type ConnectRequest,
  type ConnectResult,
  type DisconnectResult,
  type DiscoverResult,
  type OnRequest,
  type OnResult,
} from "./organization-connectors";
import type { OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import {
  encodeListRepositoriesArguments,
  encodeStartSignInArguments,
  organizationsCreateWithRepository,
  pendingGitHostList,
  pendingGitHostListRepositories,
  pendingGitHostOptions,
  pendingGitHostPollSignIn,
  pendingGitHostStartSignIn,
  PendingGitHostConnectionsValue,
  PendingGitHostConnectorsValue,
  PendingGitHostRepositoriesValue,
  PendingGitHostSignInValue,
  type DeployingRepository,
  type PendingGitHostConnectionSummary,
  type PendingGitHostConnector,
  type PendingGitHostRepositoriesResult,
  type PendingGitHostSignInResult,
} from "./org-init";
import {
  ChosenResource,
  ConnectorGroups,
  OrganizationAccess,
  OrganizationRole,
  OrganizationServers,
  RepositoryChoices,
  RequiredResources,
  connectorGroups,
  eligibleConnections,
  groupsFunctionMissing,
  mayCheckMissingGroups,
  repositoryChoices,
} from "./organization-repository";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import { DEFAULT_TOKEN_CACHE_CAPACITY, effectiveTokenExpiresAt, hashSessionToken, TOKEN_REFRESH_MARGIN_MS, TokenCache, tokenCacheKey } from "./token-cache";
import {
  JIVE_API_AUDIENCE,
  JiveServerRefused,
  JiveServerUnreachable,
  ProvisionAnswer,
  SignInClaim,
  SystemConnection,
  type IJiveServer,
  type JiveServerError,
  type OpenedSignInRequest,
  type NamedPipeline,
  type NewOrganization,
  type Session,
  type SessionAccount,
  type SignInCaller,
} from "./interface";

/**
 * Calls the server through Convex's HTTP API (`POST <deployment>/api/<query|action>`) in `convex_encoded_json`, the
 * format Convex's own clients use, encoded and decoded by `convex/values` (bytes travel as `{ "$bytes": … }`). Every
 * call names its function by `@jive-sh/server-client`'s `api`, so its path and arguments are the server's own types;
 * what comes back is decoded by `./contract`. The deployment URL comes from `@jive-sh/server-client` too.
 */

const ACCOUNT_CHECK_TIMEOUT = e.Duration.seconds(5);
const renewSession = makeFunctionReference<"mutation", { sessionToken: string }, typeof AccountValue.Encoded>("sessions:renew");
const authenticatedOrganization = makeFunctionReference<"query", Record<string, never>>("organizationBuildPlan:authenticatedOrganization");
const authenticatedUrl = makeFunctionReference<"query", { name: string }>("organizationBuildPlan:authenticatedUrl");
const OrganizationDirectoryValue = e.Schema.OptionFromNullOr(e.Schema.Struct({ name: e.Schema.NonEmptyString, url: e.Schema.NonEmptyString }));
const DeviceBoundOrganizationAccess = e.Schema.Struct({
  workerDeployment: e.Schema.String,
  token: e.Schema.NonEmptyString,
  expiresAt: e.Schema.Finite,
});
const WorkerGrantValue = e.Schema.Struct({ token: e.Schema.NonEmptyString, expiresAt: e.Schema.Finite });
const NPM_PROVISION_PATH = "/ci/package-registry/provision";

const ConvexAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.Unknown }),
  e.Schema.Struct({ status: e.Schema.Literal("error"), errorMessage: e.Schema.String, errorData: e.Schema.OptionFromOptionalKey(e.Schema.Unknown) }),
  e.Schema.Struct({ code: e.Schema.String, message: e.Schema.String }),
]);

// The server still requires the legacy programs field. Only executableNames carries display data.
const signInCaller = (caller: SignInCaller) => ({ programs: [], executableNames: [...caller.executableNames] });

interface CachedOrganizationServer {
  readonly url: string;
  readonly token: string;
  readonly expiresAt: number;
}

interface CachedOrganizationAccess {
  readonly token: string;
  readonly expiresAt: number;
}

interface CachedDeviceBoundOrganizationAccess {
  readonly workerDeployment: string;
  readonly token: string;
  readonly expiresAt: number;
}

interface CachedWorkerToken {
  readonly deployment: string;
  readonly token: string;
  readonly expiresAt: number;
}

class WorkerTokenExchangeRejected extends e.Data.TaggedError("WorkerTokenExchangeRejected")<{ readonly error: JiveServerRefused }> {}

export class JiveServerImpl extends implementing(modules.jiveServer).uses(HttpClient.HttpClient) implements IJiveServer {
  private readonly organizationServerCache = new TokenCache<CachedOrganizationServer, JiveServerError>({
    capacity: DEFAULT_TOKEN_CACHE_CAPACITY,
    refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
  });
  private readonly organizationAccessCache = new TokenCache<CachedOrganizationAccess, JiveServerError>({
    capacity: DEFAULT_TOKEN_CACHE_CAPACITY,
    refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
  });
  private readonly deviceBoundOrganizationAccessCache = new TokenCache<CachedDeviceBoundOrganizationAccess, JiveServerError>({
    capacity: DEFAULT_TOKEN_CACHE_CAPACITY,
    refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
  });
  private readonly workerTokenCache = new TokenCache<CachedWorkerToken, JiveServerError | WorkerTokenExchangeRejected>({
    capacity: DEFAULT_TOKEN_CACHE_CAPACITY,
    refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
  });

  clearOrganizationAccessCache(): void {
    this.organizationServerCache.clear();
    this.organizationAccessCache.clear();
    this.deviceBoundOrganizationAccessCache.clear();
    this.workerTokenCache.clear();
  }

  private trackSession(session: Session): string {
    const sessionHash = hashSessionToken(session.sessionToken);
    this.organizationServerCache.evictOtherSessions(sessionHash);
    this.organizationAccessCache.evictOtherSessions(sessionHash);
    this.deviceBoundOrganizationAccessCache.evictOtherSessions(sessionHash);
    this.workerTokenCache.evictOtherSessions(sessionHash);
    return sessionHash;
  }

  *listOrganizations(session: Session): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    return [...new Set(directory.map((entry) => entry.name))].sort();
  }

  *discoverOrganizationConnectors(input: { readonly session: Session; readonly organization: string }): EffectGen<DiscoverResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: connectorsDiscover,
      args: {},
      value: DiscoverResultValue,
    });
  }

  *declaredGitHostOrganizations(input: { readonly session: Session; readonly organization: string }): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const discovered = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: connectorsDiscover,
      args: {},
      value: DeclaredResourcesResultValue,
    });
    const call = getFunctionName(connectorsDiscover);
    if (discovered.status === "refused") return yield* new JiveServerRefused({ call, reason: discovered.reason });
    if (discovered.organization !== input.organization) {
      return yield* new JiveServerRefused({ call, reason: "The server returned declarations for a different organization." });
    }
    const owners = new Map<string, string>();
    for (const resource of discovered.declaredResources) {
      if (resource.provider !== "git-host" || resource.resourceType !== "organization") continue;
      if (!isGitHubOwnerLogin(resource.id)) {
        return yield* new JiveServerRefused({ call, reason: "The organization declared an invalid GitHub owner login." });
      }
      const login = resource.id.toLowerCase();
      if (!owners.has(login)) owners.set(login, resource.id);
    }
    return [...owners.values()];
  }

  *connectOrganizationConnector(
    input: ConnectRequest & {
      readonly session: Session;
      readonly organization: string;
    },
  ): EffectGen<ConnectResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsConnect,
      args: connectArguments(input),
      value: ConnectResultValue,
    });
  }

  *pollOrganizationConnect(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connector: string;
    readonly requestId: string;
    readonly id: string;
  }): EffectGen<ConnectResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsPollConnect,
      args: { connector: input.connector, requestId: input.requestId, id: input.id },
      value: ConnectResultValue,
    });
  }

  *disconnectOrganizationConnector(input: {
    readonly session: Session;
    readonly organization: string;
    readonly connection: string;
    readonly forgetUnreadable: boolean;
  }): EffectGen<DisconnectResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsDisconnect,
      args: disconnectArguments(input),
      value: DisconnectResultValue,
    });
  }

  *invokeOrganizationConnector(
    input: OnRequest & {
      readonly session: Session;
      readonly organization: string;
      readonly maybeWorkflow: e.Option.Option<string>;
    },
  ): EffectGen<OnResult, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: connectorsOn,
      args: onArguments(input),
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

  *invokeOrganizationConnectorAsCi(
    input: OnRequest & {
      readonly organization: string;
      readonly idToken: (audience: string) => EffectGen<string, string>;
    },
  ): EffectGen<OnResult, JiveServerError> {
    return yield* this.callOrganizationCiHttp({
      organization: input.organization,
      idToken: input.idToken,
      path: CI_CONNECTORS_ON_PATH,
      body: onArguments({ ...input, maybeWorkflow: e.Option.none() }),
      value: OnResultValue,
    });
  }
  *provisionOrganizationNpm({
    packageName,
    maybeOrganization,
    maybeRepositoryOwner,
    idToken,
  }: Parameters<IJiveServer["provisionOrganizationNpm"]>[0]): EffectGen<ProvisionAnswer, JiveServerError> {
    const refused = (reason: string) => new JiveServerRefused({ call: NPM_PROVISION_PATH, reason });
    const tokenFor = (audience: string) =>
      e.pipe(
        e.Effect.gen(() => idToken(audience)),
        e.Effect.mapError(refused),
      );
    const directoryToken = yield* tokenFor(JIVE_API_AUDIENCE);
    const maybeBearer = e.Option.some(directoryToken);
    const named = (name: string) =>
      e.Effect.map(
        e.Effect.gen(() => this.call("query", authenticatedUrl, { name }, e.Schema.OptionFromNullOr(e.Schema.NonEmptyString), maybeBearer)),
        e.Option.map((url) => ({ name, url })),
      );
    const maybeRecord = yield* e.Option.match(maybeOrganization, {
      onSome: named,
      onNone: () =>
        e.pipe(
          e.Effect.gen(() => this.call("query", authenticatedOrganization, {}, OrganizationDirectoryValue, maybeBearer)),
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
    if (e.Option.isNone(maybeRecord)) return yield* refused("Jive has no organization deployment registered for this publishing job");
    const record = maybeRecord.value;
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
    if (response.status !== 200 && body.status !== "refused")
      return yield* refused(`the organization's npm provisioning route returned HTTP ${response.status}`);
    return provisionAnswer(body);
  }

  *workerToken({ session, organization, purpose, sign }: Parameters<IJiveServer["workerToken"]>[0]) {
    const sessionHash = this.trackSession(session);
    const deviceBoundKey = tokenCacheKey([sessionHash, organization, "device-bound"]);
    const firstAccess = yield* this.acquireDeviceBoundOrganizationAccess({ session, sessionHash, organization, key: deviceBoundKey });
    const workerKey = tokenCacheKey([sessionHash, organization, purpose, firstAccess.value.workerDeployment]);
    const firstAccessExpiry = effectiveTokenExpiresAt(firstAccess.value);
    const firstAttempt = yield* e.Effect.result(
      e.Effect.gen(() =>
        this.workerTokenCache.getOrMint({
          key: workerKey,
          sessionHash,
          expiresAtOf: (grant) => Math.min(effectiveTokenExpiresAt(grant), firstAccessExpiry),
          mint: () => this.exchangeWorkerToken({ session, access: firstAccess.value, organization, purpose, sign }),
        }),
      ),
    );
    if (e.Result.isSuccess(firstAttempt)) return firstAttempt.success.value;
    if (firstAttempt.failure._tag !== "WorkerTokenExchangeRejected") {
      return yield* e.Effect.fail(firstAttempt.failure);
    }
    if (!firstAccess.fromCache) {
      return yield* e.Effect.fail(firstAttempt.failure.error);
    }
    // Cached device-bound org access token may have been rotated or revoked; evict and retry once with a fresh token.
    this.deviceBoundOrganizationAccessCache.deleteIf(deviceBoundKey, (cached) => cached.token === firstAccess.value.token);
    this.workerTokenCache.delete(workerKey);
    const freshAccess = yield* this.acquireDeviceBoundOrganizationAccess({ session, sessionHash, organization, key: deviceBoundKey });
    const freshWorkerKey = tokenCacheKey([sessionHash, organization, purpose, freshAccess.value.workerDeployment]);
    const freshAccessExpiry = effectiveTokenExpiresAt(freshAccess.value);
    const retry = yield* e.Effect.result(
      e.Effect.gen(() =>
        this.workerTokenCache.getOrMint({
          key: freshWorkerKey,
          sessionHash,
          expiresAtOf: (grant) => Math.min(effectiveTokenExpiresAt(grant), freshAccessExpiry),
          mint: () => this.exchangeWorkerToken({ session, access: freshAccess.value, organization, purpose, sign }),
        }),
      ),
    );
    if (e.Result.isSuccess(retry)) return retry.success.value;
    if (retry.failure._tag === "WorkerTokenExchangeRejected") {
      this.deviceBoundOrganizationAccessCache.deleteIf(deviceBoundKey, (cached) => cached.token === freshAccess.value.token);
      return yield* e.Effect.fail(retry.failure.error);
    }
    return yield* e.Effect.fail(retry.failure);
  }

  private *acquireDeviceBoundOrganizationAccess(input: {
    readonly session: Session;
    readonly sessionHash: string;
    readonly organization: string;
    readonly key: string;
  }) {
    return yield* this.deviceBoundOrganizationAccessCache.getOrMint({
      key: input.key,
      sessionHash: input.sessionHash,
      expiresAtOf: effectiveTokenExpiresAt,
      mint: () => this.fetchDeviceBoundOrganizationAccess({ session: input.session, organization: input.organization }),
    });
  }

  private *fetchDeviceBoundOrganizationAccess(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<CachedDeviceBoundOrganizationAccess, JiveServerError> {
    const call = "/worker/token";
    const refused = () => new JiveServerRefused({ call, reason: "The organization could not grant worker access." });
    const access = yield* this.call(
      "action",
      makeFunctionReference<"action">("organizations:accessToken"),
      {
        organization: input.organization,
        sessionToken: input.session.sessionToken,
        deviceBound: true,
      },
      DeviceBoundOrganizationAccess,
    );
    if (!/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(access.workerDeployment)) return yield* refused();
    const now = yield* e.Clock.currentTimeMillis;
    if (effectiveTokenExpiresAt(access) <= now) return yield* refused();
    return access;
  }

  private *exchangeWorkerToken(input: {
    readonly session: Session;
    readonly access: CachedDeviceBoundOrganizationAccess;
    readonly organization: string;
    readonly purpose: "work" | "intake";
    readonly sign: (message: string) => EffectGen<string, JiveServerError>;
  }): EffectGen<CachedWorkerToken, JiveServerError | WorkerTokenExchangeRejected> {
    const call = "/worker/token";
    const refused = () => new JiveServerRefused({ call, reason: "The organization could not grant worker access." });
    const url = organizationActionsOrigin(input.access.workerDeployment) + call;
    const signedAt = yield* e.Clock.currentTimeMillis;
    const tokenHash = new Bun.CryptoHasher("sha256").update(input.access.token).digest("hex");
    const signature = yield* input.sign(["jive-organization-worker", input.organization, input.purpose, signedAt, tokenHash].join("\n"));
    const request = e.pipe(
      HttpClientRequest.post(url),
      HttpClientRequest.bodyJsonUnsafe({ purpose: input.purpose, signedAt, signature }),
      HttpClientRequest.bearerToken(input.access.token),
    );
    const response = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.mapError(() => refused()),
    );
    if (response.status === 401 || response.status === 403) {
      return yield* new WorkerTokenExchangeRejected({ error: refused() });
    }
    if (response.status !== 200) return yield* refused();
    const grant = yield* e.pipe(
      HttpClientResponse.schemaBodyJson(WorkerGrantValue)(response),
      e.Effect.mapError(() => refused()),
    );
    const credentials = [input.session.sessionToken, input.access.token].filter((credential) => credential !== "");
    if (credentials.length > 0 && repeatsCredential(grant, credentials)) return yield* refused();
    const now = yield* e.Clock.currentTimeMillis;
    if (grant.expiresAt <= now || grant.expiresAt > input.access.expiresAt || effectiveTokenExpiresAt(grant) <= now) {
      return yield* refused();
    }
    return { deployment: input.access.workerDeployment, ...grant };
  }

  *openMachineSignInRequest(input: {
    readonly maybePreviousSession: e.Option.Option<Session>;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
    readonly callers: ReadonlyArray<SignInCaller>;
  }): EffectGen<OpenedSignInRequest, JiveServerError> {
    const call = "POST /sign-in-requests";
    const url = `${convexSiteUrl}/sign-in-requests`;
    const client = this.getDependency(HttpClient.HttpClient);
    const body = {
      ...e.Option.match(input.maybePreviousSession, { onNone: () => ({}), onSome: (session) => ({ previousSessionToken: session.sessionToken }) }),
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
    return { ...opened, approvalDevices: e.Option.getOrElse(opened.approvalDevices, () => 0) };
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
      client.execute(
        e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({ sessionToken: input.session.sessionToken, machine, signedAt, signature })),
      ),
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
    const added = yield* this.call(
      "action",
      api.signInRequests.addCaller,
      {
        requestId: request.requestId,
        claimSecret: request.claimSecret,
        caller: signInCaller(caller),
      },
      AddCallerValue,
    );
    return added === "added";
  }

  *claimSignInRequest({ request, signature }: { readonly request: OpenedSignInRequest; readonly signature: string }): EffectGen<SignInClaim, JiveServerError> {
    const claim = yield* this.call(
      "action",
      api.signInRequests.claim,
      { requestId: request.requestId, claimSecret: request.claimSecret, signature },
      ClaimValue,
    );
    switch (claim.status) {
      case "pending":
        return SignInClaim.Pending();
      case "gone":
        return SignInClaim.Gone();
      case "approved":
        return SignInClaim.Approved({ session: { sessionToken: claim.sessionToken, expiresAt: claim.expiresAt } });
    }
  }

  *signInPipeline(idToken: string): EffectGen<Session, JiveServerError> {
    const outcome = yield* this.call("action", api.pipelineSessions.signIn, {}, PipelineSignInValue, e.Option.some(idToken));
    if (outcome.status === "refused") {
      return yield* new JiveServerRefused({ call: "pipelineSessions:signIn", reason: `Jive refused to sign this job in: ${outcome.reason}` });
    }
    return { sessionToken: outcome.sessionToken, expiresAt: outcome.expiresAt };
  }

  *accountOf(session: Session, { renew }: { readonly renew: boolean }): EffectGen<e.Option.Option<SessionAccount>, JiveServerError> {
    const args = { sessionToken: session.sessionToken };
    const readAccount = () => (renew ? this.call("mutation", renewSession, args, AccountValue) : this.call("query", api.accounts.me, args, AccountValue));
    return yield* e.Effect.timeoutOrElse(e.Effect.gen(readAccount), {
      // git and ssh wait on this answer before they sign, so a network that swallows the request counts as no network.
      duration: ACCOUNT_CHECK_TIMEOUT,
      orElse: () =>
        e.Effect.fail(
          new JiveServerUnreachable({
            call: getFunctionName(renew ? renewSession : api.accounts.me),
            url: convexUrl,
            transportFailure: `no answer within ${e.Duration.format(ACCOUNT_CHECK_TIMEOUT)}`,
          }),
        ),
    });
  }

  *gitIdentityOf(session: Session): EffectGen<e.Option.Option<GitIdentity>, JiveServerError> {
    const { gitUsername: maybeName, gitEmail: maybeEmail } = yield* e.Effect.timeoutOrElse(
      e.Effect.gen(() => this.call("query", accountGitIdentity, { sessionToken: session.sessionToken }, GitIdentityValue)),
      {
        duration: ACCOUNT_CHECK_TIMEOUT,
        orElse: () =>
          e.Effect.fail(
            new JiveServerUnreachable({
              call: getFunctionName(accountGitIdentity),
              url: convexUrl,
              transportFailure: "no answer within " + e.Duration.format(ACCOUNT_CHECK_TIMEOUT),
            }),
          ),
      },
    );
    return e.Option.flatMap(e.Option.all({ name: maybeName, email: maybeEmail }), (identity) => e.Result.getSuccess(parseGitIdentity(identity)));
  }

  *createOrganizationPasskey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
    readonly origin: string;
    readonly challenge: string;
  }): EffectGen<OrganizationPasskey, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "action",
      fn: createPasskey,
      args: { rpId: input.rpId, origin: input.origin, challenge: input.challenge },
      value: OrganizationPasskey,
    });
  }

  *lookupOrganizationPasskey(input: {
    readonly session: Session;
    readonly organization: string;
    readonly rpId: string;
  }): EffectGen<e.Option.Option<OrganizationPasskey>, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: lookupPasskey,
      args: { rpId: input.rpId },
      value: LookupPasskeyValue,
    });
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

  *organizationSshPublicKey(input: { readonly session: Session; readonly organization: string }): EffectGen<e.Option.Option<string>, JiveServerError> {
    const maybeKey = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: organizationSshPublicKey,
      args: {},
      value: OrganizationSshPublicKeyValue,
    });
    return e.Option.map(maybeKey, ({ publicKey }) => publicKey);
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

  *connectable({ session, system }: { readonly session: Session; readonly system: "github" }): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const answer = yield* this.call("query", connectableGitHub, { sessionToken: session.sessionToken, system }, ConnectableValue);
    return answer.organizations;
  }

  *connectSystem({
    session,
    system,
    oneTimeCode,
  }: {
    readonly session: Session;
    readonly system: "github";
    readonly oneTimeCode: OneTimeCode;
  }): EffectGen<SystemConnection, JiveServerError> {
    const blob = JSON.stringify({ code: oneTimeCode.code, codeVerifier: oneTimeCode.codeVerifier, redirectUri: oneTimeCode.redirectUri });
    const answer = yield* this.call("action", connectGitHub, { sessionToken: session.sessionToken, system, blob }, ConnectValue);
    switch (answer.status) {
      case "connected":
        return SystemConnection.Connected({ account: answer.account, maybePreviousNotEnded: answer.previousNotEnded });
      case "refused":
        return SystemConnection.Refused({ reason: answer.reason });
    }
  }

  *provision({
    session,
    kind,
    instance,
    maybePipeline,
  }: {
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
      return yield* new JiveServerRefused({
        call: getFunctionName(api.organizations.create),
        reason: "Jive did not confirm the requested organization and hosting.",
      });
    }
    return { url: created.convexServer.url };
  }

  *listPendingGitHostConnectors(session: Session): EffectGen<ReadonlyArray<PendingGitHostConnector>, JiveServerError> {
    return yield* this.call("query", pendingGitHostOptions, { sessionToken: session.sessionToken }, PendingGitHostConnectorsValue);
  }

  *listPendingGitHostConnections(session: Session): EffectGen<ReadonlyArray<PendingGitHostConnectionSummary>, JiveServerError> {
    return yield* this.call("query", pendingGitHostList, { sessionToken: session.sessionToken }, PendingGitHostConnectionsValue);
  }

  *startPendingGitHostSignIn({
    session,
    system,
    inputs,
  }: {
    readonly session: Session;
    readonly system: string;
    readonly inputs: Readonly<Record<string, string>>;
  }): EffectGen<PendingGitHostSignInResult, JiveServerError> {
    const args = encodeStartSignInArguments({
      sessionToken: session.sessionToken,
      system,
      inputs: e.Option.liftPredicate(inputs, (given) => Object.keys(given).length > 0),
    });
    return yield* this.call("action", pendingGitHostStartSignIn, args, PendingGitHostSignInValue);
  }

  *pollPendingGitHostSignIn({
    session,
    system,
    requestId,
  }: {
    readonly session: Session;
    readonly system: string;
    readonly requestId: string;
  }): EffectGen<PendingGitHostSignInResult, JiveServerError> {
    return yield* this.call("action", pendingGitHostPollSignIn, { sessionToken: session.sessionToken, system, requestId }, PendingGitHostSignInValue);
  }

  *listPendingGitHostRepositories({
    session,
    pendingConnectionId,
    maybeOwner,
  }: {
    readonly session: Session;
    readonly pendingConnectionId: string;
    readonly maybeOwner: e.Option.Option<string>;
  }): EffectGen<PendingGitHostRepositoriesResult, JiveServerError> {
    const args = encodeListRepositoriesArguments({
      sessionToken: session.sessionToken,
      pendingConnectionId,
      owner: maybeOwner,
    });
    return yield* this.call("action", pendingGitHostListRepositories, args, PendingGitHostRepositoriesValue);
  }

  *createOrganizationWithRepository({
    session,
    name,
    convexServer,
    repository,
    pendingConnectionId,
  }: NewOrganization & {
    readonly session: Session;
    readonly repository: DeployingRepository;
    readonly pendingConnectionId: string;
  }): EffectGen<
    {
      readonly url: string;
      readonly maybeRepository: e.Option.Option<{ readonly owner: string; readonly name: string }>;
      readonly maybeStarterCommitSha: e.Option.Option<string>;
    },
    JiveServerError
  > {
    const created = yield* this.call(
      "action",
      organizationsCreateWithRepository,
      { sessionToken: session.sessionToken, name, convexServer, repository, pendingConnectionId },
      CreatedOrganizationValue,
    );
    if (created.name !== name || created.convexServer.hosting !== convexServer.hosting) {
      return yield* new JiveServerRefused({
        call: getFunctionName(organizationsCreateWithRepository),
        reason: "Jive did not confirm the requested organization and hosting.",
      });
    }
    return { url: created.convexServer.url, maybeRepository: created.repository, maybeStarterCommitSha: created.starterCommitSha };
  }

  *chooseOrganizationRepository({
    session,
    name,
    repository,
  }: OrganizationRepositoryRequest & { readonly session: Session }): EffectGen<RepositorySelection, JiveServerError> {
    const named = { name, sessionToken: session.sessionToken };
    const required = yield* this.call("query", api.organizations.requiredResources, named, RequiredResources);
    const pending = required.filter(({ chosen }) => !chosen);
    if (pending.length === 0) return { status: "satisfied" };
    const maybeResource = e.Option.filter(
      onlyOne(pending.filter(({ name }) => name === "infrastructureRepository")),
      ({ provider, type }) => provider === "git-host" && type === "repository",
    );
    if (e.Option.isNone(maybeResource)) {
      return { status: "needsChoice", reason: `Choose the organization's required resources in the app: ${pending.map(({ label }) => label).join(", ")}.` };
    }
    const resource = maybeResource.value;

    // Resolve the deployment through Jive. An IPC caller cannot supply a destination for the organization's token.
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    const maybeServer = e.Option.filter(
      serverOf(directory, name),
      ({ hosting, url }) => hosting === "managed" && /^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(url),
    );
    if (e.Option.isNone(maybeServer)) {
      return yield* new JiveServerRefused({
        call: getFunctionName(api.organizations.list),
        reason: "Jive did not return a managed organization server address.",
      });
    }
    const { url } = maybeServer.value;
    const sessionHash = this.trackSession(session);
    const {
      value: { token },
    } = yield* this.acquireStandardOrganizationAccess({ session, sessionHash, organization: name });
    const maybeBearer = e.Option.some(token);
    const reply = yield* this.convexReply("query", connectorGroups, {}, maybeBearer, url);
    const check = mayCheckMissingGroups(reply) ? yield* this.convexReply("query", connectorGroups, {}, e.Option.none(), url) : reply;
    if (groupsFunctionMissing(check)) {
      // The unavailable groups query cannot check the caller's role. Ask core before offering the owner handoff.
      const { role } = yield* this.call("query", api.organizationMemberships.list, named, OrganizationRole);
      if (role !== "owner")
        return yield* new JiveServerRefused({
          call: getFunctionName(api.organizationMemberships.list),
          reason: "Only an organization owner can choose the infrastructure repository.",
        });
      return { status: "needsChoice", reason: "The organization's connector is available after server setup finishes." };
    }
    const groups = yield* decodeConvexReply(reply, ConnectorGroups);
    if (!groups.canConnect)
      return yield* new JiveServerRefused({
        call: getFunctionName(connectorGroups),
        reason: "Only an organization owner can choose the infrastructure repository.",
      });
    const connections = eligibleConnections({ groups, resource });
    if (connections.size === 0) return { status: "needsChoice", reason: "No git host connection has repositories enabled for this organization." };

    const requested = `${repository.owner}/${repository.name}`;
    const requestedName = requested.toLowerCase();
    let maybeChoice = e.Option.none<{ readonly connection: string; readonly instance: string }>();
    for (const connection of connections) {
      const listed = yield* this.call("action", repositoryChoices, { resource: resource.name, connection }, RepositoryChoices, maybeBearer, url);
      if (listed.status === "refused") return yield* new JiveServerRefused({ call: getFunctionName(repositoryChoices), reason: listed.reason });
      for (const choice of listed.repositories) {
        if (choice.name.toLowerCase() !== requestedName) continue;
        if (e.Option.isSome(maybeChoice)) return { status: "needsChoice", reason: `More than one repository choice matches ${requested}.` };
        maybeChoice = e.Option.some({ connection, instance: choice.id });
      }
    }
    if (e.Option.isNone(maybeChoice)) return { status: "needsChoice", reason: `No eligible connection lists ${requested}.` };
    const answer = yield* this.call(
      "action",
      api.organizations.chooseRequiredResource,
      { ...named, resource: resource.name, ...maybeChoice.value },
      ChosenResource,
    );
    if (answer.status === "refused")
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.chooseRequiredResource), reason: answer.reason });
    const remaining = pending.filter((other) => other.name !== resource.name).map(({ label }) => label);
    return { ...answer, remaining: e.Option.liftPredicate(remaining, (names) => names.length > 0) };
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
    const tokenFor = (audience: string) =>
      e.pipe(
        e.Effect.gen(() => input.idToken(audience)),
        e.Effect.mapError(refused),
      );
    const directoryToken = yield* tokenFor(JIVE_API_AUDIENCE);
    const maybeRecordedUrl = yield* this.call(
      "query",
      authenticatedUrl,
      { name: input.organization },
      e.Schema.OptionFromNullOr(e.Schema.NonEmptyString),
      e.Option.some(directoryToken),
    );
    if (e.Option.isNone(maybeRecordedUrl)) {
      return yield* refused(`Jive returned no organization deployment URL for ${input.organization} for this CI job`);
    }
    const url = yield* e.Effect.try({
      try: () => organizationActionsOrigin(maybeRecordedUrl.value) + input.path,
      catch: () => refused("the organization does not have a valid Convex HTTP Actions origin"),
    });
    const orgToken = yield* tokenFor(`jive-organization:${input.organization}`);
    const request = e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe(input.body), HttpClientRequest.bearerToken(orgToken));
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
    const isRefusal = e.Predicate.hasProperty(raw.body, "status") && raw.body.status === "refused";
    if (response.status !== 200 && !isRefusal) {
      return yield* refused(`the organization's ${input.path} route returned HTTP ${response.status}`);
    }
    return decoded;
  }

  /**
   * Acquires a short-lived standard (non-device-bound) organization access token via `organizations:accessToken`,
   * sharing one bounded single-flight cache across all organization callers until shortly before expiry.
   */
  private *acquireStandardOrganizationAccess(input: { readonly session: Session; readonly sessionHash: string; readonly organization: string }) {
    const accessKey = tokenCacheKey([input.sessionHash, input.organization, "standard"]);
    return yield* this.organizationAccessCache.getOrMint({
      key: accessKey,
      sessionHash: input.sessionHash,
      expiresAtOf: effectiveTokenExpiresAt,
      mint: () => this.fetchStandardOrganizationAccess({ session: input.session, organization: input.organization }),
    });
  }

  private *fetchStandardOrganizationAccess(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<CachedOrganizationAccess, JiveServerError> {
    const access = yield* this.call(
      "action",
      api.organizations.accessToken,
      {
        sessionToken: input.session.sessionToken,
        organization: input.organization,
      },
      OrganizationAccess,
    );
    const now = yield* e.Clock.currentTimeMillis;
    if (effectiveTokenExpiresAt(access) <= now) {
      return yield* new JiveServerRefused({
        call: getFunctionName(api.organizations.accessToken),
        reason: "The organization access token has expired.",
      });
    }
    return access;
  }

  /**
   * Resolves `organization`'s Convex deployment URL (`organizations:list`) and exchanges `session` for a 10-minute
   * org-scoped bearer token (`organizations:accessToken`), reusing cached tokens with single-flight deduplication
   * until near expiry and clearing them whenever the session token changes.
   */
  private *resolveOrganizationAccess({
    session,
    organization,
  }: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<{ readonly url: string; readonly token: string; readonly fromCache: boolean }, JiveServerError> {
    const sessionHash = this.trackSession(session);
    const serverKey = tokenCacheKey([sessionHash, organization]);
    const resolved = yield* this.organizationServerCache.getOrMint({
      key: serverKey,
      sessionHash,
      expiresAtOf: effectiveTokenExpiresAt,
      mint: () => this.fetchOrganizationServer({ session, sessionHash, organization }),
    });
    return { url: resolved.value.url, token: resolved.value.token, fromCache: resolved.fromCache };
  }

  private *fetchOrganizationServer(input: {
    readonly session: Session;
    readonly sessionHash: string;
    readonly organization: string;
  }): EffectGen<CachedOrganizationServer, JiveServerError> {
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: input.session.sessionToken }, OrganizationServers);
    const maybeUrl = e.Option.flatMap(serverOf(directory, input.organization), organizationDeploymentUrl);
    if (e.Option.isNone(maybeUrl)) {
      return yield* new JiveServerRefused({
        call: getFunctionName(api.organizations.list),
        reason: `Jive has no valid server address for organization ${input.organization}.`,
      });
    }
    const { value: access } = yield* this.acquireStandardOrganizationAccess(input);
    return { url: maybeUrl.value, token: access.token, expiresAt: access.expiresAt };
  }

  private invalidateOrganizationAccess(input: { readonly session: Session; readonly organization: string; readonly token: string }): void {
    const sessionHash = hashSessionToken(input.session.sessionToken);
    this.organizationServerCache.deleteIf(tokenCacheKey([sessionHash, input.organization]), (cached) => cached.token === input.token);
    this.organizationAccessCache.deleteIf(tokenCacheKey([sessionHash, input.organization, "standard"]), (cached) => cached.token === input.token);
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
      this.invalidateOrganizationAccess({ session: input.session, organization: input.organization, token: first.token });
      if (first.fromCache) {
        const fresh = yield* this.resolveOrganizationAccess({ session: input.session, organization: input.organization });
        const retry = yield* e.Effect.result(
          e.Effect.gen(() => this.call(input.kind, input.fn, input.args, input.value, e.Option.some(fresh.token), fresh.url)),
        );
        if (e.Result.isSuccess(retry)) return retry.success;
        if (retry.failure._tag === "JiveServerRefused") {
          this.invalidateOrganizationAccess({ session: input.session, organization: input.organization, token: fresh.token });
        }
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
    maybeBearer: e.Option.Option<string> = e.Option.none(),
    url = convexUrl,
  ): EffectGen<A, JiveServerError> {
    const reply = yield* this.convexReply(kind, fn, args, maybeBearer, url);
    return yield* decodeConvexReply(reply, value);
  }

  private *convexReply<F extends FunctionReference<"query" | "action" | "mutation">>(
    kind: F["_type"],
    fn: F,
    args: FunctionArgs<F>,
    maybeBearer: e.Option.Option<string>,
    url: string,
  ) {
    const client = this.getDependency(HttpClient.HttpClient);
    const path = getFunctionName(fn);
    const failure = (reason: string) => new JiveServerRefused({ call: path, reason });
    const request = e.pipe(
      HttpClientRequest.post(`${url}/api/${kind}`),
      HttpClientRequest.bodyJsonUnsafe({ path, args: encodeArguments(args), format: "convex_encoded_json" }),
    );
    const answer = yield* e.pipe(
      client.execute(e.Option.isSome(maybeBearer) ? HttpClientRequest.bearerToken(request, maybeBearer.value) : request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ status: e.Schema.Number, body: e.Schema.Unknown }))),
      // Neither error quotes the body or the request, which can hold a token, claim secret or signature.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call: path, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(failure(`${url} answered in an unexpected shape`))),
    );
    // A validation error, a connector's refusal, or even a malformed success may echo a submitted credential.
    // Reject it before any field is printed, used as a destination or passed to another server.
    const credentials = e.Array.getSomes([
      field(args, "sessionToken"),
      e.Option.flatMap(field(args, "convexServer"), (server) => field(server, "adminKey")),
      field(args, "blob"),
      maybeBearer,
    ])
      .filter(e.Predicate.isString)
      .filter((credential) => credential !== "");
    if (credentials.length > 0 && repeatsCredential(answer.body, credentials)) return yield* failure("The server returned a credential in its reply.");
    return { ...answer, path, url };
  }
}

/** The one value there is; none when there is no value, or more than one to choose from. */
const onlyOne = <A>(values: ReadonlyArray<A>): e.Option.Option<A> => (values.length === 1 ? e.Array.head(values) : e.Option.none());

/** The server the directory names for an organization it lists once. */
const serverOf = (directory: typeof OrganizationServers.Type, organization: string) =>
  e.Option.flatMap(onlyOne(directory.filter(({ name }) => name === organization)), ({ convexServer }) => convexServer);

/** A call's arguments in `convex_encoded_json`, and a value read from it. */
const encodeArguments = e.flow(convexToJson, e.Schema.decodeUnknownSync(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));
const decodeValue: (encoded: unknown) => unknown = e.flow(e.Schema.decodeUnknownSync(e.Schema.MutableJson), jsonToConvex);

const field = (value: unknown, name: string): e.Option.Option<unknown> => (e.Predicate.hasProperty(value, name) ? e.Option.some(value[name]) : e.Option.none());

function repeatsCredential(value: unknown, credentials: readonly string[]): boolean {
  if (typeof value === "string") return credentials.some((credential) => value.includes(credential));
  return e.Predicate.isObjectOrArray(value) && Object.values(value).some((entry) => repeatsCredential(entry, credentials));
}

function* decodeConvexReply<A>(
  { path, url, status, body }: { path: string; url: string; status: number; body: unknown },
  value: e.Schema.Codec<A, unknown>,
): EffectGen<A, JiveServerRefused> {
  const failure = (reason: string) => new JiveServerRefused({ call: path, reason });
  const answer = yield* e.pipe(
    e.Schema.decodeUnknownEffect(ConvexAnswer)(body),
    e.Effect.mapError(() => failure(`${url} answered in an unexpected shape`)),
  );
  if ("code" in answer) return yield* failure(`Convex returned HTTP ${status}: ${answer.message}`);
  if (answer.status === "error") return yield* failure(convexErrorReason(answer.errorData, answer.errorMessage));
  if (status !== 200) return yield* failure(`Convex returned HTTP ${status}.`);
  return yield* e.pipe(
    e.Effect.try({
      try: () => decodeValue(answer.value),
      catch: () => failure(`${path} answered in an unexpected encoding`),
    }),
    e.Effect.flatMap(
      e.flow(
        e.Schema.decodeUnknownEffect(value),
        e.Effect.mapError(() => failure(`${path} answered in an unexpected shape`)),
      ),
    ),
  );
}

/** The reason a function threw: its data when that is text, or the message in it. */
const convexErrorReason = (maybeData: e.Option.Option<unknown>, fallback: string): string =>
  e.pipe(
    maybeData,
    e.Option.flatMap((data) => (typeof data === "string" ? e.Option.some(data) : field(data, "message"))),
    e.Option.filter(e.Predicate.isString),
    e.Option.getOrElse(() => fallback),
  );

function provisionAnswer(answer: typeof ProvisionValue.Type): ProvisionAnswer {
  switch (answer.status) {
    case "ready":
      return ProvisionAnswer.Ready({ instanceId: answer.instanceId, outputs: e.Option.getOrElse(answer.outputs, () => ({})) });
    case "inProgress":
      return ProvisionAnswer.InProgress({ retryAfterSeconds: answer.retryAfterSeconds });
    case "personNeeded":
      return ProvisionAnswer.PersonNeeded({ reason: answer.reason, url: answer.url });
    case "passkeyApproval":
      return ProvisionAnswer.PasskeyApproval({
        reason: answer.reason,
        url: answer.url,
        rpId: answer.rpId,
        maybePasskeyId: answer.passkeyId,
      });
    case "refused":
      return ProvisionAnswer.Refused({ reason: answer.reason });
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
