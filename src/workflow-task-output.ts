import * as e from "effect";
import type { WorkflowTaskRows } from "@/modules/jive-server/workflow-task-pages";

// Quote remote text so a multiline note or a terminal escape cannot impersonate another row.
const quoted = (value: string | e.Schema.JsonObject) =>
  JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    character
      .split("")
      .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      .join(""),
  );

const timestamp = (milliseconds: number) => {
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? `${milliseconds} ms since the Unix epoch` : date.toISOString();
};

type Task = Extract<WorkflowTaskRows, { _tag: "Tasks" }>["tasks"][number];

function describeLocation(at: Task["at"]): string {
  if ("step" in at) return `Step ${quoted(at.step)}`;
  if ("manual" in at) return `Manual queue for ${quoted(at.manual)}`;
  if ("line" in at) return `Line ${quoted(at.line)}`;
  return `End ${quoted(at.end)}`;
}

export function describeWorkflowTaskRows(rows: WorkflowTaskRows): string {
  if (rows._tag === "Tasks") {
    if (rows.tasks.length === 0) return "No tasks in this workflow";
    return rows.tasks
      .map((task) => {
        const { id, at, fields } = task;
        const maybeCreated = e.Option.fromUndefinedOr(task.createdAt);
        const maybeOutcome = e.Option.fromUndefinedOr(task.endedAs);
        const created = e.Option.isSome(maybeCreated) ? `  Created at ${timestamp(maybeCreated.value)}` : "";
        const outcome = e.Option.isSome(maybeOutcome) ? `  Ended as ${quoted(maybeOutcome.value)}` : "";
        return `Task ${quoted(id)}  ${describeLocation(at)}${created}${outcome}  Fields ${quoted(fields)}`;
      })
      .join("\n");
  }
  if (rows.notes.length === 0) return "No notes for this task";
  return rows.notes
    .map((entry) => {
      const maybeStep = e.Option.fromUndefinedOr(entry.step);
      const maybeBy = e.Option.fromUndefinedOr(entry.by);
      const source = e.Option.isSome(maybeStep) ? `  Step ${quoted(maybeStep.value)}` : "";
      const author = e.Option.isSome(maybeBy)
        ? `  By workflow ${quoted(maybeBy.value.workflow)}, step ${quoted(maybeBy.value.step)}, task ${quoted(maybeBy.value.task)}`
        : "";
      return `At ${timestamp(entry.at)}${source}${author}  ${quoted(entry.note)}`;
    })
    .join("\n");
}
