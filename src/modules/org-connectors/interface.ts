import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { NotLoggedInError } from "@/errors";
import type { WorkflowSummaries } from "@/modules/jive-server/completion";
import type { WorkflowCounts, WorkflowRequest, WorkflowTask, WorkflowTaskRequest } from "@/modules/jive-server/organization-workflows";
import type { OrganizationIdentity } from "@/modules/jive-server/organization-domain";
import type { ConnectRequest, ConnectResult, DiscoveredCatalog, OnRequest, ResolvedConnection } from "@/modules/jive-server/organization-connectors";
import type { CreatedTask, CreateTaskRequest, MoveTaskRequest, TaskMove, WorkflowMutationReferences } from "@/modules/jive-server/workflow-mutations";
import type { WorkflowPageInput } from "@/modules/jive-server/interface";
import type { WorkflowTaskRows } from "@/modules/jive-server/workflow-task-pages";

/** An organization connector operation failed or was refused by the organization's server. */
export class OrgConnectorFailed extends e.Data.TaggedError("OrgConnectorFailed")<{
  readonly reason: string;
  readonly maybeFix: e.Option.Option<string>;
}> {}

/** Whether a connector call runs for a signed-in person or a CI job (whose discovery payload filters bindings to its repository). */
export type OrgCallerKind = "user" | "ci";

/** Discovery payload together with which caller mode fetched it, so `on` applies repository bindings only in CI jobs. */
export interface DiscoveredForOn {
  readonly catalog: DiscoveredCatalog;
  readonly callerKind: OrgCallerKind;
}

/** Discovery payload together with the organization's immutable UUID/domain when available, for rendering connect instructions. */
export interface DiscoveredForConnect {
  readonly catalog: DiscoveredCatalog;
  readonly maybeIdentity: e.Option.Option<OrganizationIdentity>;
}

/**
 * Orchestrates CLI v2 `jive org <organization>` connector discovery, connect/disconnect, and dynamic `on` dispatch
 * using the same organization functions with either a member session or a job session.
 */
export interface IOrgConnectors {
  /** Read the organization's current installed workflows for inspection, independently of the snapshot used by Tab. */
  listWorkflows(organization: string): EffectGen<WorkflowSummaries, NotLoggedInError | OrgConnectorFailed>;
  workflowCounts(input: WorkflowRequest): EffectGen<WorkflowCounts, NotLoggedInError | OrgConnectorFailed>;
  workflowTask(input: WorkflowTaskRequest): EffectGen<WorkflowTask, NotLoggedInError | OrgConnectorFailed>;
  readWorkflowTaskPages(input: WorkflowPageInput): EffectGen<WorkflowTaskRows, NotLoggedInError | OrgConnectorFailed>;
  /** Discovers installed connectors, live `connection.schema`, active connections, defaults, and bindings. */
  discover(organization: string): EffectGen<DiscoveredCatalog, NotLoggedInError | OrgConnectorFailed>;
  /** Discovers installed connectors, live schemas, defaults, bindings, and caller mode for `jive org <organization> on`. */
  discoverForOn(organization: string): EffectGen<DiscoveredForOn, NotLoggedInError | OrgConnectorFailed>;
  createTask(input: CreateTaskRequest): EffectGen<CreatedTask, NotLoggedInError | OrgConnectorFailed, WorkflowMutationReferences>;
  moveTaskTo(input: MoveTaskRequest): EffectGen<TaskMove, NotLoggedInError | OrgConnectorFailed, WorkflowMutationReferences>;
  /** Discovers installed connectors as a signed-in user before connecting (refuses CI jobs before hitting the server). */
  discoverForConnect(organization: string): EffectGen<DiscoveredForConnect, NotLoggedInError | OrgConnectorFailed>;
  /** Connects an account for `connector` (or initiates auto-install if not yet installed). Owner-only. */
  connect(input: ConnectRequest & { readonly organization: string }): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed>;
  /** Polls an in-flight device-code connect request until connected, waiting, expired, or refused. Owner-only. */
  pollConnect(input: {
    readonly organization: string;
    readonly connector: string;
    readonly requestId: string;
    readonly id: string;
  }): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed>;
  /** Disconnects a connected account (`<connector>.<id>` or `<mount>:<componentConnection>`). Owner-only. */
  disconnect(input: {
    readonly organization: string;
    readonly connection: string;
    readonly forgetUnreadable: boolean;
  }): EffectGen<{ readonly connectionId: string; readonly maybeRef: e.Option.Option<string> }, NotLoggedInError | OrgConnectorFailed>;
  /** Invokes a dynamic resource provider action on the organization's server through `connectors:on`. */
  invoke(
    input: OnRequest & {
      readonly organization: string;
      readonly maybeWorkflow: e.Option.Option<string>;
    },
  ): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed>;
}
