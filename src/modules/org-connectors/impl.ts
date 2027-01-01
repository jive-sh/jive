import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { jiveServerFailure, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import type { OrganizationIdentity } from "@/modules/jive-server/organization-domain";
import type { ConnectResult, DiscoveredCatalog, OnResult, ResolvedConnection } from "@/modules/jive-server/organization-connectors";
import { ChallengeId } from "@/modules/jive-server/organization-two-factor";
import { isCiContext } from "@/modules/session/ci-context";
import type { CiJobSession } from "@/modules/session/ci-job";
import { OrgConnectorFailed, type DiscoveredForConnect, type DiscoveredForOn, type IOrgConnectors } from "./interface";

type CallerMode = e.Data.TaggedEnum<{
  User: { readonly session: Session };
  Ci: { readonly maybeSession: e.Option.Option<CiJobSession> };
}>;

const failed = (reason: string) => new OrgConnectorFailed({ reason, maybeFix: e.Option.none() });

const isChallengeId = e.Schema.is(ChallengeId);

export class OrgConnectorsImpl extends implementing(modules.orgConnectors).uses(modules.session, modules.jiveServer, OSPlatform) implements IOrgConnectors {
  private *readWorkflow<A>(
    organization: string,
    action: string,
    read: (session: Session) => EffectGen<A, JiveServerError>,
  ): EffectGen<A, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(organization);
    if (mode._tag === "Ci") return yield* failed(`${action} requires a signed-in organization member. Run \`jive user login\` outside CI.`);
    return yield* this.callAsUser(mode.session, read);
  }

  *listWorkflows(organization: string): ReturnType<IOrgConnectors["listWorkflows"]> {
    return yield* this.readWorkflow(organization, "Listing workflows", (session) =>
      this.dependencies.jiveServer.listOrganizationWorkflows({ session, organization }),
    );
  }

  *workflowCounts(input: Parameters<IOrgConnectors["workflowCounts"]>[0]): ReturnType<IOrgConnectors["workflowCounts"]> {
    return yield* this.readWorkflow(input.organization, "Reading workflow counts", (session) =>
      this.dependencies.jiveServer.organizationWorkflowCounts({ ...input, session }),
    );
  }

  *workflowTask(input: Parameters<IOrgConnectors["workflowTask"]>[0]): ReturnType<IOrgConnectors["workflowTask"]> {
    const maybeTask = yield* this.readWorkflow(input.organization, "Reading a workflow task", (session) =>
      this.dependencies.jiveServer.organizationWorkflowTask({ ...input, session }),
    );
    if (e.Option.isNone(maybeTask)) return yield* failed("No such task in this workflow. Check the workflow name and task ID.");
    return maybeTask.value;
  }

  *readWorkflowTaskPages(input: Parameters<IOrgConnectors["readWorkflowTaskPages"]>[0]): ReturnType<IOrgConnectors["readWorkflowTaskPages"]> {
    return yield* this.readWorkflow(input.organization, "Reading workflow tasks", (session) =>
      this.dependencies.jiveServer.readWorkflowTaskPages({ ...input, session }),
    );
  }

  *discover(organization: string): EffectGen<DiscoveredCatalog, NotLoggedInError | OrgConnectorFailed> {
    const { catalog } = yield* this.discoverForOn(organization);
    return catalog;
  }

  *discoverForOn(organization: string): EffectGen<DiscoveredForOn, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(organization);
    const { jiveServer } = this.dependencies;
    const reply =
      mode._tag === "Ci"
        ? yield* this.callAsJob(mode.maybeSession, (session) => jiveServer.discoverOrganizationConnectorsAsCi({ organization, session }))
        : yield* this.callAsUser(mode.session, (session) => jiveServer.discoverOrganizationConnectors({ session, organization }));
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { catalog: reply, callerKind: mode._tag === "Ci" ? "ci" : "user" };
  }

  *createTask(input: Parameters<IOrgConnectors["createTask"]>[0]): ReturnType<IOrgConnectors["createTask"]> {
    const session = yield* this.requireOwnerSession(input.organization, "Creating a workflow task");
    return yield* this.callAsUser(session, (session) => this.dependencies.jiveServer.createTask({ ...input, session }));
  }

  *moveTaskTo(input: Parameters<IOrgConnectors["moveTaskTo"]>[0]): ReturnType<IOrgConnectors["moveTaskTo"]> {
    const session = yield* this.requireOwnerSession(input.organization, "Moving a workflow task");
    return yield* this.callAsUser(session, (session) => this.dependencies.jiveServer.moveTaskTo({ ...input, session }));
  }

  *discoverForConnect(organization: string): EffectGen<DiscoveredForConnect, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(organization, "Connecting connectors");
    const reply = yield* this.callAsUser(session, (liveSession) =>
      this.dependencies.jiveServer.discoverOrganizationConnectors({ session: liveSession, organization }),
    );
    if (reply.status === "refused") return yield* failed(reply.reason);
    const maybeIdentity = yield* e.Effect.orElseSucceed(
      e.Effect.gen(() => this.dependencies.jiveServer.organizationIdentity({ session, organization })),
      () => e.Option.none<OrganizationIdentity>(),
    );
    return { catalog: reply, maybeIdentity };
  }

  *connect(input: Parameters<IOrgConnectors["connect"]>[0]): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(input.organization, "Connecting connectors");
    return yield* this.callAsUser(session, (liveSession) => this.dependencies.jiveServer.connectOrganizationConnector({ ...input, session: liveSession }));
  }

  *pollConnect(input: Parameters<IOrgConnectors["pollConnect"]>[0]): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(input.organization, "Connecting connectors");
    return yield* this.callAsUser(session, (liveSession) => this.dependencies.jiveServer.pollOrganizationConnect({ ...input, session: liveSession }));
  }

  *disconnect(
    input: Parameters<IOrgConnectors["disconnect"]>[0],
  ): EffectGen<{ readonly connectionId: string; readonly maybeRef: e.Option.Option<string> }, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(input.organization, "Disconnecting connectors");
    const reply = yield* this.callAsUser(session, (liveSession) =>
      this.dependencies.jiveServer.disconnectOrganizationConnector({ ...input, session: liveSession }),
    );
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { connectionId: reply.connectionId, maybeRef: reply.ref };
  }

  *invoke(
    input: Parameters<IOrgConnectors["invoke"]>[0],
  ): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(input.organization);
    const reply =
      mode._tag === "Ci"
        ? yield* this.invokeAsJob(mode.maybeSession, input)
        : yield* this.callAsUser(mode.session, (liveSession) => this.dependencies.jiveServer.invokeOrganizationConnector({ ...input, session: liveSession }));
    if (reply.status === "refused") return yield* failed(reply.reason);
    if (reply.status === "two_factor_required") {
      if (mode._tag === "Ci") return yield* failed("This action requires approval. The CI job cannot approve it.");
      if (!isChallengeId(reply.challengeId)) return yield* failed("The organization returned an invalid approval request ID.");
      return yield* failed(`This action requires approval. Request ID: ${reply.challengeId}.`);
    }
    return { connection: reply.connection, result: reply.result };
  }

  private *invokeAsJob(
    maybeSession: e.Option.Option<CiJobSession>,
    { maybeWorkflow, ...request }: Parameters<IOrgConnectors["invoke"]>[0],
  ): EffectGen<OnResult, OrgConnectorFailed> {
    if (e.Option.isSome(maybeWorkflow)) {
      return yield* failed("CI jobs may not pass --workflow; organization repository bindings apply automatically");
    }
    return yield* this.callAsJob(maybeSession, (session) => this.dependencies.jiveServer.invokeOrganizationConnectorAsCi({ ...request, session }));
  }

  /** A runner may have a saved personal session. CI markers only rule out using it, never authorize a request. */
  private *requireCallerMode(organization: string): EffectGen<CallerMode, NotLoggedInError> {
    const { session, OSPlatform: os } = this.dependencies;
    const maybeSession = yield* session.currentCiJob(organization);
    if (e.Option.isSome(maybeSession) || (yield* isCiContext(os, session))) {
      return { _tag: "Ci", maybeSession };
    }
    const maybeUser = yield* session.currentUser();
    if (e.Option.isNone(maybeUser)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    return { _tag: "User", session: maybeUser.value };
  }

  private *requireOwnerSession(organization: string, action: string): EffectGen<Session, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(organization);
    if (mode._tag === "Ci") {
      return yield* new OrgConnectorFailed({
        reason: `${action} requires a signed-in organization owner, not a CI job.`,
        maybeFix: e.Option.some("Run this command interactively after `jive user login` as an organization owner."),
      });
    }
    return mode.session;
  }

  private *callAsJob<A>(
    maybeSession: e.Option.Option<CiJobSession>,
    call: (session: CiJobSession) => EffectGen<A, JiveServerError>,
  ): EffectGen<A, OrgConnectorFailed> {
    if (e.Option.isNone(maybeSession)) {
      return yield* new OrgConnectorFailed({
        reason: "This job has no active CI session for the requested organization.",
        maybeFix: e.Option.some("Run `jive login --ci` in this job before using connectors."),
      });
    }
    return yield* e.pipe(
      e.Effect.gen(() => call(maybeSession.value)),
      e.Effect.mapError((error) => failed(jiveServerFailure(error))),
    );
  }

  private *callAsUser<A, R>(
    session: Session,
    call: (session: Session) => EffectGen<A, JiveServerError, R>,
  ): EffectGen<A, NotLoggedInError | OrgConnectorFailed, R> {
    const attempt = yield* e.Effect.result(e.Effect.gen(() => call(session)));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    const failure = attempt.failure;
    if (failure._tag === "JiveServerRefused") {
      const checked = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.session.checkWithServer(session, { renew: false })));
      if (e.Result.isSuccess(checked) && e.Option.isNone(checked.success)) {
        return yield* new NotLoggedInError({ maybeReason: e.Option.some("your Jive session has expired or was ended") });
      }
    }
    return yield* failed(jiveServerFailure(failure));
  }
}
