import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { NotLoggedInError } from "@/errors";
import type {
  ConnectResult,
  DiscoveredCatalog,
  RequestedResource,
  ResolvedConnection,
} from "@/modules/jive-server/organization-connectors";

/** An organization connector operation failed or was refused by the organization's server. */
export class OrgConnectorFailed extends e.Data.TaggedError("OrgConnectorFailed")<{
  readonly reason: string;
  readonly fix?: string;
}> {}

/**
 * Orchestrates CLI v2 `jive org <organization>` connector discovery, connect/disconnect, and dynamic `on` dispatch
 * across both signed-in user sessions (via `@jive-sh/server` + org Convex functions) and CI OIDC jobs (via
 * `POST <orgHttpBase>/ci/connectors/discover` and `POST <orgHttpBase>/ci/connectors/on`).
 */
export interface IOrgConnectors {
  /** Lists organizations accessible to the current user session for Tab completion; returns empty when signed out or in CI. */
  listOrganizations(): EffectGen<ReadonlyArray<string>, OrgConnectorFailed>;
  /** Discovers installed connectors, live `connection.schema`, active connections, defaults, and bindings. */
  discover(organization: string): EffectGen<DiscoveredCatalog, NotLoggedInError | OrgConnectorFailed>;
  /** Connects an account for `connector` (or initiates auto-install if not yet installed). Owner-only. */
  connect(input: {
    readonly organization: string;
    readonly connector: string;
    readonly id?: string;
    readonly inputs?: Readonly<Record<string, string>>;
    readonly requested?: ReadonlyArray<RequestedResource>;
    readonly blob?: string;
    readonly reach?: ReadonlyArray<string>;
  }): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed>;
  /** Polls an in-flight device-code connect request until connected, waiting, expired, or refused. Owner-only. */
  pollConnect(input: {
    readonly organization: string;
    readonly connector: string;
    readonly requestId: string;
    readonly id?: string;
  }): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed>;
  /** Disconnects a connected account (`<connector>.<id>` or `<mount>:<componentConnection>`). Owner-only. */
  disconnect(input: {
    readonly organization: string;
    readonly connection: string;
    readonly forgetUnreadable?: boolean;
  }): EffectGen<{ readonly connectionId: string; readonly ref?: string }, NotLoggedInError | OrgConnectorFailed>;
  /** Invokes a dynamic resource provider action on the organization's server (`connectors:on` or `/ci/connectors/on`). */
  invoke(input: {
    readonly organization: string;
    readonly provider: string;
    readonly resource: string;
    readonly action: string;
    readonly connector?: string;
    readonly workflow?: string;
    readonly args?: unknown;
  }): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed>;
}
