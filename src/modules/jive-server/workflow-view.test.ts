import { expect, test } from "bun:test";
import { getFunctionName, type FunctionReference, type FunctionReturnType } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { RegisteredWorkflow, WorkflowAnswer, WorkflowCounts, WorkflowRead, WorkflowTask } from "@/modules/organizations/workflow-read";
import { JiveServerRefused } from "./interface";
import { counts, MemberWorkflowViews, task, TaskPage, taskIds, workflow, type MemberQuery } from "./workflow-view";

const target = { name: "studio", workflow: "release" };
const graph = {
  name: target.workflow,
  events: [{ id: "start", kind: "task" }],
  steps: [{ id: "review", kind: "code", endStates: ["approved"] }],
  lines: [
    { id: "a", from: { event: "start" }, to: { step: "review" } },
    { id: "b", from: { step: "review", endState: "approved" }, to: { end: "done" } },
  ],
  endStates: ["done"],
};
const registered = { version: "v1", budgets: { agents: 1, cpu: 2 }, graph };
const activity = {
  lines: [{ line: "a", tasks: 2 }, { line: "b", tasks: 0 }],
  steps: [{ step: "review", tasks: 1 }],
  ends: [{ end: "done", tasks: 2 }],
};
const record = {
  id: "t1", workflow: "release", fields: { name: "package", versions: [1, 2] }, files: [{ name: "log", ref: "ref-1" }],
  places: [{ startedBy: "start", place: "step:review" }],
  stepRuns: [
    { step: "review", status: "done", startedAt: 1, endedAt: 5, note: "approved" },
    { step: "other", status: "failed", startedAt: 2, note: "retry" },
    { step: "other", status: "running", startedAt: 3 },
  ],
};

type Accepts<F extends FunctionReference<"query">, S extends e.Schema.Top> =
  NonNullable<FunctionReturnType<F>> extends S["Type"] ? true : false;
const projections: {
  workflow: Accepts<typeof workflow, typeof RegisteredWorkflow>;
  counts: Accepts<typeof counts, typeof WorkflowCounts>;
  taskIds: Accepts<typeof taskIds, typeof TaskPage>;
  task: Accepts<typeof task, typeof WorkflowTask>;
} = { workflow: true, counts: true, taskIds: true, task: true };

test("the public query projections match the platform's types and use the organization view", () => {
  expect(Object.values(projections).every(Boolean)).toBe(true);
  expect([workflow, counts, taskIds, task].map((fn) => getFunctionName(fn))).toEqual([
    "workflowView:workflow", "workflowView:counts", "workflowView:taskIds", "workflowView:task",
  ]);
});

async function readView(input: { readonly read: WorkflowRead; readonly replies: ReadonlyArray<unknown> }) {
  const calls: Array<{ path: string; args: unknown }> = [];
  const views = new MemberWorkflowViews(function* <F extends FunctionReference<"query">, A>(
    { fn, args, schema }: MemberQuery<F, A>,
  ): EffectGen<A, JiveServerRefused> {
    const path = getFunctionName(fn);
    const reply = input.replies[calls.length];
    calls.push({ path, args });
    if (reply instanceof JiveServerRefused) return yield* reply;
    return yield* e.pipe(
      e.Schema.decodeUnknownEffect(schema)(reply),
      e.Effect.mapError(() => new JiveServerRefused({ call: path, reason: "invalid fixture response" })),
    );
  });
  const result = await e.Effect.runPromise(e.Effect.result(e.Effect.gen(() => views.read(input.read))));
  return { result, calls };
}

test.each([
  { kind: "Workflow", read: { _tag: "Workflow", ...target }, reply: registered, value: registered, path: "workflowView:workflow" },
  { kind: "Counts", read: { _tag: "Counts", ...target }, reply: activity, value: activity, path: "workflowView:counts" },
  { kind: "Task", read: { _tag: "Task", ...target, task: "t1" }, reply: record, value: record, path: "workflowView:task" },
  { kind: "Notes", read: { _tag: "Notes", ...target, task: "t1" }, reply: record, value: [
    { step: "other", at: 2, note: "retry" }, { step: "review", at: 5, note: "approved" },
  ], path: "workflowView:task" },
] as const)("$kind uses the typed member query and round trips only its projected fields", async ({ read, path, reply, value }) => {
  const { result, calls } = await readView({ read, replies: [{ ...reply, privateField: "unrelated" }] });
  const args = "task" in read ? { workflow: read.workflow, task: read.task } : { workflow: read.workflow };
  expect(calls).toEqual([{ path, args }]);
  const answer = e.Result.getOrThrow(result);
  expect(answer._tag).toBe(read._tag);
  expect<unknown>(answer.value).toEqual(value);
  const schema = e.Schema.fromJsonString(WorkflowAnswer);
  expect(e.Schema.decodeSync(schema)(e.Schema.encodeSync(schema)(answer))).toEqual(answer);
});

