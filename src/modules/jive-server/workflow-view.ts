import {
  getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType,
  type PaginationOptions, type PaginationResult,
} from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { ComponentApi } from "@jive-sh/workflow-platform/component/_generated/component.js";
import { RegisteredWorkflow, TaskId, WorkflowCounts, WorkflowTask, type WorkflowAnswer, type WorkflowRead } from "@/modules/organizations/workflow-read";
import { JiveServerRefused, type JiveServerError } from "./interface";
import { InstalledWorkflows, workflowList } from "./workflow-list";

// The public views forward the platform arguments. The task view also needs the workflow to select its component.
type Workflow = ComponentApi["workflows"]["get"];
type Counts = ComponentApi["workflows"]["counts"];
type Task = ComponentApi["tasks"]["get"];
export const workflow = makeFunctionReference<"query", FunctionArgs<Workflow>, FunctionReturnType<Workflow>>("workflowView:workflow");
export const counts = makeFunctionReference<"query", FunctionArgs<Counts>, FunctionReturnType<Counts>>("workflowView:counts");
export const taskIds = makeFunctionReference<"query", FunctionArgs<Workflow> & { paginationOpts: PaginationOptions }, PaginationResult<string>>("workflowView:taskIds");
export const task = makeFunctionReference<"query", FunctionArgs<Workflow> & FunctionArgs<Task>, FunctionReturnType<Task>>("workflowView:task");

export const TaskPage = e.Schema.Struct({
  page: e.Schema.Array(TaskId),
  isDone: e.Schema.Boolean,
  continueCursor: e.Schema.String,
  pageStatus: e.Schema.optionalKey(e.Schema.NullOr(e.Schema.Literals(["SplitRecommended", "SplitRequired"]))),
});

export interface MemberQuery<F extends FunctionReference<"query">, A> {
  readonly fn: F;
  readonly args: FunctionArgs<F>;
  readonly schema: e.Schema.Codec<A, unknown>;
}

const queryError = e.Schema.decodeUnknownOption(e.Schema.Struct({
  status: e.Schema.Literal("error"),
  errorMessage: e.Schema.String,
  errorData: e.Schema.optionalKey(e.Schema.Struct({ tag: e.Schema.String })),
}));
const missingPath = e.Schema.decodeUnknownOption(e.Schema.Struct({
  code: e.Schema.Literal("FunctionPathNotFound"), message: e.Schema.String,
}));

/** Convex errors can include arguments, stack traces or a task's contents. Only report known conditions. */
export function workflowRefusal({ path, status, body }: { readonly path: string; readonly status: number; readonly body: unknown }) {
  const error = queryError(body);
  const missing = `Could not find public function for '${path}'.`;
  const refused = (reason: string) => new JiveServerRefused({ call: path, reason });
  if (status === 401 || status === 403 || e.Option.exists(error, (reply) => reply.errorData?.tag === "WorkflowAccessRefused")) {
    return refused("The organization refused access to its workflows.");
  }
  if (e.Option.exists(error, (reply) => reply.errorData?.tag === "WorkflowNotRegistered")) {
    return refused("The organization has no registered workflow with that name.");
  }
  if ((status === 404 && e.Option.exists(missingPath(body), (reply) => reply.message === missing)) ||
      (status === 200 && e.Option.exists(error, (reply) => reply.errorData === undefined &&
        reply.errorMessage.replace(/^\[Request ID: [0-9a-f]{16}\] Server Error\n/, "").trim() === missing))) {
    return refused(`This deployment does not export the member query ${path}.`);
  }
  return refused(`The organization refused ${path} or returned an unexpected response (HTTP ${status}).`);
}

/** One command, one organization selected by the directory. Every page uses the same member's authorization. */
export class MemberWorkflowViews {
  constructor(private readonly query: <F extends FunctionReference<"query">, A>(input: MemberQuery<F, A>) => EffectGen<A, JiveServerError>) {}

  *list(): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const workflows = yield* this.query({ fn: workflowList, args: {}, schema: InstalledWorkflows });
    return workflows.map(({ name }) => name);
  }

  *read(read: WorkflowRead): EffectGen<WorkflowAnswer, JiveServerError> {
    const args = { workflow: read.workflow };
    switch (read._tag) {
      case "Workflow": {
        const value = yield* this.query({ fn: workflow, args, schema: e.Schema.NullOr(RegisteredWorkflow) });
        if (value === null || value.graph.name !== read.workflow) {
          return yield* new JiveServerRefused({ call: getFunctionName(workflow), reason: "The requested workflow is not registered on this deployment." });
        }
        return { _tag: read._tag, value };
      }
      case "Counts":
        return { _tag: read._tag, value: yield* this.query({ fn: counts, args, schema: WorkflowCounts }) };
      case "Tasks":
        return { _tag: read._tag, value: yield* this.retainedTaskIds(read.workflow) };
      case "Task":
      case "Notes": {
        const value = yield* this.query({ fn: task, args: { ...args, task: read.task }, schema: e.Schema.NullOr(WorkflowTask) });
        if (value === null || value.workflow !== read.workflow || value.id !== read.task) {
          return yield* new JiveServerRefused({ call: getFunctionName(task), reason: "The requested task was not found in this workflow." });
        }
        if (read._tag === "Task") return { _tag: read._tag, value };
        // The member view includes run notes. The component's separate task-note history is internal.
        const notes = value.stepRuns.flatMap(({ step, startedAt, endedAt, note }) =>
          note === undefined ? [] : [{ step, at: endedAt === undefined ? startedAt : endedAt, note }]);
        return { _tag: read._tag, value: notes.sort((a, b) => a.at - b.at) };
      }
    }
  }

  private *retainedTaskIds(workflow: string): EffectGen<ReadonlyArray<string>, JiveServerError> {
    // Counts and tasksAt cover only the current graph. Never fall back to them on older deployments.
    const ids = new Set<string>();
    const seen = new Set<string>();
    let cursor: string | null = null;
    let numItems = 100;
    for (;;) {
      const result: typeof TaskPage.Type = yield* this.query({
        fn: taskIds, args: { workflow, paginationOpts: { numItems, cursor } }, schema: TaskPage,
      });
      // Convex may mark even a final page incomplete. Retry from the same cursor before accepting any IDs.
      if (result.pageStatus === "SplitRequired") {
        if (numItems === 1) {
          return yield* new JiveServerRefused({ call: getFunctionName(taskIds), reason: "The organization returned an incomplete task page." });
        }
        numItems = Math.floor(numItems / 2);
        continue;
      }
      for (const id of result.page) ids.add(id);
      if (result.isDone) return [...ids];
      if (!result.continueCursor || seen.has(result.continueCursor)) {
        return yield* new JiveServerRefused({ call: getFunctionName(taskIds), reason: "The organization returned an invalid task page cursor." });
      }
      cursor = result.continueCursor;
      seen.add(cursor);
    }
  }
}
