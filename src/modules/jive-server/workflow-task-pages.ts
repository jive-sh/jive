import * as e from "effect";
import type { WorkflowClient } from "./workflow-client";
import type { WorkflowTaskRequest } from "@/workflow-task-words";

export type WorkflowPageRequest = Extract<WorkflowTaskRequest, { _tag: "ListTasks" | "TaskNotes" }>;

const Name = e.Schema.NonEmptyString.check(e.Schema.isPattern(/\S/u));
const Task = e.Schema.Struct({
  id: Name,
  createdAt: e.Schema.optionalKey(e.Schema.Finite),
  fields: e.Schema.JsonObject,
  endedAs: e.Schema.optionalKey(Name),
  at: e.Schema.Union([e.Schema.Struct({ step: Name }), e.Schema.Struct({ end: Name }), e.Schema.Struct({ line: Name }), e.Schema.Struct({ manual: Name })]),
});
const Note = e.Schema.Struct({
  workflow: Name,
  step: e.Schema.optionalKey(Name),
  note: e.Schema.String,
  at: e.Schema.Finite,
  by: e.Schema.optionalKey(e.Schema.Struct({ workflow: Name, step: Name, task: Name })),
});

const pagination = {
  isDone: e.Schema.Boolean,
  continueCursor: e.Schema.String,
  splitCursor: e.Schema.optionalKey(e.Schema.NullOr(e.Schema.String)),
  // Convex marks an incomplete page SplitRequired. It cannot be returned as complete.
  pageStatus: e.Schema.optionalKey(e.Schema.NullOr(e.Schema.Literal("SplitRecommended"))),
};
const Tasks = e.Schema.Struct({ ...pagination, page: e.Schema.Array(Task) });
const Notes = e.Schema.OptionFromNullOr(e.Schema.Struct({ ...pagination, page: e.Schema.Array(Note) }));
const decodeTasks = e.Schema.decodeUnknownResult(Tasks, { onExcessProperty: "error" });
const decodeNotes = e.Schema.decodeUnknownResult(Notes, { onExcessProperty: "error" });

export type WorkflowTaskRows = e.Data.TaggedEnum<{
  Tasks: { readonly tasks: ReadonlyArray<typeof Task.Type> };
  Notes: { readonly notes: ReadonlyArray<typeof Note.Type> };
}>;

type PageResult = e.Result.Result<e.Option.Option<WorkflowTaskRows>, string>;

const invalidPage = "The organization returned an invalid or repeated page. Retry the command or ask an owner to update the workflow deployment.";

/** One command owns one cursor chain. No partial rows escape on a refusal, including a task disappearing between pages. */
export class WorkflowTaskPages {
  private readonly cursors = new Set<string>();
  private readonly ids = new Set<string>();
  private readonly tasks: Array<typeof Task.Type> = [];
  private readonly notes: Array<typeof Note.Type> = [];
  private maybeCursor = e.Option.none<string>();
  private closed = false;

  constructor(private readonly request: WorkflowPageRequest) {}

  get pagination() {
    return { numItems: 50, maybeCursor: this.maybeCursor };
  }

  acceptDecoded(page: Awaited<ReturnType<WorkflowClient["tasks" | "taskNotes"]>>): PageResult {
    if ("page" in page) {
      return this.accept({
        ...page,
        page: page.page.map(({ createdAt, endedAs, ...task }) => ({
          ...task,
          ...(e.Option.isSome(createdAt) ? { createdAt: createdAt.value } : {}),
          ...(e.Option.isSome(endedAs) ? { endedAs: endedAs.value } : {}),
        })),
      });
    }
    if (e.Option.isNone(page)) return this.missingTask();
    return this.accept({
      ...page.value,
      page: page.value.page.map(({ step, by, ...note }) => ({
        ...note,
        ...(e.Option.isSome(step) ? { step: step.value } : {}),
        ...(e.Option.isSome(by) ? { by: by.value } : {}),
      })),
    });
  }

  accept(value: unknown): PageResult {
    if (this.closed) return e.Result.fail(invalidPage);
    const result = this.readPage(value);
    this.closed = e.Result.isFailure(result) || e.Option.isSome(result.success);
    return result;
  }

  private readPage(value: unknown): PageResult {
    if (this.request._tag === "ListTasks") {
      const result = decodeTasks(value);
      if (e.Result.isFailure(result)) return e.Result.fail(invalidPage);
      for (const task of result.success.page) {
        if (this.ids.has(task.id)) return e.Result.fail(invalidPage);
        this.ids.add(task.id);
        this.tasks.push(task);
      }
      return this.advance(result.success, { _tag: "Tasks", tasks: this.tasks });
    }

    const result = decodeNotes(value);
    if (e.Result.isFailure(result)) return e.Result.fail(invalidPage);
    if (e.Option.isNone(result.success)) return this.missingTask();
    const page = result.success.value;
    // Distinct notes can have identical contents. Only the continuation cursor identifies progress.
    for (const note of page.page) {
      if (note.workflow !== this.request.name) return e.Result.fail(invalidPage);
      this.notes.push(note);
    }
    return this.advance(page, { _tag: "Notes", notes: this.notes });
  }

  private missingTask(): PageResult {
    this.closed = true;
    return e.Result.fail("No such task in this workflow. Check the workflow and task ID.");
  }

  private advance(page: Pick<typeof Tasks.Type, "isDone" | "continueCursor">, rows: WorkflowTaskRows): PageResult {
    const { isDone, continueCursor } = page;
    if (isDone) return e.Result.succeed(e.Option.some(rows));
    if (continueCursor.trim() === "" || this.cursors.has(continueCursor)) return e.Result.fail(invalidPage);
    this.cursors.add(continueCursor);
    this.maybeCursor = e.Option.some(continueCursor);
    return e.Result.succeed(e.Option.none());
  }
}
