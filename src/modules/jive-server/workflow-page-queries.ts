import type { FunctionReference } from "convex/server";
import * as e from "effect";
import type { WorkflowPageRequest } from "./workflow-task-pages";

type PageQuery = FunctionReference<"query", "public", Record<string, unknown>, unknown>;

// Only the test layer supplies these queries until the organization SDK publishes both references.
export const WorkflowPageQueries = e.Context.Service<Readonly<Record<WorkflowPageRequest["_tag"], PageQuery>>>("jive/WorkflowPageQueries");
export const workflowPagesAvailable = e.Effect.map(e.Effect.serviceOption(WorkflowPageQueries), e.Option.isSome);
