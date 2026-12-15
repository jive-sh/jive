import * as e from "effect";
import { makeFunctionReference } from "convex/server";
import { WorkflowName } from "@/modules/organizations/workflow-read";

/** A member can list the installed workflows, including ones whose first registration is pending. */
export const InstalledWorkflows = e.Schema.Array(e.Schema.Struct({ name: WorkflowName }));
export const workflowList = makeFunctionReference<"query", Record<string, never>, typeof InstalledWorkflows.Type>("workflows:list");
