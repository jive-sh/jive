import type { EffectGen } from "effective-modules";
import type {
  DisconnectExecuteArgsSchema,
  DisconnectExecuteResultSchema,
  DisconnectPreviewResultSchema,
  DisconnectTargetSchema,
} from "jive-abstract-organization/app/connectors/disconnect-client.js";
import type { JiveServerError } from "./interface";
import type { DiscoveredCatalog } from "./organization-connectors";

export type DisconnectSelection = Exclude<typeof DisconnectTargetSchema.Type, { readonly kind: "connection" }>;

type SafeReply<T> = T extends { readonly reason: string } ? Omit<T, "reason"> : T;
type Preview = SafeReply<typeof DisconnectPreviewResultSchema.Type>;
type Execution = SafeReply<typeof DisconnectExecuteResultSchema.Type> | { readonly status: "unknown" };
type Confirmation = Pick<typeof DisconnectExecuteArgsSchema.Encoded, "expectedMount" | "expectedPackageName"> & {
  readonly target: DisconnectSelection;
  readonly expectedConnectionIds: ReadonlyArray<string>;
};

/** One personal login and one review. The deployment stays private to the transport. */
export interface OrganizationDisconnectReview {
  /** Refresh membership before both reads of management permissions. A move invalidates the review before discovery. */
  access(): EffectGen<{ readonly organizations: ReadonlyArray<string>; readonly catalog: DiscoveredCatalog }, JiveServerError>;
  preview(target: DisconnectSelection): EffectGen<Preview, JiveServerError>;
  /** A failed response after submission cannot establish whether a write occurred. */
  execute(input: Confirmation): EffectGen<Execution, JiveServerError>;
}
