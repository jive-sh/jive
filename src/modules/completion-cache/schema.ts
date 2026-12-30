import * as e from "effect";
import { CompletionIndex, WorkflowSummaries } from "@/modules/jive-server/completion";
import { OrganizationNames } from "@/modules/jive-server/memberships";
import { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";

export const CompletionRequest = e.Schema.Struct({ organization: e.Schema.optionalKey(e.Schema.NonEmptyString) });
export type CompletionRequest = typeof CompletionRequest.Type;

/** A Tab request gets the public index, the caller's organization names and details for at most one of them. */
export const CompletionSnapshot = e.Schema.Struct({
  index: CompletionIndex,
  organizations: OrganizationNames,
  catalog: e.Schema.optionalKey(DiscoveredCatalog),
  workflows: e.Schema.optionalKey(WorkflowSummaries),
});
export type CompletionSnapshot = typeof CompletionSnapshot.Type;
