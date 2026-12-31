import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { jiveServerFailure, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import type { OrganizationIdentity } from "@/modules/jive-server/organization-domain";
import type { ConnectResult, DiscoveredCatalog, OnResult, ResolvedConnection } from "@/modules/jive-server/organization-connectors";
import { OrgConnectorFailed, type DiscoveredForConnect, type DiscoveredForOn, type IOrgConnectors } from "./interface";

const ACTIONS_ID_TOKEN_REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const ACTIONS_ID_TOKEN_REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

type CallerMode = { readonly _tag: "User"; readonly session: Session } | { readonly _tag: "Ci" };

const failed = (reason: string) => new OrgConnectorFailed({ reason, maybeFix: e.Option.none() });

export class OrgConnectorsImpl
  extends implementing(modules.orgConnectors).uses(modules.session, modules.jiveServer, modules.pipelineIdentity, OSPlatform)
  implements IOrgConnectors
{
  *listWorkflows(organization: string): ReturnType<IOrgConnectors["listWorkflows"]> {
    const mode = yield* this.requireCallerMode();
    if (mode._tag === "Ci") return yield* failed("Listing workflows requires a signed-in organization member. Run `jive user login` outside CI.");
    return yield* this.callAsUser(mode.session, (session) => this.dependencies.jiveServer.listOrganizationWorkflows({ session, organization }));
  }

  *discover(organization: string): EffectGen<DiscoveredCatalog, NotLoggedInError | OrgConnectorFailed> {
    const { catalog } = yield* this.discoverForOn(organization);
    return catalog;
  }

  *discoverForOn(organization: string): EffectGen<DiscoveredForOn, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode();
    const { jiveServer } = this.dependencies;
    const reply =
      mode._tag === "Ci"
        ? yield* this.callAsJob((idToken) => jiveServer.discoverOrganizationConnectorsAsCi({ organization, idToken }))
        : yield* this.callAsUser(mode.session, (session) => jiveServer.discoverOrganizationConnectors({ session, organization }));
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { catalog: reply, callerKind: mode._tag === "Ci" ? "ci" : "user" };
  }

  *discoverForConnect(organization: string): EffectGen<DiscoveredForConnect, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession("Connecting connectors");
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
    const session = yield* this.requireOwnerSession("Connecting connectors");
    return yield* this.callAsUser(session, (liveSession) => this.dependencies.jiveServer.connectOrganizationConnector({ ...input, session: liveSession }));
  }

  *pollConnect(input: Parameters<IOrgConnectors["pollConnect"]>[0]): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession("Connecting connectors");
    return yield* this.callAsUser(session, (liveSession) => this.dependencies.jiveServer.pollOrganizationConnect({ ...input, session: liveSession }));
  }

  *disconnect(
    input: Parameters<IOrgConnectors["disconnect"]>[0],
  ): EffectGen<{ readonly connectionId: string; readonly maybeRef: e.Option.Option<string> }, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession("Disconnecting connectors");
    const reply = yield* this.callAsUser(session, (liveSession) =>
      this.dependencies.jiveServer.disconnectOrganizationConnector({ ...input, session: liveSession }),
    );
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { connectionId: reply.connectionId, maybeRef: reply.ref };
  }

  *invoke(
    input: Parameters<IOrgConnectors["invoke"]>[0],
  ): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode();
    const reply =
      mode._tag === "Ci"
        ? yield* this.invokeAsJob(input)
        : yield* this.callAsUser(mode.session, (liveSession) => this.dependencies.jiveServer.invokeOrganizationConnector({ ...input, session: liveSession }));
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { connection: reply.connection, result: reply.result };
  }

  private *invokeAsJob({ maybeWorkflow, ...request }: Parameters<IOrgConnectors["invoke"]>[0]): EffectGen<OnResult, OrgConnectorFailed> {
    if (e.Option.isSome(maybeWorkflow)) {
      return yield* failed("CI jobs may not pass --workflow; organization repository bindings apply automatically");
    }
    return yield* this.callAsJob((idToken) => this.dependencies.jiveServer.invokeOrganizationConnectorAsCi({ ...request, idToken }));
  }

  /** Who is asking: a CI/CD job, signed in or able to prove who it is, or the person signed in; none when nobody is. */
  private *callerMode(): EffectGen<e.Option.Option<CallerMode>> {
    const { session, OSPlatform: os } = this.dependencies;
    if (e.Option.isSome(yield* session.currentPipeline())) {
      return e.Option.some({ _tag: "Ci" });
    }
    const maybeUser = yield* session.current();
    if (e.Option.isSome(maybeUser)) {
      return e.Option.some({ _tag: "User", session: maybeUser.value });
    }
    const maybeUrl = yield* os.readEnv(ACTIONS_ID_TOKEN_REQUEST_URL);
    const maybeToken = yield* os.readEnv(ACTIONS_ID_TOKEN_REQUEST_TOKEN);
    if (e.Option.isSome(maybeUrl) && e.Option.isSome(maybeToken)) {
      return e.Option.some({ _tag: "Ci" });
    }
    return e.Option.none();
  }

  private *requireCallerMode(): EffectGen<CallerMode, NotLoggedInError> {
    const maybeMode = yield* this.callerMode();
    if (e.Option.isNone(maybeMode)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    return maybeMode.value;
  }

  private *requireOwnerSession(action: string): EffectGen<Session, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode();
    if (mode._tag === "Ci") {
      return yield* new OrgConnectorFailed({
        reason: `${action} requires a signed-in organization owner, not a CI job.`,
        maybeFix: e.Option.some("Run this command interactively after `jive user login` as an organization owner."),
      });
    }
    return mode.session;
  }

  /** A call as this CI/CD job, which proves who it is with an ID token for each server it asks. */
  private *callAsJob<A>(call: (idToken: (audience: string) => EffectGen<string, string>) => EffectGen<A, JiveServerError>): EffectGen<A, OrgConnectorFailed> {
    const { pipelineIdentity } = this.dependencies;
    return yield* e.pipe(
      e.Effect.gen(() => call((audience) => pipelineIdentity.idToken(audience))),
      e.Effect.mapError((error) => failed(jiveServerFailure(error))),
    );
  }

  private *callAsUser<A>(session: Session, call: (session: Session) => EffectGen<A, JiveServerError>): EffectGen<A, NotLoggedInError | OrgConnectorFailed> {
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
