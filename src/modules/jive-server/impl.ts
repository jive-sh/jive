import * as e from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import { convexToJson, jsonToConvex } from "convex/values";
import { api, convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { CONNECTORS_ON_ACTION, OnActionArgsSchema } from "jive-abstract-organization/app/connectors/on-client.js";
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
  ChallengeId,
  DeniedChallenge,
  denyChallenge,
  listPendingChallenges,
  PendingOrganizationChallenges,
  type PendingOrganizationChallenge,
} from "./organization-two-factor";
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
import { CI_SESSION_PATH, CiSessionReply, isCiDeploymentUrl } from "./ci-exchange";
import {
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
  OrganizationRole,
  OrganizationServers,
  RepositoryChoices,
  RequiredResources,
  chooseRequiredResource,
  connectorGroups,
  eligibleConnections,
  groupsFunctionMissing,
  mayCheckMissingGroups,
  repositoryChoices,
} from "./organization-repository";
import { CompletionIndex, InstalledWorkflows, workflowList, type WorkflowSummaries } from "./completion";
import { MaybeWorkflowTask, WorkflowCounts, WorkflowTask, workflowCounts, workflowTask } from "./organization-workflows";
import { MyTeamsValue, myTeams, OrganizationNames, type Memberships } from "./memberships";
import { organizationIdentityOf, type OrganizationIdentity } from "./organization-domain";
import { deriveOrgSessionToken } from "./org-session-token";
import { CreatedTask, hasPrototypeKey, isWorkflowText, TaskMove } from "./workflow-mutations";
import { WorkflowClientFactory, type WorkflowTransport } from "./workflow-client";
import { WorkflowTaskPages } from "./workflow-task-pages";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import {
  JIVE_API_AUDIENCE,
  JiveServerRefused,
  JiveServerUnreachable,
  ProvisionAnswer,
  SignInClaim,
  SystemConnection,
  type CiConnectorRequest,
  type ConvexServerChoice,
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
const legacyCreateOrganization = makeFunctionReference<
  "action",
  {
    readonly sessionToken: string;
    readonly name: string;
    readonly convexServer: ConvexServerChoice;
  },
  typeof CreatedOrganizationValue.Encoded
>("organizations:create");
const authenticatedOrganization = makeFunctionReference<"query", Record<string, never>>("organizationBuildPlan:authenticatedOrganization");
const authenticatedUrl = makeFunctionReference<"query", { name: string }>("organizationBuildPlan:authenticatedUrl");
const OrganizationDirectoryValue = e.Schema.OptionFromNullOr(
  e.Schema.Struct({
    name: e.Schema.NonEmptyString,
    url: e.Schema.NonEmptyString,
  }),
);
const NPM_PROVISION_PATH = "/ci/package-registry/provision";

/** Exact Convex function paths local background workers (`skill-sync-daemon`) may invoke via `jive-daemon`. */
const ALLOWED_WORKER_FUNCTIONS: ReadonlySet<string> = new Set([
  "workers:take",
  "workers:complete",
  "workers:fail",
  "workers:heartbeat",
  "workers:findTasks",
  "workers:budgets",
  "workers:reportModels",
  "workers:resourceCall",
  "workers:commentGet",
  "workers:commentReact",
  "workers:commentReply",
  "workers:commentEdit",
  "workflowComments:commentGet",
  "workflowComments:commentReact",
  "workflowComments:commentReply",
  "workflowComments:commentEdit",
]);

/** Worker queries a local background worker (`skill-sync-daemon`) may wait on live through `jive-daemon` (`liveWorkerQuery`). */
const ALLOWED_WORKER_LIVE_QUERIES: ReadonlySet<string> = new Set(["workers:waiting"]);

/** Exact `.convex.site` HTTP routes local background workers (`skill-sync-daemon`) may invoke via `jive-daemon`. */
const ALLOWED_WORKER_HTTP_PATHS: Readonly<Record<"GET" | "POST", ReadonlySet<string>>> = {
  GET: new Set(["/worker/files"]),
  POST: new Set(["/worker/files", "/worker/feedback", "/worker/feedback/retract"]),
};

const WorkerArgsObject = e.Schema.Record(e.Schema.String, e.Schema.Unknown);
const decodeWorkerArgsObject = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(WorkerArgsObject));
const decodeWorkerArgsTuple = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Tuple([WorkerArgsObject])));

// The installed worker gets one connector operation. The organization still checks the member's grant.
const decodeConnectorCall = e.Schema.decodeUnknownOption(OnActionArgsSchema, { onExcessProperty: "error" });
const isWorkerPayload = e.Schema.is(WorkerArgsObject);
const isClassifierCall = (args: typeof WorkerArgsObject.Type): boolean =>
  e.Option.exists(
    decodeConnectorCall({ sessionToken: "", ...args }),
    (call) =>
      call.provider === "classifier" &&
      call.resource === "classifier" &&
      call.action === "classify" &&
      call.sessionToken === "" &&
      e.Option.isNone(call.connector) &&
      e.Option.isNone(call.workflow) &&
      e.Option.isNone(call.twoFactorApprovalId) &&
      e.Option.exists(call.args, (payload) => !Array.isArray(payload) && isWorkerPayload(payload)),
  );

// Decode the wire value without converting Convex's encoded result payload into native JS values.
const ClassifierReply = e.Schema.Struct({ status: e.Schema.Literal("success"), value: OnResultValue });
const encodeClassifierReply = e.Schema.encodeEffect(e.Schema.fromJsonString(ClassifierReply));

const invalidWorkflowResult = () =>
  new JiveServerRefused({ call: "workflow", reason: "The organization answered in an unexpected shape. Check the task state before continuing." });

const isWorkflowAccessRefused = e.Schema.is(
  e.Schema.Struct({
    status: e.Schema.Literal("error"),
    errorData: e.Schema.Struct({ tag: e.Schema.Literal("WorkflowAccessRefused") }),
  }),
);

const ConvexAnswer = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("success"),
    value: e.Schema.Unknown,
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("error"),
    errorMessage: e.Schema.String,
    errorData: e.Schema.OptionFromOptionalKey(e.Schema.Unknown),
  }),
  e.Schema.Struct({ code: e.Schema.String, message: e.Schema.String }),
]);

// The server still requires the legacy programs field. Only executableNames carries display data.
const signInCaller = (caller: SignInCaller) => ({
  programs: [],
  executableNames: [...caller.executableNames],
});

