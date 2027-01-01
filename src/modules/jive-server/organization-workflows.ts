import type { workflowViewFunctions } from "@jive-sh/workflow-platform";
import { makeFunctionReference, type ApiFromModules, type FunctionArgs, type FunctionReturnType } from "convex/server";
import * as e from "effect";

// The organization exports these platform queries from its generated workflowView module.
type Reads = Pick<ReturnType<typeof workflowViewFunctions>, "counts" | "task">;
type Views = ApiFromModules<{ workflowView: Reads }>["workflowView"];
export const workflowCounts = makeFunctionReference<"query", FunctionArgs<Views["counts"]>, FunctionReturnType<Views["counts"]>>("workflowView:counts");
export const workflowTask = makeFunctionReference<"query", FunctionArgs<Views["task"]>, FunctionReturnType<Views["task"]>>("workflowView:task");

export interface WorkflowRequest {
  readonly organization: string;
  readonly workflow: string;
}
export interface WorkflowTaskRequest extends WorkflowRequest {
  readonly task: string;
}

const StepCounts = e.Schema.Array(e.Schema.Struct({ step: e.Schema.NonEmptyString, tasks: e.Schema.Natural }));

// Lines and ends can overlap. A manual queue counts tasks waiting for a step separately from those in it.
export const WorkflowCounts = e.Schema.Struct({
  lines: e.Schema.Array(e.Schema.Struct({ line: e.Schema.NonEmptyString, tasks: e.Schema.Natural })),
  steps: StepCounts,
  manual: e.Schema.optionalKey(StepCounts),
  ends: e.Schema.Array(e.Schema.Struct({ end: e.Schema.NonEmptyString, tasks: e.Schema.Natural })),
});
export type WorkflowCounts = typeof WorkflowCounts.Type;

// Project the current task. Run transcripts, file references and worker metadata stay out of terminal output.
export const WorkflowTask = e.Schema.Struct({
  id: e.Schema.NonEmptyString,
  workflow: e.Schema.NonEmptyString,
  fields: e.Schema.JsonObject,
  files: e.Schema.Array(e.Schema.Struct({ name: e.Schema.String })),
  places: e.Schema.Array(e.Schema.Struct({ startedBy: e.Schema.String, place: e.Schema.String })),
  endedAs: e.Schema.optionalKey(e.Schema.String),
  withdrawn: e.Schema.optionalKey(e.Schema.Struct({ endState: e.Schema.String })),
});
export type WorkflowTask = typeof WorkflowTask.Type;
export const MaybeWorkflowTask = e.Schema.OptionFromNullOr(WorkflowTask);
