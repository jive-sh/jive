import { expect, test } from "bun:test";
import * as e from "effect";
import { describeWorkflowTaskRows } from "@/workflow-task-output";
import { completeWorkflowWords, parseWorkflowWords } from "@/workflow-words";
import { WorkflowTaskPages } from "./workflow-task-pages";

const workflow = "release";
const task = "id-with=opaque-value";
const list = { _tag: "ListTasks", name: workflow } as const;
const notes = { _tag: "TaskNotes", name: workflow, task } as const;
const latest = { id: "m", createdAt: 2000, fields: { x: [true, { version: "5" }] }, at: { manual: "review" } };
const oldest = { id: "a", fields: {}, at: { end: "published" }, endedAs: "published" };
const first = { workflow, at: 1000, note: "a\nb" };
const last = { workflow, at: 2000, step: "review", by: { workflow: "writer", step: "submit", task: "other" }, note: "ok" };
const more = (page: ReadonlyArray<unknown>, continueCursor = "opaque+/=") => ({ page, continueCursor, isDone: false });
const done = (page: ReadonlyArray<unknown>) => ({ page, continueCursor: "", isDone: true });

function finish(pages: WorkflowTaskPages, value: unknown) {
  return describeWorkflowTaskRows(e.Option.getOrThrow(e.Result.getOrThrow(pages.accept(value))));
}

test("the active workflow parser and Tab keep unsupported task reads hidden", () => {
  const workflows = [{ name: workflow, packageName: "jive-agentic-workflow-preview", version: "0.8.0" }];
  const snapshot = { organizations: ["acme"], workflows, index: { format: 1 as const, packages: [] } };
  expect(completeWorkflowWords("workflow", [workflow], "", snapshot)).toEqual(["get"]);
  expect(completeWorkflowWords("workflow", [workflow, "task"], "", snapshot)).toEqual([]);
  expect(completeWorkflowWords("workflow", [workflow, "task", task], "", snapshot)).toEqual([]);
  expect(e.Result.isFailure(parseWorkflowWords("workflow", [workflow, "task", "list"]))).toBe(true);
  expect(e.Result.isFailure(parseWorkflowWords("workflow", [workflow, "task", task, "notes"]))).toBe(true);
});

test("tasks stay newest first across an empty page, including a manual queue for a step with multiple incoming lines", () => {
  const pages = new WorkflowTaskPages(list);
  const firstPage = e.Schema.Struct({ numItems: e.Schema.Literal(50), cursor: e.Schema.Null });
  expect(e.Schema.is(firstPage)(pages.paginationOpts)).toBe(true);
  expect(pages.accept({ ...more([latest]), pageStatus: "SplitRecommended", splitCursor: "split" })).toEqual(e.Result.succeed(e.Option.none()));
  expect(pages.paginationOpts).toEqual({ numItems: 50, cursor: "opaque+/=" });
  expect(pages.accept(more([], "next"))).toEqual(e.Result.succeed(e.Option.none()));
  expect(pages.paginationOpts).toEqual({ numItems: 50, cursor: "next" });
  const previous = { id: "z", createdAt: 1000, fields: {}, at: { line: "incoming" } };
  const output = finish(pages, done([previous, oldest]));
  const start = 'Task "m"  Manual queue for "review"  Created at 1970-01-01T00:00:02.000Z  Fields {"x":[true,{"version":"5"}]}';
  const middle = 'Task "z"  Line "incoming"  Created at 1970-01-01T00:00:01.000Z  Fields {}';
  const end = 'Task "a"  End "published"  Ended as "published"  Fields {}';
  expect(output).toBe([start, middle, end].join("\n"));
  expect(e.Result.isFailure(pages.accept(done([])))).toBe(true);
});

test("a run note stays where the run started even when it finished after later records", () => {
  const pages = new WorkflowTaskPages(notes);
  const run = { workflow, step: "build", at: 3000, note: "finished" };
  expect(pages.accept(more([run]))).toEqual(e.Result.succeed(e.Option.none()));
  // An unfinished run can advance the cursor without contributing a note.
  expect(pages.accept(more([], "next"))).toEqual(e.Result.succeed(e.Option.none()));
  expect(pages.paginationOpts).toEqual({ numItems: 50, cursor: "next" });
  const output = finish(pages, done([first, last]));
  const line = 'At 1970-01-01T00:00:03.000Z  Step "build"  "finished"';
  const start = 'At 1970-01-01T00:00:01.000Z  "a\\nb"';
  const end = 'At 1970-01-01T00:00:02.000Z  Step "review"  By workflow "writer", step "submit", task "other"  "ok"';
  expect(output).toBe([line, start, end].join("\n"));
});