export class JiveServerImpl extends implementing(modules.jiveServer).uses(HttpClient.HttpClient) implements IJiveServer {
  /** Caches only organization deployment URLs and public domain identities per session (never any auth tokens). */
  private readonly organizationUrlCache = new Map<string, string>();
  private readonly organizationIdentityCache = new Map<string, e.Option.Option<OrganizationIdentity>>();
  private maybeCachedOrganizationSessionToken = e.Option.none<string>();

  clearOrganizationDirectoryCache(): void {
    this.organizationUrlCache.clear();
    this.organizationIdentityCache.clear();
    this.maybeCachedOrganizationSessionToken = e.Option.none();
  }

  *listOrganizations(session: Session): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    // Replace the whole directory on refresh so moves and revoked memberships invalidate old destinations.
    const names = namesOf(directory);
    if (!e.Schema.is(OrganizationNames)(names)) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.list), reason: "Invalid organization list" });
    }
    this.organizationUrlCache.clear();
    this.organizationIdentityCache.clear();
    this.maybeCachedOrganizationSessionToken = e.Option.some(session.sessionToken);
    for (const name of names) {
      const maybeUrl = e.Option.flatMap(serverOf(directory, name), organizationDeploymentUrl);
      if (e.Option.isSome(maybeUrl)) this.organizationUrlCache.set(name, maybeUrl.value);
      this.organizationIdentityCache.set(name, identityOf(directory, name));
    }
    return names;
  }

  *organizationIdentity({
    session,
    organization,
  }: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<e.Option.Option<OrganizationIdentity>, JiveServerError> {
    if (!e.Option.contains(this.maybeCachedOrganizationSessionToken, session.sessionToken)) {
      this.organizationUrlCache.clear();
      this.organizationIdentityCache.clear();
      this.maybeCachedOrganizationSessionToken = e.Option.some(session.sessionToken);
    }
    const maybeCached = e.Option.fromUndefinedOr(this.organizationIdentityCache.get(organization));
    if (e.Option.isSome(maybeCached)) return maybeCached.value;
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    const maybeIdentity = identityOf(directory, organization);
    if (e.Option.contains(this.maybeCachedOrganizationSessionToken, session.sessionToken)) {
      this.organizationIdentityCache.set(organization, maybeIdentity);
      const maybeUrl = e.Option.flatMap(serverOf(directory, organization), organizationDeploymentUrl);
      if (e.Option.isSome(maybeUrl)) this.organizationUrlCache.set(organization, maybeUrl.value);
    }
    return maybeIdentity;
  }

  *completionIndex(): EffectGen<CompletionIndex, JiveServerError> {
    const call = "GET /completion-index";
    const url = `${convexSiteUrl}/completion-index`;
    return yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(url)),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.flatMap(HttpClientResponse.filterStatusOk),
      e.Effect.flatMap(HttpClientResponse.schemaBodyJson(CompletionIndex)),
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(new JiveServerRefused({ call, reason: "Unexpected completion index format" }))),
    );
  }

  /** Pin the deployment and personal session for the entire command, including every continuation. */
  private *openWorkflowView({ session, organization }: { readonly session: Session; readonly organization: string }) {
    const maybeFactory = yield* e.Effect.serviceOption(WorkflowClientFactory);
    const maybeSessions = yield* e.Effect.serviceOption(modules.session);
    const refuse = (reason: string) => new JiveServerRefused({ call: "workflow", reason });
    if (e.Option.isNone(maybeFactory) || e.Option.isNone(maybeSessions)) {
      return yield* refuse("Workflow tasks are unavailable in this version. Update Jive and retry.");
    }
    const { url } = yield* this.resolveOrganizationUrl({ session, organization });
    const sessionToken = yield* e.Effect.tryPromise({
      try: () => deriveOrgSessionToken(session.sessionToken, organization),
      catch: () => refuse("Could not open an organization session. Sign in with `jive user login` and retry."),
    });
    const checkSession = function* () {
      const maybeCurrent = yield* maybeSessions.value.currentUser();
      if (!e.Option.exists(maybeCurrent, (current) => current.sessionToken === session.sessionToken)) {
        return yield* refuse("Your Jive session changed. Check the task state with the intended account before continuing.");
      }
    };
    const client = maybeFactory.value((call) => this.runWorkflowCall({ call, session, organization, url, sessionToken, checkSession }));
    return { client, sessionToken };
  }

  private *runWorkflowCall(input: {
    readonly call: WorkflowTransport;
    readonly session: Session;
    readonly organization: string;
    readonly url: string;
    readonly sessionToken: string;
    readonly checkSession: () => EffectGen<void, JiveServerRefused>;
  }): EffectGen<unknown, JiveServerError> {
    const { call, session, organization, url, sessionToken, checkSession } = input;
    const { reference, kind, args } = call;
    const refuse = (reason: string) => new JiveServerRefused({ call: getFunctionName(reference), reason });
    if (args.sessionToken !== sessionToken || repeatsCredential(args, [session.sessionToken])) {
      return yield* refuse("The workflow request contains an unexpected credential. Check the task arguments.");
    }
    if (kind === "mutation") {
      const named = { name: organization, sessionToken: session.sessionToken };
      const { role } = yield* this.call("query", api.organizationMemberships.list, named, OrganizationRole);
      if (role !== "owner") return yield* refuse("Only an owner of this organization may change its workflows.");
    }
    yield* checkSession();
    const unavailable = () =>
      refuse("Could not read the workflow. Check your membership and ask an owner to confirm the workflow is deployed with task reads.");
    const reply = yield* e.pipe(
      effunct(() => this.convexReply(kind, reference, args, e.Option.none(), url, e.Option.some(session.sessionToken)))(),
      e.Effect.mapError((error) => ("paginationOpts" in args && error._tag === "JiveServerRefused" ? unavailable() : error)),
    );
    yield* checkSession();
    const result = yield* e.Effect.result(effunct(() => decodeConvexReply(reply, e.Schema.Unknown))());
    if (e.Result.isFailure(result)) {
      const maybeCachedUrl = e.Option.fromUndefinedOr(this.organizationUrlCache.get(organization));
      if (e.Option.contains(this.maybeCachedOrganizationSessionToken, session.sessionToken) && e.Option.contains(maybeCachedUrl, url)) {
        this.organizationUrlCache.delete(organization);
        this.organizationIdentityCache.delete(organization);
      }
      if (isWorkflowAccessRefused(reply.body) && "paginationOpts" in args) {
        return yield* refuse("You need permission to read this organization's workflows. Ask an owner for access.");
      }
      if ("paginationOpts" in args) return yield* unavailable();
      return yield* result.failure;
    }
    // The SDK drops excess keys. Reject incomplete pages before it can erase Convex's split marker.
    if ("paginationOpts" in args && e.Option.contains(field(result.success, "pageStatus"), "SplitRequired")) {
      return yield* refuse("The organization returned an incomplete page. Ask an owner to check the deployment.");
    }
    return result.success;
  }

  private *workflowResult<A>(invoke: () => Promise<A>): EffectGen<A, JiveServerError> {
    return yield* e.Effect.tryPromise({
      try: invoke,
      catch: (error) => (error instanceof JiveServerRefused || error instanceof JiveServerUnreachable ? error : invalidWorkflowResult()),
    });
  }

  *readWorkflowTaskPages(input: Parameters<IJiveServer["readWorkflowTaskPages"]>[0]): ReturnType<IJiveServer["readWorkflowTaskPages"]> {
    const { request } = input;
    const { client, sessionToken } = yield* this.openWorkflowView(input);
    const pages = new WorkflowTaskPages(request);
    for (;;) {
      const args = { workflow: request.name, sessionToken, ...pages.pagination };
      const page =
        request._tag === "ListTasks"
          ? yield* this.workflowResult(() => client.tasks(args))
          : yield* this.workflowResult(() => client.taskNotes({ ...args, task: request.task }));
      const result = pages.acceptDecoded(page);
      if (e.Result.isFailure(result)) return yield* new JiveServerRefused({ call: "workflow tasks", reason: result.failure });
      if (e.Option.isSome(result.success)) return result.success.value;
    }
  }

  *listOrganizationWorkflows(input: { readonly session: Session; readonly organization: string }): EffectGen<WorkflowSummaries, JiveServerError> {
    const rows = yield* this.callOrganizationServer({ ...input, kind: "query", fn: workflowList, args: {}, value: InstalledWorkflows });
    return rows.map((row) => {
      const { name } = row;
      const maybePkg = e.Option.flatMapNullishOr(e.Option.fromNullishOr(row.registered), (entry) => entry.package);
      return e.Option.match(maybePkg, {
        onNone: () => ({ name }),
        onSome: (identity) => ({ name, packageName: identity.name, version: identity.version }),
      });
    });
  }

  *organizationWorkflowCounts(input: Parameters<IJiveServer["organizationWorkflowCounts"]>[0]): ReturnType<IJiveServer["organizationWorkflowCounts"]> {
    const { session, organization, workflow } = input;
    if (e.Option.isNone(yield* e.Effect.serviceOption(WorkflowClientFactory))) {
      return yield* this.callOrganizationServer({ session, organization, kind: "query", fn: workflowCounts, args: { workflow }, value: WorkflowCounts });
    }
    const { client, sessionToken } = yield* this.openWorkflowView(input);
    const { lines, steps, ends, manual } = yield* this.workflowResult(() => client.counts({ workflow, sessionToken }));
    return yield* this.projectWorkflowResult(WorkflowCounts, { lines, steps, ends, ...(e.Option.isSome(manual) ? { manual: manual.value } : {}) });
  }

  *organizationWorkflowTask(input: Parameters<IJiveServer["organizationWorkflowTask"]>[0]): ReturnType<IJiveServer["organizationWorkflowTask"]> {
    const { session, organization, workflow, task } = input;
    let maybeTask: e.Option.Option<WorkflowTask>;
    if (e.Option.isSome(yield* e.Effect.serviceOption(WorkflowClientFactory))) {
      const { client, sessionToken } = yield* this.openWorkflowView(input);
      const maybeRecord = yield* this.workflowResult(() => client.task({ workflow, task, sessionToken }));
      if (e.Option.isNone(maybeRecord)) return e.Option.none();
      const { endedAs, withdrawn, ...record } = maybeRecord.value;
      maybeTask = e.Option.some(
        yield* this.projectWorkflowResult(WorkflowTask, {
          ...record,
          ...(e.Option.isSome(endedAs) ? { endedAs: endedAs.value } : {}),
          ...(e.Option.isSome(withdrawn) ? { withdrawn: withdrawn.value } : {}),
        }),
      );
    } else {
      maybeTask = yield* this.callOrganizationServer({
        session,
        organization,
        kind: "query",
        fn: workflowTask,
        args: { workflow, task },
        value: MaybeWorkflowTask,
      });
    }
    if (e.Option.exists(maybeTask, (row) => row.workflow !== workflow || row.id !== task)) {
      return yield* new JiveServerRefused({
        call: getFunctionName(workflowTask),
        reason: "The organization returned a different task. Check the workflow and task ID.",
      });
    }
    return maybeTask;
  }

  *listMemberships(session: Session): EffectGen<Memberships, JiveServerError> {
    // Leave the daemon time to check the session again before its eight-second membership timeout.
    const finishBy = (yield* e.Clock.currentTimeMillis) + 7_000;
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    const organizations = namesOf(directory);
    if (!e.Schema.is(OrganizationNames)(organizations)) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.list), reason: "Invalid organization list" });
    }
    // Use this directory snapshot for every team query. A slow or older deployment must not hide other memberships.
    const deadline = Math.min(finishBy, (yield* e.Clock.currentTimeMillis) + 3_000);
    const rows = yield* e.Effect.forEach(
      organizations,
      (organization) => e.Effect.gen(() => this.membershipTeams(session, directory, organization, deadline)),
      { concurrency: 8 },
    );
    const organizationDomains = e.Array.getSomes(
      organizations.map((organization) =>
        e.Option.map(identityOf(directory, organization), ({ uuid, domain }) => ({
          organization,
          uuid,
          domain,
        })),
      ),
    );
    return {
      organizations,
      organizationTeams: e.Array.getSomes(rows),
      ...(organizationDomains.length > 0 ? { organizationDomains } : {}),
    };
  }

  private *membershipTeams(session: Session, directory: typeof OrganizationServers.Type, organization: string, deadline: number) {
    const maybeUrl = e.Option.flatMap(serverOf(directory, organization), organizationDeploymentUrl);
    const remaining = deadline - (yield* e.Clock.currentTimeMillis);
    if (remaining <= 0 || e.Option.isNone(maybeUrl)) return e.Option.none<Memberships["organizationTeams"][number]>();
    const sessionToken = yield* e.Effect.promise(() => deriveOrgSessionToken(session.sessionToken, organization));
    return yield* e.pipe(
      e.Effect.gen(() => this.call("query", myTeams, { sessionToken }, MyTeamsValue, e.Option.none(), maybeUrl.value)),
      e.Effect.map(({ teams }) => ({ organization, teams: [...new Set(teams)].sort() })),
      e.Effect.timeout(e.Duration.millis(remaining)),
      e.Effect.option,
    );
  }

  private *projectWorkflowResult<A>(schema: e.Schema.Codec<A, unknown>, value: unknown): EffectGen<A, JiveServerRefused> {
    return yield* e.pipe(e.Schema.decodeUnknownEffect(schema)(value), e.Effect.mapError(invalidWorkflowResult));
  }

  *createTask(input: Parameters<IJiveServer["createTask"]>[0]): ReturnType<IJiveServer["createTask"]> {
    const { workflow, fields, maybeEvent } = input;
    if (hasPrototypeKey(fields)) {
      return yield* new JiveServerRefused({ call: "create task", reason: "Rename the __proto__ key in --fields before creating the task." });
    }
    const { client, sessionToken } = yield* this.openWorkflowView(input);
    const created = yield* this.workflowResult(() => client.createTask({ workflow, fields, maybeEvent, sessionToken }));
    return yield* this.projectWorkflowResult(CreatedTask, created);
  }

  *moveTaskTo(input: Parameters<IJiveServer["moveTaskTo"]>[0]): ReturnType<IJiveServer["moveTaskTo"]> {
    const { session, workflow, task, step } = input;
    if (!isWorkflowText(task) || !isWorkflowText(step) || task.includes(session.sessionToken) || step.includes(session.sessionToken)) {
      return yield* new JiveServerRefused({ call: "move task", reason: "Check the task ID and step name. Use plain text on one line." });
    }
    const { client, sessionToken } = yield* this.openWorkflowView(input);
    if (task.includes(sessionToken) || step.includes(sessionToken)) {
      return yield* new JiveServerRefused({ call: "move task", reason: "Check the task ID and step name. Use plain text on one line." });
    }
    const move = yield* this.workflowResult(() => client.moveTaskTo({ workflow, task, step, sessionToken }));
    return yield* this.projectWorkflowResult(TaskMove, move);
  }

  *denyOrganizationChallenge(input: {
    readonly session: Session;
    readonly organization: string;
    readonly challengeId: string;
  }): EffectGen<void, JiveServerError> {
    const refused = () => new JiveServerRefused({ call: getFunctionName(denyChallenge), reason: "Could not confirm the requested denial" });
    if (!e.Schema.is(ChallengeId)(input.challengeId)) return yield* refused();
    const decision = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "mutation",
      fn: denyChallenge,
      args: { challengeId: input.challengeId },
      value: DeniedChallenge,
    });
    if (decision.challengeId !== input.challengeId) return yield* refused();
  }

  *listPendingOrganizationChallenges(input: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<ReadonlyArray<PendingOrganizationChallenge>, JiveServerError> {
    return yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: listPendingChallenges,
      args: {},
      value: PendingOrganizationChallenges,
    });
  }

  *discoverOrganizationConnectors(input: { readonly session: Session; readonly organization: string }): EffectGen<DiscoverResult, JiveServerError> {
    const reply = yield* this.callOrganizationServer({
      session: input.session,
      organization: input.organization,
      kind: "query",
      fn: connectorsDiscover,
      args: {},
      value: DiscoverResultValue,
    });
    if (reply.status === "discovered" && reply.organization !== input.organization) {
      return { status: "refused", reason: "The server returned a catalog for a different organization." };
    }
    return reply;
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
      return yield* new JiveServerRefused({
        call,
        reason: "The server returned declarations for a different organization.",
      });
    }
    const owners = new Map<string, string>();
    for (const resource of discovered.declaredResources) {
      if (resource.provider !== "git-host" || resource.resourceType !== "organization") continue;
      if (!isGitHubOwnerLogin(resource.id)) {
        return yield* new JiveServerRefused({
          call,
          reason: "The organization declared an invalid GitHub owner login.",
        });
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
      args: {
        connector: input.connector,
        requestId: input.requestId,
        id: input.id,
      },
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

  *discoverOrganizationConnectorsAsCi(input: CiConnectorRequest): EffectGen<DiscoverResult, JiveServerError> {
    const call = getFunctionName(connectorsDiscover);
    const { url, sessionToken } = yield* this.ciConnectorSession({ ...input, call });
    const catalog = yield* this.call("query", connectorsDiscover, { sessionToken }, DiscoverResultValue, e.Option.none(), url);
    if (catalog.status === "discovered" && catalog.organization !== input.organization) {
      return yield* new JiveServerRefused({ call, reason: "The server returned connectors for a different organization." });
    }
    return catalog;
  }

  *invokeOrganizationConnectorAsCi(input: CiConnectorRequest & OnRequest): EffectGen<OnResult, JiveServerError> {
    const { url, sessionToken } = yield* this.ciConnectorSession({ ...input, call: getFunctionName(connectorsOn) });
    const args = onArguments({ ...input, maybeWorkflow: e.Option.none() });
    return yield* this.call("action", connectorsOn, { ...args, sessionToken }, OnResultValue, e.Option.none(), url);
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
      e.Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
      }),
      e.Effect.mapError(
        (error) =>
          new JiveServerUnreachable({
            call: NPM_PROVISION_PATH,
            url,
            transportFailure: error.reason._tag,
          }),
      ),
    );
    const { body } = yield* e.pipe(
      HttpClientResponse.schemaJson(e.Schema.Struct({ body: ProvisionValue }))(response),
      e.Effect.mapError(() => refused(`the organization's npm provisioning route returned an unexpected answer (HTTP ${response.status})`)),
    );
    if (response.status !== 200 && body.status !== "refused")
      return yield* refused(`the organization's npm provisioning route returned HTTP ${response.status}`);
    return provisionAnswer(body);
  }

  *proxyOrganizationWorkerFunction({
    session,
    organization,
    kind,
    path,
    argsJson,
  }: Parameters<IJiveServer["proxyOrganizationWorkerFunction"]>[0]): EffectGen<{ readonly status: number; readonly bodyJson: string }, JiveServerError> {
    if (path !== CONNECTORS_ON_ACTION && !ALLOWED_WORKER_FUNCTIONS.has(path)) {
      return yield* new JiveServerRefused({ call: "worker function", reason: "The worker proxy does not allow this function." });
    }
    const refused = (reason: string) => new JiveServerRefused({ call: path, reason });
    const maybeUnwrappedArgs = e.Option.orElse(decodeWorkerArgsObject(argsJson), () => e.Option.map(decodeWorkerArgsTuple(argsJson), ([only]) => only));
    if (e.Option.isNone(maybeUnwrappedArgs)) {
      return yield* refused("Worker proxy arguments must be a JSON object.");
    }
    if (path === CONNECTORS_ON_ACTION && (kind !== "action" || !isClassifierCall(maybeUnwrappedArgs.value))) {
      return yield* refused("The worker proxy only allows classifier.classifier classify without overrides.");
    }
    const url = yield* this.workerOrganizationUrl({ session, organization });
    const orgToken = yield* e.Effect.promise(() => deriveOrgSessionToken(session.sessionToken, organization));
    const argsWithToken = {
      ...maybeUnwrappedArgs.value,
      sessionToken: orgToken,
    };
    const request = e.pipe(
      HttpClientRequest.post(`${url}/api/${kind}`),
      HttpClientRequest.bodyJsonUnsafe({
        path,
        args: argsWithToken,
        format: "convex_encoded_json",
      }),
    );
    const response = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
      }),
      e.Effect.mapError(
        (error) =>
          new JiveServerUnreachable({
            call: path,
            url,
            transportFailure: error.reason._tag,
          }),
      ),
    );
    if (path === CONNECTORS_ON_ACTION) {
      const invalid = () => refused("The organization returned an invalid classifier response.");
      if (response.status !== 200) return yield* invalid();
      const maybeBody = yield* e.pipe(response.json, e.Effect.map(e.Option.fromNullOr), e.Effect.mapError(invalid));
      if (e.Option.isNone(maybeBody)) return yield* invalid();
      const body = maybeBody.value;
      if (repeatsCredential(body, [session.sessionToken, orgToken])) {
        return yield* refused("The server returned a credential in its reply.");
      }
      const reply = yield* e.pipe(e.Schema.decodeUnknownEffect(ClassifierReply)(body), e.Effect.mapError(invalid));
      if (reply.value.status === "two_factor_required") {
        return yield* refused("The classifier action requires approval.");
      }
      // Forward only the typed success or refusal. Never return the raw envelope, logs or challenge material.
      const bodyJson = yield* e.pipe(encodeClassifierReply(reply), e.Effect.mapError(invalid));
      return { status: response.status, bodyJson };
    }
    const bodyText = yield* e.pipe(
      response.text,
      e.Effect.mapError(() => refused(`Could not read ${path} response from organization server.`)),
    );
    if (bodyText.includes(session.sessionToken) || bodyText.includes(orgToken)) {
      return yield* refused("The server returned a credential in its reply.");
    }
    return { status: response.status, bodyJson: bodyText };
  }

  *liveWorkerQuery({
    session,
    organization,
    path,
    argsJson,
  }: Parameters<IJiveServer["liveWorkerQuery"]>[0]): EffectGen<
    { readonly url: string; readonly args: Readonly<Record<string, unknown>>; readonly withheld: ReadonlyArray<string> },
    JiveServerError
  > {
    if (!ALLOWED_WORKER_LIVE_QUERIES.has(path)) {
      return yield* new JiveServerRefused({ call: "worker subscription", reason: "The worker proxy does not allow this live query." });
    }
    const maybeArgs = decodeWorkerArgsObject(argsJson);
    if (e.Option.isNone(maybeArgs)) {
      return yield* new JiveServerRefused({ call: path, reason: "Worker proxy arguments must be a JSON object." });
    }
    const url = yield* this.workerOrganizationUrl({ session, organization });
    const orgToken = yield* e.Effect.promise(() => deriveOrgSessionToken(session.sessionToken, organization));
    return { url, args: { ...maybeArgs.value, sessionToken: orgToken }, withheld: [session.sessionToken, orgToken] };
  }

  *proxyOrganizationWorkerHttp({
    session,
    organization,
    method,
    pathAndQuery,
    maybeContentType,
    maybeBodyBase64,
  }: Parameters<IJiveServer["proxyOrganizationWorkerHttp"]>[0]): EffectGen<
    {
      readonly status: number;
      readonly maybeContentType: e.Option.Option<string>;
      readonly bodyBase64: string;
    },
    JiveServerError
  > {
    const refused = (reason: string) => new JiveServerRefused({ call: "worker HTTP", reason });
    if (!pathAndQuery.startsWith("/") || pathAndQuery.startsWith("//") || pathAndQuery.includes("..") || /[\r\n\0]/.test(pathAndQuery)) {
      return yield* refused("Invalid worker HTTP path.");
    }
    const queryIndex = pathAndQuery.indexOf("?");
    const pathname = queryIndex === -1 ? pathAndQuery : pathAndQuery.slice(0, queryIndex);
    if (!ALLOWED_WORKER_HTTP_PATHS[method].has(pathname)) {
      return yield* refused("The worker HTTP proxy does not allow this method and route.");
    }
    const deploymentUrl = yield* this.workerOrganizationUrl({ session, organization });
    const targetUrl = yield* e.Effect.try({
      try: () => {
        const siteOrigin = organizationActionsOrigin(deploymentUrl);
        const resolved = new URL(pathAndQuery, siteOrigin);
        if (resolved.origin !== siteOrigin || resolved.pathname !== pathname) {
          throw new Error("Path escaped organization HTTP origin");
        }
        return resolved.toString();
      },
      catch: () => refused("The organization does not have a valid Convex HTTP Actions origin."),
    });
    const orgToken = yield* e.Effect.promise(() => deriveOrgSessionToken(session.sessionToken, organization));
    let request = method === "GET" ? HttpClientRequest.get(targetUrl) : HttpClientRequest.post(targetUrl);
    request = HttpClientRequest.bearerToken(request, orgToken);
    if (e.Option.isSome(maybeContentType)) {
      request = HttpClientRequest.setHeader(request, "content-type", maybeContentType.value);
    }
    if (method === "POST" && e.Option.isSome(maybeBodyBase64)) {
      const bodyBytes = new Uint8Array(Buffer.from(maybeBodyBase64.value, "base64"));
      request = HttpClientRequest.bodyUint8Array(request, bodyBytes);
    }
    const response = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
      }),
      e.Effect.mapError(
        (error) =>
          new JiveServerUnreachable({
            call: pathname,
            url: new URL(targetUrl).origin,
            transportFailure: error.reason._tag,
          }),
      ),
    );
    const buffer = yield* e.pipe(
      response.arrayBuffer,
      e.Effect.mapError(() => refused(`Could not read ${pathname} response from organization server.`)),
    );
    const bytes = new Uint8Array(buffer);
    const decodedText = new TextDecoder().decode(bytes);
    if (decodedText.includes(session.sessionToken) || decodedText.includes(orgToken)) {
      return yield* refused("The server returned a credential in its reply.");
    }
    const maybeResponseContentType = e.Option.fromUndefinedOr(response.headers["content-type"]);
    return {
      status: response.status,
      maybeContentType: maybeResponseContentType,
      bodyBase64: Buffer.from(bytes).toString("base64"),
    };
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
      ...e.Option.match(input.maybePreviousSession, {
        onNone: () => ({}),
        onSome: (session) => ({ previousSessionToken: session.sessionToken }),
      }),
      machine: input.machine,
      signedAt: input.signedAt,
      signature: input.signature,
      callers: input.callers.map(signInCaller),
      jiveVersion: version,
    };
    const answer = yield* e.pipe(
      client.execute(e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe(body))),
      e.Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
      }),
      // A refusal answers 403 with its reason in the same shape, so the status is not checked here.
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: MachineOpenValue }))),
      // Neither error quotes the body, which holds the previous session token.
      e.Effect.catchTag("HttpClientError", (error) =>
        e.Effect.fail(
          new JiveServerUnreachable({
            call,
            url,
            transportFailure: error.reason._tag,
          }),
        ),
      ),
      e.Effect.catchTag("SchemaError", () =>
        e.Effect.fail(
          new JiveServerRefused({
            call,
            reason: `${url} answered in an unexpected shape`,
          }),
        ),
      ),
    );
    if (answer.body.status === "refused") return yield* new JiveServerRefused({ call, reason: answer.body.reason });
    const opened = answer.body.request;
    return {
      ...opened,
      approvalDevices: e.Option.getOrElse(opened.approvalDevices, () => 0),
    };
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
        e.pipe(
          HttpClientRequest.post(url),
          HttpClientRequest.bodyJsonUnsafe({
            sessionToken: input.session.sessionToken,
            machine,
            signedAt,
            signature,
          }),
        ),
      ),
      e.Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
      }),
      // A refusal answers 403 with its reason in the same shape, so the status is not checked here.
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: CheckInValue }))),
      // Neither error quotes the body, which holds the session token.
      e.Effect.catchTag("HttpClientError", (error) =>
        e.Effect.fail(
          new JiveServerUnreachable({
            call,
            url,
            transportFailure: error.reason._tag,
          }),
        ),
      ),
      e.Effect.catchTag("SchemaError", () =>
        e.Effect.fail(
          new JiveServerRefused({
            call,
            reason: `${url} answered in an unexpected shape`,
          }),
        ),
      ),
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
      {
        requestId: request.requestId,
        claimSecret: request.claimSecret,
        signature,
      },
      ClaimValue,
    );
    switch (claim.status) {
      case "pending":
        return SignInClaim.Pending();
      case "gone":
        return SignInClaim.Gone();
      case "approved":
        return SignInClaim.Approved({
          session: {
            sessionToken: claim.sessionToken,
            expiresAt: claim.expiresAt,
          },
        });
    }
  }

  *exchangeCiJob({
    url,
    idToken,
    repositoryId,
  }: {
    readonly url: string;
    readonly idToken: string;
    readonly repositoryId: string;
  }): EffectGen<Session, JiveServerError> {
    const refused = () => new JiveServerRefused({ call: "CI session exchange", reason: "The organization did not issue a valid job session" });
    if (!isCiDeploymentUrl(url) || !idToken.trim()) return yield* refused();
    const endpoint = organizationActionsOrigin(url) + CI_SESSION_PATH;
    const request = e.pipe(HttpClientRequest.post(endpoint), HttpClientRequest.bodyJsonUnsafe({}), HttpClientRequest.bearerToken(idToken));
    const { body } = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(request),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ status: e.Schema.Literal(200), body: CiSessionReply }))),
      e.Effect.mapError(refused),
    );
    const now = yield* e.Clock.currentTimeMillis;
    if (
      body.holder !== `${body.kind === "job" ? "repository" : "ci-job"}:${repositoryId}` ||
      body.sessionToken.includes(idToken) ||
      body.expiresAt <= now ||
      body.expiresAt > now + 3_600_000
    )
      return yield* refused();
    return { sessionToken: body.sessionToken, expiresAt: body.expiresAt };
  }

  *signInPipeline(idToken: string): EffectGen<Session, JiveServerError> {
    const outcome = yield* this.call("action", api.pipelineSessions.signIn, {}, PipelineSignInValue, e.Option.some(idToken));
    if (outcome.status === "refused") {
      return yield* new JiveServerRefused({
        call: "pipelineSessions:signIn",
        reason: `Jive refused to sign this job in: ${outcome.reason}`,
      });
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
      args: {
        rpId: input.rpId,
        origin: input.origin,
        challenge: input.challenge,
      },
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
    const blob = JSON.stringify({
      code: oneTimeCode.code,
      codeVerifier: oneTimeCode.codeVerifier,
      redirectUri: oneTimeCode.redirectUri,
    });
    const answer = yield* this.call("action", connectGitHub, { sessionToken: session.sessionToken, system, blob }, ConnectValue);
    switch (answer.status) {
      case "connected":
        return SystemConnection.Connected({
          account: answer.account,
          maybePreviousNotEnded: answer.previousNotEnded,
        });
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
          ...e.Option.match(maybeEnvironment, {
            onNone: () => ({}),
            onSome: (environment) => ({ environment }),
          }),
        },
      }),
    });
    const answer = yield* this.call("action", api.provision.default, { sessionToken: session.sessionToken, kind, instance, ...pipeline }, ProvisionValue);
    return provisionAnswer(answer);
  }

  *createOrganization({ session, name, convexServer }: NewOrganization & { readonly session: Session }): EffectGen<{ readonly url: string }, JiveServerError> {
    const created = yield* this.call("action", legacyCreateOrganization, { sessionToken: session.sessionToken, name, convexServer }, CreatedOrganizationValue);
    if (created.name !== name || created.convexServer.hosting !== convexServer.hosting) {
      return yield* new JiveServerRefused({
        call: getFunctionName(legacyCreateOrganization),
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
      readonly maybeRepository: e.Option.Option<{
        readonly owner: string;
        readonly name: string;
      }>;
      readonly maybeStarterCommitSha: e.Option.Option<string>;
    },
    JiveServerError
  > {
    const created = yield* this.call(
      "action",
      organizationsCreateWithRepository,
      {
        sessionToken: session.sessionToken,
        name,
        convexServer,
        repository,
        pendingConnectionId,
      },
      CreatedOrganizationValue,
    );
    if (created.name !== name || created.convexServer.hosting !== convexServer.hosting) {
      return yield* new JiveServerRefused({
        call: getFunctionName(organizationsCreateWithRepository),
        reason: "Jive did not confirm the requested organization and hosting.",
      });
    }
    return {
      url: created.convexServer.url,
      maybeRepository: created.repository,
      maybeStarterCommitSha: created.starterCommitSha,
    };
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
      return {
        status: "needsChoice",
        reason: `Choose the organization's required resources in the app: ${pending.map(({ label }) => label).join(", ")}.`,
      };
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
    const orgToken = yield* e.Effect.promise(() => deriveOrgSessionToken(session.sessionToken, name));
    const reply = yield* this.convexReply("query", connectorGroups, { sessionToken: orgToken }, e.Option.none(), url);
    const check = mayCheckMissingGroups(reply) ? yield* this.convexReply("query", connectorGroups, {}, e.Option.none(), url) : reply;
    if (groupsFunctionMissing(check)) {
      // The unavailable groups query cannot check the caller's permissions. Ask core before offering the owner handoff.
      const { role } = yield* this.call("query", api.organizationMemberships.list, named, OrganizationRole);
      if (role !== "owner")
        return yield* new JiveServerRefused({
          call: getFunctionName(api.organizationMemberships.list),
          reason: "Only an organization owner can choose the infrastructure repository.",
        });
      return {
        status: "needsChoice",
        reason: "The organization's connector is available after server setup finishes.",
      };
    }
    const groups = yield* decodeConvexReply(reply, ConnectorGroups);
    if (!groups.canConnect)
      return yield* new JiveServerRefused({
        call: getFunctionName(connectorGroups),
        reason: "Only an organization owner can choose the infrastructure repository.",
      });
    const connections = eligibleConnections({ groups, resource });
    if (connections.size === 0)
      return {
        status: "needsChoice",
        reason: "No git host connection has repositories enabled for this organization.",
      };

    const requested = `${repository.owner}/${repository.name}`;
    const requestedName = requested.toLowerCase();
    let maybeChoice = e.Option.none<{
      readonly connection: string;
      readonly instance: string;
    }>();
    for (const connection of connections) {
      const listed = yield* this.call(
        "action",
        repositoryChoices,
        { resource: resource.name, connection, sessionToken: orgToken },
        RepositoryChoices,
        e.Option.none(),
        url,
      );
      if (listed.status === "refused")
        return yield* new JiveServerRefused({
          call: getFunctionName(repositoryChoices),
          reason: listed.reason,
        });
      for (const choice of listed.repositories) {
        if (choice.name.toLowerCase() !== requestedName) continue;
        if (e.Option.isSome(maybeChoice))
          return {
            status: "needsChoice",
            reason: `More than one repository choice matches ${requested}.`,
          };
        maybeChoice = e.Option.some({ connection, instance: choice.id });
      }
    }
    if (e.Option.isNone(maybeChoice))
      return {
        status: "needsChoice",
        reason: `No eligible connection lists ${requested}.`,
      };
    const answer = yield* this.call("action", chooseRequiredResource, { ...named, resource: resource.name, ...maybeChoice.value }, ChosenResource);
    if (answer.status === "refused")
      return yield* new JiveServerRefused({
        call: getFunctionName(chooseRequiredResource),
        reason: answer.reason,
      });
    const remaining = pending.filter((other) => other.name !== resource.name).map(({ label }) => label);
    return {
      ...answer,
      remaining: e.Option.liftPredicate(remaining, (names) => names.length > 0),
    };
  }

  /** The job token is already bound to its deployment. Never derive it again or refresh the destination from the directory. */
  private *ciConnectorSession({ session, organization, call }: CiConnectorRequest & { readonly call: string }) {
    if (session.organization !== organization || !isCiDeploymentUrl(session.url) || session.sessionToken.trim() === "") {
      return yield* new JiveServerRefused({ call, reason: "This CI job has no valid session for the requested organization." });
    }
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= (yield* e.Clock.currentTimeMillis)) {
      return yield* new JiveServerRefused({ call, reason: "This CI job's session has expired." });
    }
    return session;
  }

  /** The worker receives a diagnosis, never the directory's raw refusal or any of the arguments it might repeat. */
  private *workerOrganizationUrl(input: { readonly session: Session; readonly organization: string }): EffectGen<string, JiveServerError> {
    const lookup = yield* e.Effect.result(effunct(() => this.resolveOrganizationUrl(input))());
    if (e.Result.isSuccess(lookup)) return lookup.success.url;
    if (lookup.failure._tag === "JiveServerUnreachable") return yield* lookup.failure;
    return yield* new JiveServerRefused({
      call: lookup.failure.call,
      reason: "Jive could not confirm the worker's organization server. Check your organization membership and server settings.",
    });
  }

  /**
   * Resolves `organization`'s Convex deployment URL (`organizations:list`), caching only the URL per session (never
   * caching any tokens).
   */
  private *resolveOrganizationUrl({
    session,
    organization,
  }: {
    readonly session: Session;
    readonly organization: string;
  }): EffectGen<{ readonly url: string; readonly fromCache: boolean }, JiveServerError> {
    if (!e.Option.contains(this.maybeCachedOrganizationSessionToken, session.sessionToken)) {
      this.organizationUrlCache.clear();
      this.organizationIdentityCache.clear();
      this.maybeCachedOrganizationSessionToken = e.Option.some(session.sessionToken);
    }
    const maybeCached = e.Option.fromUndefinedOr(this.organizationUrlCache.get(organization));
    if (e.Option.isSome(maybeCached)) return { url: maybeCached.value, fromCache: true };
    const directory = yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers);
    const maybeUrl = e.Option.flatMap(serverOf(directory, organization), organizationDeploymentUrl);
    if (e.Option.isNone(maybeUrl)) {
      return yield* new JiveServerRefused({
        call: getFunctionName(api.organizations.list),
        reason: `Jive has no valid server address for organization ${organization}.`,
      });
    }
    const url = maybeUrl.value;
    if (e.Option.contains(this.maybeCachedOrganizationSessionToken, session.sessionToken)) {
      this.organizationUrlCache.set(organization, url);
      this.organizationIdentityCache.set(organization, identityOf(directory, organization));
    }
    return { url, fromCache: false };
  }

  /**
   * Calls a function on `organization`'s Convex server authenticated with a locally derived per-organization session
   * token (`jive_org_...`) passed in `args.sessionToken`. The derived token is never cached.
   */
  private *callOrganizationServer<Kind extends "query" | "action" | "mutation", BaseArgs extends Record<string, unknown>, A>(input: {
    readonly session: Session;
    readonly organization: string;
    readonly kind: Kind;
    readonly fn: FunctionReference<Kind, "public", BaseArgs & { readonly sessionToken: string }>;
    readonly args: BaseArgs;
    readonly value: e.Schema.Codec<A, unknown>;
  }): EffectGen<A, JiveServerError> {
    const first = yield* this.resolveOrganizationUrl({
      session: input.session,
      organization: input.organization,
    });
    const orgToken = yield* e.Effect.promise(() => deriveOrgSessionToken(input.session.sessionToken, input.organization));
    const argsWithToken: BaseArgs & { readonly sessionToken: string } = {
      ...input.args,
      sessionToken: orgToken,
    };
    const callAt = (url: string) =>
      e.Effect.result(
        e.Effect.gen(() => this.call(input.kind, input.fn, argsWithToken, input.value, e.Option.none(), url, e.Option.some(input.session.sessionToken))),
      );
    const attempt = yield* callAt(first.url);
    if (e.Result.isSuccess(attempt)) return attempt.success;
    if (attempt.failure._tag === "JiveServerRefused") {
      this.organizationUrlCache.delete(input.organization);
      this.organizationIdentityCache.delete(input.organization);
      // A mutation may already have taken effect even if its reply was invalid.
      if (first.fromCache && input.kind !== "mutation") {
        const fresh = yield* this.resolveOrganizationUrl({
          session: input.session,
          organization: input.organization,
        });
        if (fresh.url !== first.url) {
          const retry = yield* callAt(fresh.url);
          if (e.Result.isSuccess(retry)) return retry.success;
          if (retry.failure._tag === "JiveServerRefused") {
            this.organizationUrlCache.delete(input.organization);
            this.organizationIdentityCache.delete(input.organization);
          }
          return yield* e.Effect.fail(retry.failure);
        }
      }
    }
    return yield* e.Effect.fail(attempt.failure);
  }

  /** `kind` is the function's own (`F["_type"]`), passed because `api` only carries it in types. */
  private *call<F extends FunctionReference<"query" | "action" | "mutation">, A>(
    kind: F["_type"],
    fn: F,
    args: FunctionArgs<F>,
    value: e.Schema.Codec<A, unknown>,
    maybeBearer: e.Option.Option<string> = e.Option.none(),
    url = convexUrl,
    maybePersonalToken: e.Option.Option<string> = e.Option.none(),
  ): EffectGen<A, JiveServerError> {
    const reply = yield* this.convexReply(kind, fn, args, maybeBearer, url, maybePersonalToken);
    return yield* decodeConvexReply(reply, value);
  }

  private *convexReply<F extends FunctionReference<"query" | "action" | "mutation">>(
    kind: F["_type"],
    fn: F,
    args: FunctionArgs<F>,
    maybeBearer: e.Option.Option<string>,
    url: string,
    maybePersonalToken: e.Option.Option<string> = e.Option.none(),
  ) {
    const client = this.getDependency(HttpClient.HttpClient);
    const path = getFunctionName(fn);
    const failure = (reason: string) => new JiveServerRefused({ call: path, reason });
    // User-supplied JSON can contain keys the Convex encoder rejects. Never include its input in a diagnostic.
    const encoded = yield* e.Effect.try({
      try: () => encodeArguments(args),
      catch: () => failure("Cannot encode the request. Check for unsupported field names in the input."),
    });
    const request = e.pipe(
      HttpClientRequest.post(`${url}/api/${kind}`),
      HttpClientRequest.bodyJsonUnsafe({
        path,
        args: encoded,
        format: "convex_encoded_json",
      }),
    );
    const answer = yield* e.pipe(
      client.execute(e.Option.isSome(maybeBearer) ? HttpClientRequest.bearerToken(request, maybeBearer.value) : request),
      e.Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "error",
      }),
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ status: e.Schema.Number, body: e.Schema.Unknown }))),
      // Neither error quotes the body or the request, which can hold a token, claim secret or signature.
      e.Effect.catchTag("HttpClientError", (error) =>
        e.Effect.fail(
          new JiveServerUnreachable({
            call: path,
            url,
            transportFailure: error.reason._tag,
          }),
        ),
      ),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(failure(`${url} answered in an unexpected shape`))),
    );
    // A validation error, a connector's refusal, or even a malformed success may echo a submitted credential.
    // Reject it before any field is printed, used as a destination or passed to another server.
    const credentials = e.Array.getSomes([
      field(args, "sessionToken"),
      e.Option.flatMap(field(args, "convexServer"), (server) => field(server, "adminKey")),
      field(args, "blob"),
      maybeBearer,
      maybePersonalToken,
    ])
      .filter(e.Predicate.isString)
      .filter((credential) => credential !== "");
    if (credentials.length > 0 && repeatsCredential(answer.body, credentials)) return yield* failure("The server returned a credential in its reply.");
    return { ...answer, path, url };
  }
}

