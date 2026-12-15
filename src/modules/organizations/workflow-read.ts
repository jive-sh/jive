import * as e from "effect";

const name = e.Schema.NonEmptyString;
// Both appear on stdout and in shell completion, one identifier per line.
const identifier = name.check(e.Schema.isPattern(/^[^\s\p{Cc}\p{Cf}]+$/u));
export const WorkflowName = identifier;
export const TaskId = identifier;
const target = { name, workflow: WorkflowName };
const task = { ...target, task: TaskId };

// The caller selects a read, never a deployment, Convex function, access token or pagination cursor.
export const WorkflowRead = e.Schema.Union([
  e.Schema.TaggedStruct("Workflow", target),
  e.Schema.TaggedStruct("Counts", target),
  e.Schema.TaggedStruct("Tasks", target),
  e.Schema.TaggedStruct("Task", task),
  e.Schema.TaggedStruct("Notes", task),
]);
export type WorkflowRead = typeof WorkflowRead.Type;

const Budgets = e.Schema.Struct({ agents: e.Schema.Natural, cpu: e.Schema.Natural });
const Step = e.Schema.Struct({
  id: name,
  kind: e.Schema.Literals(["code", "agent", "workflow"]),
  endStates: e.Schema.Array(name),
  workflow: e.Schema.optionalKey(e.Schema.Struct({ name: WorkflowName })),
});
const Line = e.Schema.Struct({
  id: name,
  from: e.Schema.Union([
    e.Schema.Struct({ event: name }),
    e.Schema.Struct({ step: name, endState: name }),
    e.Schema.Struct({ end: name }),
  ]),
  to: e.Schema.Union([e.Schema.Struct({ step: name }), e.Schema.Struct({ end: name })]),
});

/** Only the member-facing graph, without event payloads or resource configuration. */
export const RegisteredWorkflow = e.Schema.Struct({
  version: name,
  budgets: Budgets,
  package: e.Schema.optionalKey(e.Schema.Struct({ name, version: name, repository: e.Schema.optionalKey(e.Schema.String) })),
  graph: e.Schema.Struct({
    name: WorkflowName,
    description: e.Schema.optionalKey(e.Schema.String),
    events: e.Schema.Array(e.Schema.Struct({ id: name, kind: e.Schema.Literals(["task", "change", "timer", "request", "list"]) })),
    steps: e.Schema.Array(Step),
    lines: e.Schema.Array(Line),
    endStates: e.Schema.Array(name),
  }),
});

export const WorkflowCounts = e.Schema.Struct({
  lines: e.Schema.Array(e.Schema.Struct({ line: name, tasks: e.Schema.Natural })),
  steps: e.Schema.Array(e.Schema.Struct({ step: name, tasks: e.Schema.Natural })),
  ends: e.Schema.Array(e.Schema.Struct({ end: name, tasks: e.Schema.Natural })),
});

const StepRun = e.Schema.Struct({
  step: name,
  status: name,
  startedAt: e.Schema.Finite,
  endedAt: e.Schema.optionalKey(e.Schema.Finite),
  endState: e.Schema.optionalKey(name),
  note: e.Schema.optionalKey(e.Schema.String),
});
export const WorkflowTask = e.Schema.Struct({
  id: TaskId,
  workflow: WorkflowName,
  fields: e.Schema.JsonObject,
  files: e.Schema.Array(e.Schema.Struct({ name, ref: e.Schema.String })),
  places: e.Schema.Array(e.Schema.Struct({ startedBy: name, place: name })),
  endedAs: e.Schema.optionalKey(name),
  stepRuns: e.Schema.Array(StepRun),
});

const RunNote = e.Schema.Struct({ step: name, at: e.Schema.Finite, note: e.Schema.String });
export const WorkflowAnswer = e.Schema.Union([
  e.Schema.TaggedStruct("Workflow", { value: RegisteredWorkflow }),
  e.Schema.TaggedStruct("Counts", { value: WorkflowCounts }),
  e.Schema.TaggedStruct("Tasks", { value: e.Schema.Array(TaskId) }),
  e.Schema.TaggedStruct("Task", { value: WorkflowTask }),
  e.Schema.TaggedStruct("Notes", { value: e.Schema.Array(RunNote) }),
]);
export type WorkflowAnswer = typeof WorkflowAnswer.Type;
