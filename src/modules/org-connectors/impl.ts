import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { jiveServerFailure, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import type {
  ConnectResult,
  DiscoveredCatalog,
  RequestedResource,
  ResolvedConnection,
} from "@/modules/jive-server/organization-connectors";
import { OrgConnectorFailed, type IOrgConnectors } from "./interface";

const ACTIONS_ID_TOKEN_REQUEST_URL = "ACTIONS_ID_TOKEN_REQUEST_URL";
const ACTIONS_ID_TOKEN_REQUEST_TOKEN = "ACTIONS_ID_TOKEN_REQUEST_TOKEN";

type CallerMode =
  | { readonly _tag: "User"; readonly session: Session }
  | { readonly _tag: "Ci" };

export class OrgConnectorsImpl extends implementing(modules.orgConnectors).uses(
  modules.session,
  modules.jiveServer,
  modules.pipelineIdentity,
  OSPlatform,
) implements IOrgConnectors {
  *listOrganizations(): EffectGen<ReadonlyArray<string>, OrgConnectorFailed> {
    const mode = yield* this.maybeCallerMode();
    if (e.Option.isNone(mode) || mode.value._tag !== "User") return [];
    const listOrganizations = this.dependencies.jiveServer.listOrganizations;
    if (listOrganizations === undefined) return [];
    const session = mode.value.session;
    return yield* e.pipe(
      e.Effect.gen(() => listOrganizations.call(this.dependencies.jiveServer, session)),
      e.Effect.mapError((error) => new OrgConnectorFailed({ reason: jiveServerFailure(error) })),
    );
  }

  *discover(organization: string): EffectGen<DiscoveredCatalog, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode();
    const { jiveServer, pipelineIdentity } = this.dependencies;
    const reply = mode._tag === "Ci"
      ? yield* this.callCi(() => {
        const fn = jiveServer.discoverOrganizationConnectorsAsCi;
        if (fn === undefined) return e.Effect.fail(new OrgConnectorFailed({ reason: "CI connector discovery is unavailable in this client" }));
        return e.pipe(
          e.Effect.gen(() => fn.call(jiveServer, {
            organization,
            idToken: (audience) => pipelineIdentity.idToken(audience),
          })),
          e.Effect.mapError((error) => new OrgConnectorFailed({ reason: jiveServerFailure(error) })),
        );
      })
      : yield* this.callAsUser(mode.session, (session) => {
        const fn = jiveServer.discoverOrganizationConnectors;
        if (fn === undefined) return e.Effect.fail(new OrgConnectorFailed({ reason: "Connector discovery is unavailable in this client" }));
        return e.Effect.gen(() => fn.call(jiveServer, { session, organization }));
      });
    if (reply.status === "refused") {
      return yield* new OrgConnectorFailed({ reason: reply.reason });
    }
    return reply;
  }

  *connect(input: {
    readonly organization: string;
    readonly connector: string;
    readonly id?: string;
    readonly inputs?: Readonly<Record<string, string>>;
    readonly requested?: ReadonlyArray<RequestedResource>;
    readonly blob?: string;
    readonly reach?: ReadonlyArray<string>;
  }): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession("Connecting connectors");
    const { jiveServer } = this.dependencies;
    const fn = jiveServer.connectOrganizationConnector;
    if (fn === undefined) return yield* new OrgConnectorFailed({ reason: "Connector connect is unavailable in this client" });
    return yield* this.callAsUser(session, (liveSession) =>
      e.Effect.gen(() => fn.call(jiveServer, { ...input, session: liveSession })),
    );
  }

  *pollConnect(input: {
    readonly organization: string;
    readonly connector: string;
    readonly requestId: string;
    readonly id?: string;
  }): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession("Connecting connectors");
    const { jiveServer } = this.dependencies;
    const fn = jiveServer.pollOrganizationConnect;
    if (fn === undefined) return yield* new OrgConnectorFailed({ reason: "Connector connect polling is unavailable in this client" });
    return yield* this.callAsUser(session, (liveSession) =>
      e.Effect.gen(() => fn.call(jiveServer, { ...input, session: liveSession })),
    );
  }

  *disconnect(input: {
    readonly organization: string;
    readonly connection: string;
    readonly forgetUnreadable?: boolean;
  }): EffectGen<{ readonly connectionId: string; readonly ref?: string }, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession("Disconnecting connectors");
    const { jiveServer } = this.dependencies;
    const fn = jiveServer.disconnectOrganizationConnector;
    if (fn === undefined) return yield* new OrgConnectorFailed({ reason: "Connector disconnect is unavailable in this client" });
    const reply = yield* this.callAsUser(session, (liveSession) =>
      e.Effect.gen(() => fn.call(jiveServer, { ...input, session: liveSession })),
    );
    if (reply.status === "refused") {
      return yield* new OrgConnectorFailed({ reason: reply.reason });
    }
    return {
      connectionId: reply.connectionId,
      ...(reply.ref === undefined ? {} : { ref: reply.ref }),
    };
  }

  *invoke(input: {
    readonly organization: string;
    readonly provider: string;
    readonly resource: string;
    readonly action: string;
    readonly connector?: string;
    readonly workflow?: string;
    readonly args?: unknown;
  }): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode();
    const { jiveServer, pipelineIdentity } = this.dependencies;
    if (mode._tag === "Ci") {
      if (input.workflow !== undefined) {
        return yield* new OrgConnectorFailed({ reason: "CI jobs may not pass --workflow; organization repository bindings apply automatically" });
      }
      const reply = yield* this.callCi(() => {
        const fn = jiveServer.invokeOrganizationConnectorAsCi;
        if (fn === undefined) return e.Effect.fail(new OrgConnectorFailed({ reason: "CI connector invocation is unavailable in this client" }));
        return e.pipe(
          e.Effect.gen(() => fn.call(jiveServer, {
            organization: input.organization,
            idToken: (audience) => pipelineIdentity.idToken(audience),
            provider: input.provider,
            resource: input.resource,
            action: input.action,
            ...(input.connector === undefined ? {} : { connector: input.connector }),
            ...(input.args === undefined ? {} : { args: input.args }),
          })),
          e.Effect.mapError((error) => new OrgConnectorFailed({ reason: jiveServerFailure(error) })),
        );
      });
      if (reply.status === "refused") {
        return yield* new OrgConnectorFailed({ reason: reply.reason });
      }
      return { connection: reply.connection, result: reply.result };
    }

    const fn = jiveServer.invokeOrganizationConnector;
    if (fn === undefined) return yield* new OrgConnectorFailed({ reason: "Connector invocation is unavailable in this client" });
    const reply = yield* this.callAsUser(mode.session, (liveSession) =>
      e.Effect.gen(() => fn.call(jiveServer, { ...input, session: liveSession })),
    );
    if (reply.status === "refused") {
      return yield* new OrgConnectorFailed({ reason: reply.reason });
    }
    return { connection: reply.connection, result: reply.result };
  }

  private *maybeCallerMode(): EffectGen<e.Option.Option<CallerMode>> {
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
    const maybeMode = yield* this.maybeCallerMode();
    if (e.Option.isNone(maybeMode)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    return maybeMode.value;
  }

  private *requireOwnerSession(action: string): EffectGen<Session, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode();
    if (mode._tag === "Ci") {
      return yield* new OrgConnectorFailed({
        reason: `${action} requires a signed-in organization owner, not a CI job.`,
        fix: "Run this command interactively after `jive login` as an organization owner.",
      });
    }
    return mode.session;
  }

  private *callCi<A>(run: () => e.Effect.Effect<A, OrgConnectorFailed>): EffectGen<A, OrgConnectorFailed> {
    return yield* run();
  }

  private *callAsUser<A>(
    session: Session,
    run: (session: Session) => e.Effect.Effect<A, JiveServerError | OrgConnectorFailed>,
  ): EffectGen<A, NotLoggedInError | OrgConnectorFailed> {
    const attempt = yield* e.Effect.result(run(session));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    const failure = attempt.failure;
    if (failure._tag === "OrgConnectorFailed") return yield* e.Effect.fail(failure);
    if (failure._tag === "JiveServerRefused") {
      const checked = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.session.checkWithServer(session)));
      if (e.Result.isSuccess(checked) && e.Option.isNone(checked.success)) {
        return yield* new NotLoggedInError({ maybeReason: e.Option.some("your Jive session has expired or was ended") });
      }
    }
    return yield* new OrgConnectorFailed({ reason: jiveServerFailure(failure) });
  }
}