/** The one value there is; none when there is no value, or more than one to choose from. */
const onlyOne = <A>(values: ReadonlyArray<A>): e.Option.Option<A> => (values.length === 1 ? e.Array.head(values) : e.Option.none());

const namesOf = (directory: typeof OrganizationServers.Type) => [...new Set(directory.map((entry) => entry.name))].sort();

/** The server the directory names for an organization it lists once. */
const serverOf = (directory: typeof OrganizationServers.Type, organization: string) =>
  e.Option.flatMap(onlyOne(directory.filter(({ name }) => name === organization)), ({ convexServer }) => convexServer);

/** The validated UUID and `<uuid>.org.jive.sh` domain the directory names for an organization it lists once. */
const identityOf = (directory: typeof OrganizationServers.Type, organization: string): e.Option.Option<OrganizationIdentity> =>
  e.Option.flatMap(onlyOne(directory.filter(({ name }) => name === organization)), (entry) =>
    organizationIdentityOf({ maybeUuid: entry.uuid, maybeDomain: entry.domain }),
  );

/** A call's arguments in `convex_encoded_json`, and a value read from it. */
const encodeArguments = e.flow(convexToJson, e.Schema.decodeUnknownSync(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));
const decodeValue: (encoded: unknown) => unknown = e.flow(e.Schema.decodeUnknownSync(e.Schema.MutableJson), jsonToConvex);

const field = (value: unknown, name: string): e.Option.Option<unknown> => (e.Predicate.hasProperty(value, name) ? e.Option.some(value[name]) : e.Option.none());

function repeatsCredential(value: unknown, credentials: readonly string[]): boolean {
  if (typeof value === "string") return credentials.some((credential) => value.includes(credential));
  return (
    e.Predicate.isObjectOrArray(value) &&
    Object.entries(value).some(([key, entry]) => repeatsCredential(key, credentials) || repeatsCredential(entry, credentials))
  );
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
      return ProvisionAnswer.Ready({
        instanceId: answer.instanceId,
        outputs: e.Option.getOrElse(answer.outputs, () => ({})),
      });
    case "inProgress":
      return ProvisionAnswer.InProgress({
        retryAfterSeconds: answer.retryAfterSeconds,
      });
    case "personNeeded":
      return ProvisionAnswer.PersonNeeded({
        reason: answer.reason,
        url: answer.url,
      });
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