const tasks = { _tag: "Tasks", ...target } as const;
const first = { page: ["t1"], isDone: false, continueCursor: "next" };
const last = { page: ["t2"], isDone: true, continueCursor: "" };

test("task list reads all retained IDs without consulting graph counts or places", async () => {
  const { result, calls } = await readView({ read: tasks, replies: [
    first, { page: [], isDone: false, continueCursor: "more" }, { ...last, page: ["t1", "t2", "t3"] },
  ] });
  expect(result).toEqual(e.Result.succeed({ _tag: "Tasks", value: ["t1", "t2", "t3"] }));
  expect(calls).toEqual([null, "next", "more"].map((cursor) => ({
    path: "workflowView:taskIds", args: { workflow: "release", paginationOpts: { numItems: 100, cursor } },
  })));
});

test("an incomplete page is retried from the same cursor without accepting its IDs", async () => {
  const incomplete = { ...last, pageStatus: "SplitRequired", page: ["partial"] };
  const { calls, result } = await readView({ read: tasks, replies: [first, incomplete, last] });
  expect(calls.at(-1)).toEqual({ path: "workflowView:taskIds", args: { workflow: "release", paginationOpts: { numItems: 50, cursor: "next" } } });
  expect(result).toEqual(e.Result.succeed({ _tag: "Tasks", value: ["t1", "t2"] }));
  const failed = await readView({ read: tasks, replies: [first, ...Array(7).fill(incomplete)] });
  expect(failed.result).toEqual(e.Result.fail(expect.objectContaining({ reason: expect.stringContaining("incomplete") })));
});

test("an empty workflow or task with no retained notes has an empty list", async () => {
  const empty = await readView({ read: tasks, replies: [{ ...last, page: [] }] });
  expect(empty.calls).toHaveLength(1);
  expect(empty.result).toEqual(e.Result.succeed({ _tag: "Tasks", value: [] }));
  const notes = await readView({ read: { _tag: "Notes", ...target, task: "t1" }, replies: [{ ...record, stepRuns: [] }] });
  expect(notes.result).toEqual(e.Result.succeed({ _tag: "Notes", value: [] }));
});

test.each([
  { name: "repeated cursor", reply: first },
  { name: "missing cursor", reply: { ...first, continueCursor: "" } },
  { name: "invalid task ID", reply: { ...last, page: ["bad\nid"] } },
  { name: "place record instead of an ID", reply: { ...last, page: [{ task: "t2" }] } },
  { name: "malformed page", reply: { page: [] } },
  { name: "later denial", reply: new JiveServerRefused({ call: "workflowView:taskIds", reason: "denied" }) },
])("a $name aborts the whole task list", async ({ reply }) => {
  const { result, calls } = await readView({ read: tasks, replies: [first, reply] });
  expect(calls).toHaveLength(2);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "workflowView:taskIds" })));
  expect(JSON.stringify(result)).not.toContain("t1");
});

test.each([
  { reason: "registration pending", read: { _tag: "Workflow", ...target }, reply: null },
  { reason: "another graph", read: { _tag: "Workflow", ...target }, reply: { ...registered, graph: { ...graph, name: "other" } } },
  { reason: "negative count", read: { _tag: "Counts", ...target }, reply: { ...activity, ends: [{ end: "done", tasks: -1 }] } },
  { reason: "missing task", read: { _tag: "Task", ...target, task: "t1" }, reply: null },
  { reason: "another task", read: { _tag: "Task", ...target, task: "t2" }, reply: record },
  { reason: "another workflow", read: { _tag: "Notes", ...target, task: "t1" }, reply: { ...record, workflow: "other" } },
  { reason: "malformed note", read: { _tag: "Notes", ...target, task: "t1" }, reply: { ...record, stepRuns: [{ ...record.stepRuns[0], note: 12 }] } },
] as const)("a read fails closed for $reason", async ({ read, reply }) => {
  const { result } = await readView({ read, replies: [reply] });
  expect(e.Result.isFailure(result)).toBe(true);
});

test("only named reads cross the daemon boundary, without any caller-selected route or credential", () => {
  const decode = e.Schema.decodeUnknownOption(WorkflowRead);
  expect(decode({ ...tasks, deployment: "https://other.convex.cloud", token: "ignored", query: "workflows:take" })).toEqual(e.Option.some(tasks));
  for (const invalid of [{ ...tasks, _tag: "Move" }, { ...tasks, _tag: "Task" }, { ...tasks, name: "" }, { ...tasks, workflow: "" }]) {
    expect(e.Option.isNone(decode(invalid))).toBe(true);
  }
});