test("an empty collection is different from a missing task, even when the task disappears between pages", () => {
  expect(finish(new WorkflowTaskPages(list), done([]))).toBe("No tasks in this workflow");
  expect(finish(new WorkflowTaskPages(notes), done([]))).toBe("No notes for this task");
  for (const started of [false, true]) {
    const pages = new WorkflowTaskPages(notes);
    if (started) expect(pages.accept(more([first]))).toEqual(e.Result.succeed(e.Option.none()));
    const missing = pages.accept(e.Option.getOrNull(e.Option.none()));
    expect(missing).toEqual(e.Result.fail("No such task in this workflow. Check the workflow and task ID."));
    expect(e.Result.isFailure(pages.accept(done([])))).toBe(true);
  }
});

test.each([{ request: list }, { request: notes }])("refuses a required split or cursor cycle for $request", ({ request }) => {
  const split = new WorkflowTaskPages(request);
  expect(e.Result.isFailure(split.accept({ ...more([]), pageStatus: "SplitRequired", splitCursor: "split" }))).toBe(true);
  const pages = new WorkflowTaskPages(request);
  expect(pages.accept(more([], "a"))).toEqual(e.Result.succeed(e.Option.none()));
  expect(pages.accept(more([], "b"))).toEqual(e.Result.succeed(e.Option.none()));
  expect(e.Result.isFailure(pages.accept(more([], "a")))).toBe(true);
  expect(e.Result.isFailure(pages.accept(done([])))).toBe(true);
});

test("rejects a null task list", () => {
  const pages = new WorkflowTaskPages(list);
  expect(e.Result.isFailure(pages.accept(e.Option.getOrNull(e.Option.none())))).toBe(true);
});

test.each([
  { reason: "no cursor", page: { page: [], isDone: true } },
  { reason: "blank continuation", page: more([], " ") },
  { reason: "missing completion", page: { page: [], continueCursor: "" } },
  { reason: "non-boolean completion", page: { ...done([]), isDone: "true" } },
  { reason: "incomplete split", page: { ...done([]), pageStatus: "SplitRequired" } },
  { reason: "not an array", page: { ...done([]), page: {} } },
  { reason: "missing fields", page: done([{ id: "a", at: { step: "test" } }]) },
  { reason: "ambiguous location", page: done([{ ...latest, at: { step: "test", end: "other" } }]) },
  { reason: "empty location", page: done([{ ...latest, at: {} }]) },
  { reason: "unknown location", page: done([{ ...latest, at: { queue: "test" } }]) },
  { reason: "blank step", page: done([{ ...latest, at: { step: " " } }]) },
  { reason: "invalid manual queue", page: done([{ ...latest, at: { manual: "" } }]) },
  { reason: "wrong field shape", page: done([{ ...latest, fields: [] }]) },
  { reason: "repeated ID", page: done([latest, latest]) },
])("rejects $reason", ({ page }) => {
  const pages = new WorkflowTaskPages(list);
  expect(e.Result.isFailure(pages.accept(page))).toBe(true);
});

test("a repeated task fails even with a new cursor and a different location", () => {
  const pages = new WorkflowTaskPages(list);
  expect(pages.accept(more([{ ...latest, at: { step: "test" } }]))).toEqual(e.Result.succeed(e.Option.none()));
  const repeated = { ...latest, at: { line: "test" } };
  expect(e.Result.isFailure(pages.accept(done([repeated])))).toBe(true);
});

test.each([
  { reason: "other workflow", note: { ...first, workflow: "other" } },
  { reason: "malformed attribution", note: { ...last, by: { task } } },
  { reason: "missing note text", note: { at: 1, workflow } },
  { reason: "invalid time", note: { ...last, at: Number.NaN } },
])("refuses a later note with $reason", ({ note }) => {
  const pages = new WorkflowTaskPages(notes);
  expect(pages.accept(more([first]))).toEqual(e.Result.succeed(e.Option.none()));
  expect(e.Result.isFailure(pages.accept(done([note])))).toBe(true);
});

test("the step and line labels differ and terminal controls in fields and notes stay quoted", () => {
  const rows = describeWorkflowTaskRows({
    _tag: "Tasks",
    tasks: [
      { id: "a", at: { step: "test" }, fields: { value: "\u001b[2J" } },
      { id: "b", at: { line: "test" }, fields: {} },
    ],
  });
  expect(rows).toBe('Task "a"  Step "test"  Fields {"value":"\\u001b[2J"}\nTask "b"  Line "test"  Fields {}');
  const text = describeWorkflowTaskRows({ _tag: "Notes", notes: [{ ...first, note: "\u009b\u202e\u2028\u2029" }] });
  expect(text).toBe('At 1970-01-01T00:00:01.000Z  "\\u009b\\u202e\\u2028\\u2029"');
});

test("equal notes within and across advancing pages each produce their own line", () => {
  const pages = new WorkflowTaskPages(notes);
  expect(pages.accept(more([first, first], "a"))).toEqual(e.Result.succeed(e.Option.none()));
  expect(pages.accept(more([first, first], "b"))).toEqual(e.Result.succeed(e.Option.none()));
  const line = 'At 1970-01-01T00:00:01.000Z  "a\\nb"';
  expect(finish(pages, done([]))).toBe([line, line, line, line].join("\n"));
});
