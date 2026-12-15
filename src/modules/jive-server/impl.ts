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
  SigningPasskeySignatureValue,
  SigningPasskeyValue,
} from "./contract";
import { bytesToBase64, readBase64 } from "@/modules/security-key/bytes";
import { ManagedOrganizationSsh } from "./organization-ssh";
import type { SshCall } from "./organization-ssh-membership";
import { DeclaredGitInventory } from "./declared-git-inventory";
import { ManagedOperators, operatorOrganization } from "./operator";
import { installedConnectorMounts } from "@/modules/organizations/connector-list";
import type { RepositoryRead as ConnectorRead } from "@/modules/git/registered-repositories";
import { RepositoryOwners } from "@/modules/organizations/repository-read";
import { ManagedRepositoryInventory, RepositoryDirectory } from "./repository-inventory";
import { registeredRepositoryOwners, type RepositoryFunction } from "./repository-contract";
import { MemberOrganizations, type OrganizationRepositoryRequest, type RepositorySelection } from "@/modules/organizations/repository";
import { MemberWorkflowViews, workflowRefusal, type MemberQuery } from "./workflow-view";
import {
  ChosenResource, ConnectorGroups, OrganizationAccess, OrganizationRole, OrganizationServers, RepositoryChoices, RequiredResources,
  connectorGroups, eligibleConnections, groupsFunctionMissing, mayCheckMissingGroups, repositoryChoices,
} from "./organization-repository";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import type { MemberRead } from "./interface";
import { JIVE_API_AUDIENCE, JiveServerRefused, JiveServerUnreachable, ProvisionAnswer, SignInClaim, SystemConnection, type IJiveServer, type JiveServerError, type OpenedSignInRequest, type NamedPipeline, type NewOrganization, type Session, type SessionAccount, type SignInCaller } from "./interface";

/**
 * Calls the server through Convex's HTTP API (`POST <deployment>/api/<query|action>`) in `convex_encoded_json`, the
 * format Convex's own clients use, encoded and decoded by `convex/values` (bytes travel as `{ "$bytes": … }`). Every
 * call names its function by `@jive-sh/server-client`'s `api`, so its path and arguments are the server's own types;
 * what comes back is decoded by `./contract`. The deployment URL comes from `@jive-sh/server-client` too.
 */

const ACCOUNT_CHECK_TIMEOUT = e.Duration.seconds(5);
const renewSession = makeFunctionReference<"mutation", { sessionToken: string }, typeof AccountValue.Type>("sessions:renew");
const authenticatedOrganization = makeFunctionReference<"query", Record<string, never>>("organizationBuildPlan:authenticatedOrganization");
const authenticatedUrl = makeFunctionReference<"query", { name: string }>("organizationBuildPlan:authenticatedUrl");
const OrganizationDirectoryValue = e.Schema.NullOr(e.Schema.Struct({ name: e.Schema.NonEmptyString, url: e.Schema.NonEmptyString }));
const NPM_PROVISION_PATH = "/ci/package-registry/provision";

interface OrganizationLookup {
  readonly session: Session;
  readonly name: string;
  readonly directory?: typeof RepositoryDirectory.Type;
}

const ConvexAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.Unknown }),
  e.Schema.Struct({ status: e.Schema.Literal("error"), errorMessage: e.Schema.String, errorData: e.Schema.optionalKey(e.Schema.Unknown) }),
  e.Schema.Struct({ code: e.Schema.String, message: e.Schema.String }),
]);

export class JiveServerImpl extends implementing(modules.jiveServer).uses(HttpClient.HttpClient) implements IJiveServer {
  private readonly memberCall: SshCall = ({ kind, fn, args, schema, destination }) =>
    this.call(kind, fn, args, schema, e.Option.fromUndefinedOr(destination?.bearer), destination?.url);
  readonly organizationSsh = new ManagedOrganizationSsh(this.memberCall);
  private readonly declaredGit = new DeclaredGitInventory(this.memberCall);
  private readonly operators = new ManagedOperators();

  *operate(input: Parameters<IJiveServer["operate"]>[0]): ReturnType<IJiveServer["operate"]> {
    const { session, operation, isCurrent } = input;
    const access = yield* e.pipe(
      e.Effect.gen(() => this.organizationAccess({
        session, name: operatorOrganization(operation),
        *check(call) {
          if (!(yield* isCurrent())) return yield* new JiveServerRefused({ call, reason: "The Jive session changed." });
        },
      })),
      e.Effect.timeout("15 seconds"),
      e.Effect.mapError((error) => error._tag === "JiveServerRefused" ? "refused" as const : "unavailable" as const),
    );
    return yield* this.operators.execute({
      ...input, access, call: (request) => this.memberCall({ ...request, schema: e.Schema.Unknown }),
    });
  }

