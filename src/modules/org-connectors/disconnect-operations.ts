import type * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { JiveServerError, Session } from "@/modules/jive-server/interface";
import type { Memberships } from "@/modules/jive-server/memberships";
import type { DiscoveredCatalog, DiscoveredConnection, DiscoveredConnector } from "@/modules/jive-server/organization-connectors";
import type { OrgCallerKind } from "./interface";

// Only the fields the CLI consumes after the organization SDK decodes the reply.
interface ConnectorTarget {
  readonly kind: "connector";
  readonly connector: string;
}

interface AccountTarget {
  readonly kind: "account";
  readonly connector: string;
  readonly id: string;
}

export type RemovalTarget = AccountTarget | ConnectorTarget;

export type RemovalAccount = Pick<DiscoveredConnection, "ref" | "id" | "connector" | "mount" | "connectionId" | "account"> & {
  readonly usedBy: ReadonlyArray<string>;
};

interface RemovalRequest {
  readonly organization: string;
  readonly target: RemovalTarget;
}

type Installation = Pick<DiscoveredConnector, "connector" | "mount">;
type ResolvedRemoval = RemovalRequest & Installation;
type Refusal = { readonly status: "refused"; readonly reason: string };
type Dependencies = {
  readonly workflows: ReadonlyArray<{ readonly workflow: string }>;
  readonly repositories: ReadonlyArray<{ readonly repository: string }>;
  readonly declaredResources: ReadonlyArray<{ readonly id: string }>;
};

export interface RemovalPreview extends ResolvedRemoval {
  readonly status: "preview";
  readonly packageName: string;
  readonly willUninstall: boolean;
  readonly accounts: ReadonlyArray<RemovalAccount>;
  readonly confirmedConnectionIds: ReadonlyArray<string>;
  readonly dependencies: Dependencies;
  readonly blocked: boolean;
}

interface ExpectedInstallation {
  readonly expectedMount: string;
  readonly expectedPackageName: string;
}

export interface ConfirmedRemoval extends RemovalRequest, ExpectedInstallation {
  readonly session: Session;
  readonly expectedConnectionIds: ReadonlyArray<string>;
}

interface UninstallCommit {
  readonly package: string;
  readonly commit: string;
  readonly repository: string;
}

type Uninstall =
  | { readonly status: "not_requested" }
  | { readonly status: "not_installed"; readonly package: string }
  | (UninstallCommit & { readonly status: "committed" })
  | (UninstallCommit & { readonly status: "uninstalling"; readonly alreadyPending: boolean });

interface InstallationChanged extends RemovalRequest, ExpectedInstallation {
  readonly status: "installation_changed";
  readonly currentMount: string;
  readonly currentPackageName: string;
  readonly reason: string;
}

interface Blocked extends ResolvedRemoval {
  readonly status: "blocked_by_dependencies";
  readonly dependencies: Dependencies;
  readonly reason: string;
}

interface AccountsChanged extends ResolvedRemoval {
  readonly status: "account_set_changed";
  readonly expectedConnectionIds: ReadonlyArray<string>;
  readonly currentConnectionIds: ReadonlyArray<string>;
  readonly currentAccounts: ReadonlyArray<RemovalAccount>;
  readonly reason: string;
}

interface PartialFailure extends ResolvedRemoval {
  readonly status: "partial_failure";
  readonly disconnected: ReadonlyArray<RemovalAccount>;
  readonly remainingConnectionIds: ReadonlyArray<string>;
  readonly failedStep: "disconnect_account" | "uninstall";
  readonly failedConnectionId: e.Option.Option<string>;
  readonly reason: string;
}

interface Disconnected extends ResolvedRemoval {
  readonly status: "disconnected";
  readonly disconnected: ReadonlyArray<RemovalAccount>;
  readonly connectionIds: ReadonlyArray<string>;
  readonly uninstall: Uninstall;
}

export type RemovalResult = Refusal | InstallationChanged | Blocked | AccountsChanged | PartialFailure | Disconnected;

export interface DisconnectAccess extends Pick<Memberships, "organizations"> {
  readonly session: Session;
  readonly callerKind: OrgCallerKind;
  readonly catalog: Pick<DiscoveredCatalog, "organization" | "canManage"> & { readonly connectors: ReadonlyArray<Installation> };
}

/** Private adapter boundary. The organization authorizes both calls and performs all mutations. */
export interface DisconnectOperations {
  /** Return fresh membership and discovery for the current login, excluding signed-out and expired sessions. */
  access(organization: string): EffectGen<e.Option.Option<DisconnectAccess>, JiveServerError>;
  preview(input: RemovalRequest & { readonly session: Session }): EffectGen<RemovalPreview | Refusal, JiveServerError>;
  /** Submit once. A lost or undecodable response is a failure with an unknown outcome. */
  execute(input: ConfirmedRemoval): EffectGen<RemovalResult, JiveServerError>;
}
