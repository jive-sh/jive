import type { FunctionReference } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { JiveServerError } from "./interface";
import type { WorkflowCounts, WorkflowTask, WorkflowRequest, WorkflowTaskRequest } from "./organization-workflows";
import type { CreatedTask, CreateTaskRequest, MoveTaskRequest, TaskMove } from "./workflow-mutations";
import type { WorkflowTaskRows } from "./workflow-task-pages";

type Call<Request> = Omit<Request, "organization"> & { readonly sessionToken: string };
type Pagination = { readonly numItems: number; readonly maybeCursor: e.Option.Option<string> };
type Page<Row> = { readonly page: ReadonlyArray<Row>; readonly isDone: boolean; readonly continueCursor: string };
type Summary = Extract<WorkflowTaskRows, { _tag: "Tasks" }>["tasks"][number];
type Note = Extract<WorkflowTaskRows, { _tag: "Notes" }>["notes"][number];

// The CLI consumes only these fields. The organization client owns the full records and wire codecs.
type WithOptions<A, K extends keyof A> = Omit<A, K> & { readonly [P in K]-?: e.Option.Option<NonNullable<A[P]>> };
type WithFields<A> = Omit<A, "fields"> & { readonly fields: unknown };

export interface WorkflowClient {
  counts(input: Call<WorkflowRequest>): Promise<WithOptions<WorkflowCounts, "manual">>;
  task(input: Call<WorkflowTaskRequest>): Promise<e.Option.Option<WithFields<WithOptions<WorkflowTask, "endedAs" | "withdrawn">>>>;
  tasks(input: Call<WorkflowRequest> & Pagination): Promise<Page<WithFields<WithOptions<Summary, "createdAt" | "endedAs">>>>;
  taskNotes(input: Call<WorkflowTaskRequest> & Pagination): Promise<e.Option.Option<Page<WithOptions<Note, "step" | "by">>>>;
  createTask(input: Call<CreateTaskRequest>): Promise<CreatedTask>;
  moveTaskTo(input: Call<MoveTaskRequest>): Promise<TaskMove>;
}

export interface WorkflowTransport {
  readonly kind: "query" | "mutation";
  readonly reference: FunctionReference<"query" | "mutation", "public", Record<string, unknown>, unknown>;
  readonly args: Record<string, unknown> & { readonly sessionToken: string };
}

export type RunWorkflowCall = (call: WorkflowTransport) => EffectGen<unknown, JiveServerError>;

/** Supplied only by integration tests until the organization client is released. */
type CreateClient = (run: RunWorkflowCall) => WorkflowClient;
export class WorkflowClientFactory extends e.Context.Service<WorkflowClientFactory, CreateClient>()("@jive-sh/jive/WorkflowClientFactory") {}