  readDeclaredGit(input: Parameters<IJiveServer["readDeclaredGit"]>[0]): ReturnType<IJiveServer["readDeclaredGit"]> {
    return this.declaredGit.read(input);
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
      callers: input.callers,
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
      caller: { programs: [...caller.programs] },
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

  *ensureSigningPasskey(input: {
    readonly session: Session;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
  }): EffectGen<{ readonly credentialId: string; readonly publicKeySpki: string }, JiveServerError> {
    return yield* this.call("action", api.signingPasskey.ensure, {
      sessionToken: input.session.sessionToken,
      repositoryOwner: input.repositoryOwner,
      repositoryName: input.repositoryName,
    }, SigningPasskeyValue);
  }

  *signWithSigningPasskey(input: {
    readonly session: Session;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly challenge: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError> {
    const { signature } = yield* this.call("action", api.signingPasskey.sign, {
      sessionToken: input.session.sessionToken,
      repositoryOwner: input.repositoryOwner,
      repositoryName: input.repositoryName,
      challenge: bytesToBase64(input.challenge),
    }, SigningPasskeySignatureValue);
    const decoded = readBase64(signature);
    if (decoded._tag === "Rejected") {
      return yield* new JiveServerRefused({ call: "signingPasskey:sign", reason: "the signature was not base64" });
    }
    return decoded.bytes;
  }

  *signWithSshKey(session: Session, data: Uint8Array): EffectGen<Uint8Array, JiveServerError> {
    const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const { signature } = yield* this.call("action", api.ssh.sign, { sessionToken: session.sessionToken, data: bytes }, SignatureValue);
    return new Uint8Array(signature);
  }

  *memberOrganizations(session: Session): ReturnType<IJiveServer["memberOrganizations"]> {
    return yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, MemberOrganizations);
  }

  private readonly repositoryInventory = new ManagedRepositoryInventory();

  *readRegisteredRepositories({ session, read, isCurrent }: Parameters<IJiveServer["readRegisteredRepositories"]>[0]): ReturnType<IJiveServer["readRegisteredRepositories"]> {
    const { sessionToken } = session;
    const server = this;
    return yield* this.repositoryInventory.read({
      session, read, isCurrent,
      readDirectory: () => this.call("query", api.organizations.list, { sessionToken }, RepositoryDirectory),
      *open({ name, directory }) {
        const query = yield* server.memberRead({ session, name, directory, isCurrent });
        return function* <F extends RepositoryFunction, A>(
          { kind, fn, args, schema }: ConnectorRead<F, A>,
        ): EffectGen<A, JiveServerError> {
          const reply = yield* query({ kind, fn, args });
          return yield* decodeConvexReply(reply, schema);
        };
      },
      *registeredRepositoryOwners(repositories) {
        return yield* server.call("query", registeredRepositoryOwners, { sessionToken, repositories }, RepositoryOwners);
      },
    });
  }

  *listConnectors({ session, name, isCurrent }: Parameters<IJiveServer["listConnectors"]>[0]): ReturnType<IJiveServer["listConnectors"]> {
    const query = yield* this.memberRead({ session, name, isCurrent });
    // Only a successful member query can establish that no connectors are installed.
    const reply = yield* query({ kind: "query", fn: connectorGroups, args: {} });
    const refused = (reason: string) => new JiveServerRefused({ call: reply.path, reason });
    if (groupsFunctionMissing(reply)) return yield* refused("This deployment does not export connectors:groups.");
    if (reply.status === 401 || reply.status === 403) return yield* refused("The organization refused access to its connectors.");
    const groups = yield* e.pipe(
      e.Effect.gen(() => decodeConvexReply(reply, ConnectorGroups)),
      e.Effect.mapError(() => refused("The organization refused the connector list or returned an invalid response.")),
    );
    const mounts = installedConnectorMounts(groups);
    if (e.Option.isNone(mounts)) return yield* refused("The organization returned an invalid connector list.");
    return mounts.value;
  }

  *listWorkflows({ session, name, isCurrent }: Parameters<IJiveServer["listWorkflows"]>[0]): ReturnType<IJiveServer["listWorkflows"]> {
    const views = yield* this.workflowViews({ session, name, isCurrent });
    return yield* views.list();
  }

  *readWorkflow({ session, read, isCurrent }: Parameters<IJiveServer["readWorkflow"]>[0]): ReturnType<IJiveServer["readWorkflow"]> {
    const views = yield* this.workflowViews({ session, name: read.name, isCurrent });
    return yield* views.read(read);
  }

  private *memberRead(input: MemberRead & OrganizationLookup) {
    const check = function* (call: string): EffectGen<void, JiveServerRefused> {
      // A missing guard must never turn a machine login into an unbound server session.
      const current = input.isCurrent === undefined ? !("generation" in input.session) : yield* input.isCurrent();
      if (!current) return yield* new JiveServerRefused({ call, reason: "Could not confirm the current Jive session." });
    };
    const refused = (call: string) => new JiveServerRefused({
      call, reason: "Jive could not confirm member access to a managed organization deployment.",
    });
    const accessError = (error: JiveServerError) => error._tag === "JiveServerUnreachable" ? error : refused(error.call);
    const lookup = { ...input, session: { ...input.session }, check };
    const { url, bearer, expiresAt } = yield* e.pipe(
      e.Effect.gen(() => this.organizationAccess(lookup)),
      e.Effect.mapError(accessError),
    );
    const server = this;
    const checkAccess = function* (call: string): EffectGen<void, JiveServerRefused> {
      yield* check(call);
      if (expiresAt <= Date.now()) return yield* new JiveServerRefused({ call, reason: "The organization access token has expired." });
    };
    // Inventory checks its own registrations. For other reads the directory can change between
    // checks, and a replacement with the same name and URL is indistinguishable.
    const confirm = function* (call: string): EffectGen<void, JiveServerError> {
      if (lookup.directory === undefined) {
        const list = getFunctionName(api.organizations.list);
        yield* checkAccess(list);
        const latest = yield* e.pipe(
          e.Effect.gen(() => server.managedOrganizationUrl(lookup)),
          e.Effect.mapError(accessError),
        );
        if (latest !== url) return yield* refused(list);
      }
      yield* checkAccess(call);
    };
    return function* <F extends FunctionReference<"query"> | RepositoryFunction>(
      { kind, fn, args }: { readonly kind: F["_type"]; readonly fn: F; readonly args: FunctionArgs<F> },
    ) {
      // Every connector call, workflow page and split-page retry comes through this function.
      yield* confirm(getFunctionName(fn));
      const reply = yield* server.convexReply(kind, fn, args, bearer, url);
      // Screen member data, including user-defined keys, before returning any fields to the CLI.
      const body = JSON.stringify(reply.body);
      if (body.includes(lookup.session.sessionToken) || e.Option.exists(bearer, (token) => body.includes(token))) {
        return yield* new JiveServerRefused({ call: reply.path, reason: "The server returned a credential in its reply." });
      }
      if (lookup.directory === undefined) yield* confirm(reply.path);
      return reply;
    };
  }

  private *workflowViews(input: MemberRead & { readonly name: string }): EffectGen<MemberWorkflowViews, JiveServerError> {
    const query = yield* this.memberRead(input);
    return new MemberWorkflowViews(function* <F extends FunctionReference<"query">, A>(
      { fn, args, schema }: MemberQuery<F, A>,
    ): EffectGen<A, JiveServerError> {
      const reply = yield* query({ kind: "query", fn, args });
      return yield* e.pipe(
        e.Effect.gen(() => decodeConvexReply(reply, schema)),
        e.Effect.mapError(() => workflowRefusal(reply)),
      );
    });
  }

  private *managedOrganizationUrl({ session, name, directory: snapshot }: OrganizationLookup): EffectGen<string, JiveServerError> {
    const directory = snapshot === undefined
      ? yield* this.call("query", api.organizations.list, { sessionToken: session.sessionToken }, OrganizationServers)
      : snapshot;
    const matches = directory.filter((entry) => entry.name === name);
    if (matches.length !== 1) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.list), reason: "Choose an organization listed in your current Jive memberships." });
    }
    const server = matches[0]?.convexServer;
    if (server?.hosting !== "managed" || !/^https:\/\/[a-z0-9-]+\.convex\.cloud$/.test(server.url)) {
      return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.list), reason: "Jive did not return a managed organization server address." });
    }
    return server.url;
  }

  private *organizationAccess(input: OrganizationLookup & {
    readonly check?: (call: string) => EffectGen<void, JiveServerRefused>;
  }) {
    const { session, name, check } = input;
    // The inventory already fetched this session's directory. No socket request can supply a deployment.
    if (input.directory === undefined && check) yield* check(getFunctionName(api.organizations.list));
    const url = yield* this.managedOrganizationUrl(input);
    if (check) yield* check(getFunctionName(api.organizations.accessToken));
    const { token, expiresAt } = yield* this.call("action", api.organizations.accessToken, { sessionToken: session.sessionToken, organization: name }, OrganizationAccess);
    if (expiresAt <= Date.now()) return yield* new JiveServerRefused({ call: getFunctionName(api.organizations.accessToken), reason: "The organization access token has expired." });
    const bearer = e.Option.some(token);
    return { url, bearer, expiresAt };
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

    const { url, bearer } = yield* this.organizationAccess({ session, name });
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
    const credentials = [args.sessionToken, args.convexServer?.adminKey, e.Option.getOrUndefined(bearer)]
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
  if (answer.status === "error") return yield* failure(typeof answer.errorData === "string" ? answer.errorData : answer.errorMessage);
  if (status !== 200) return yield* failure(`Convex returned HTTP ${status}.`);
  const decoded = yield* e.Effect.try({
    try: () => jsonToConvex(answer.value as Parameters<typeof jsonToConvex>[0]),
    catch: () => failure(`${path} answered in an unexpected encoding`),
  });
  return yield* e.pipe(e.Schema.decodeUnknownEffect(value)(decoded), e.Effect.mapError(() => failure(`${path} answered in an unexpected shape`)));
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
