import * as e from "effect";
import { WordReader, readFlagWord } from "@/command-words";
import { completeAssignments, safeWords } from "@/completion-words";
import { TOOL_NAME } from "@/constants";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { takeFlagValue } from "@/modules/org-connectors/schema-args";
import { completeWorkflowWords, parseWorkflowWords, type WorkflowSpelling } from "@/workflow-words";

export type WorkflowTaskRequest = e.Data.TaggedEnum<{
  Counts: { name: string };
  ListTasks: { name: string };
  CreateTask: { name: string; fields: e.Schema.JsonObject; maybeEvent: e.Option.Option<string> };
  GetTask: { name: string; task: string };
  TaskNotes: { name: string; task: string };
  MoveTask: { name: string; task: string; step: string };
}>;

export type WorkflowCommand = e.Result.Result.Success<ReturnType<typeof parseWorkflowWords>> | WorkflowTaskRequest;

const createUsage = "task create --fields <json> [--event <event>]";
const moveUsage = "task <task-id> move-to <step>";

/** Additional help for the singular spelling, once the task commands have handlers. */
export function workflowTaskHelp(organization: string): string {
  const prefix = `${TOOL_NAME} org ${organization} workflow <workflow>`;
  return [
    "For an installed workflow",
    `  ${prefix} counts  Show task counts`,
    `  ${prefix} task list  List tasks`,
    `  ${prefix} ${createUsage}  Create a task from a JSON object`,
    `  ${prefix} task <task-id> get  Show a task`,
    `  ${prefix} task <task-id> notes  Read task notes`,
    `  ${prefix} ${moveUsage}  Set the next step`,
    "You cannot move a task while a step is running.",
    "Steps with several incoming queues receive moved tasks in a separate manual-entry queue.",
  ].join("\n");
}

const isOperand = (value: string) => value.trim().length > 0 && !value.trimStart().startsWith("-");
const decodeFields = e.Schema.decodeUnknownResult(e.Schema.fromJsonString(e.Schema.JsonObject));

interface CreateFlags {
  readonly maybeFields: e.Option.Option<e.Schema.JsonObject>;
  readonly maybeEvent: e.Option.Option<string>;
}

/** A partial set of flags is useful to Tab. Only execution requires the fields. */
function readCreateFlags(args: ReadonlyArray<string>): e.Result.Result<CreateFlags, string> {
  const words = new WordReader(args);
  let maybeFields = e.Option.none<e.Schema.JsonObject>();
  let maybeEvent = e.Option.none<string>();
  for (const word of words.remaining()) {
    if (!word.startsWith("--")) return e.Result.fail(`Use ${createUsage}`);
    const flag = readFlagWord(word);
    if (flag.name !== "fields" && flag.name !== "event") return e.Result.fail(`Use ${createUsage}`);
    const maybeValue = e.Option.filter(takeFlagValue(words, flag), isOperand);
    if (e.Option.isNone(maybeValue)) return e.Result.fail(`Give a value after --${flag.name}`);
    if (flag.name === "event") {
      if (e.Option.isSome(maybeEvent)) return e.Result.fail("Give --event only once");
      maybeEvent = maybeValue;
    } else {
      if (e.Option.isSome(maybeFields)) return e.Result.fail("Give --fields only once");
      const decoded = decodeFields(maybeValue.value);
      if (e.Result.isFailure(decoded)) return e.Result.fail("Give --fields a valid JSON object");
      maybeFields = e.Option.some(decoded.success);
    }
  }
  return e.Result.succeed({ maybeFields, maybeEvent });
}

export function parseWorkflowCommand(input: {
  readonly spelling: WorkflowSpelling;
  readonly args: ReadonlyArray<string>;
}): e.Result.Result<WorkflowCommand, string> {
  const { spelling, args } = input;
  const maybeOperation = e.Array.get(args, 1);
  if (spelling === "workflows" || (!e.Option.contains(maybeOperation, "counts") && !e.Option.contains(maybeOperation, "task"))) {
    return parseWorkflowWords(spelling, args);
  }
  const maybeName = e.Option.filter(e.Array.head(args), isOperand);
  if (e.Option.isNone(maybeName)) return e.Result.fail("Give a workflow name after workflow");
  const name = maybeName.value;
  if (e.Option.contains(maybeOperation, "counts")) {
    if (args.length !== 2) return e.Result.fail("Use workflow <workflow> counts");
    return e.Result.succeed({ _tag: "Counts", name });
  }
  const maybeTarget = e.Option.filter(e.Array.get(args, 2), isOperand);
  if (e.Option.isNone(maybeTarget)) return e.Result.fail("Give list, create or a task ID after task");
  const task = maybeTarget.value;
  if (task === "list") {
    if (args.length !== 3) return e.Result.fail("Use workflow <workflow> task list");
    return e.Result.succeed({ _tag: "ListTasks", name });
  }
  if (task === "create") {
    const flags = readCreateFlags(args.slice(3));
    if (e.Result.isFailure(flags)) return e.Result.fail(flags.failure);
    const { maybeFields, maybeEvent } = flags.success;
    if (e.Option.isNone(maybeFields)) return e.Result.fail(`Use ${createUsage}`);
    return e.Result.succeed({ _tag: "CreateTask", name, fields: maybeFields.value, maybeEvent });
  }
  const maybeVerb = e.Array.get(args, 3);
  if (args.length === 4 && e.Option.contains(maybeVerb, "get")) return e.Result.succeed({ _tag: "GetTask", name, task });
  if (args.length === 4 && e.Option.contains(maybeVerb, "notes")) return e.Result.succeed({ _tag: "TaskNotes", name, task });
  if (e.Option.contains(maybeVerb, "move-to")) {
    const maybeStep = e.Option.filter(e.Array.get(args, 4), isOperand);
    if (args.length !== 5 || e.Option.isNone(maybeStep)) return e.Result.fail(`Use ${moveUsage}`);
    return e.Result.succeed({ _tag: "MoveTask", name, task, step: maybeStep.value });
  }
  return e.Result.fail("Give get, notes or move-to <step> after the task ID");
}

interface WorkflowCompletion {
  readonly organization: string;
  readonly spelling: WorkflowSpelling;
  readonly snapshot: CompletionSnapshot;
  readonly typed: ReadonlyArray<string>;
  readonly current: string;
}

export function completeWorkflowCommand(input: WorkflowCompletion): ReadonlyArray<string> {
  const { organization, snapshot, spelling } = input;
  if (!snapshot.organizations.includes(organization)) return [];
  const candidates = completeAssignments(input, ({ typed, current }) => {
    const inspect = completeWorkflowWords(spelling, typed, current, snapshot);
    const maybeName = e.Array.head(typed);
    const { workflows = [] } = snapshot;
    if (spelling !== "workflow" || e.Option.isNone(maybeName) || maybeName.value === "list") return inspect;
    if (!workflows.some(({ name }) => name === maybeName.value)) return inspect;
    if (typed.length === 1) return [...inspect, "counts", "task"];
    if (!e.Option.contains(e.Array.get(typed, 1), "task")) return inspect;
    if (typed.length === 2) return ["list", "create"];
    const maybeTarget = e.Option.filter(e.Array.get(typed, 2), isOperand);
    if (e.Option.isNone(maybeTarget) || maybeTarget.value === "list") return [];
    if (maybeTarget.value !== "create") return typed.length === 3 ? ["get", "notes", "move-to"] : [];
    const flags = readCreateFlags(typed.slice(3));
    if (e.Result.isFailure(flags)) return [];
    const options: Array<string> = [];
    if (e.Option.isNone(flags.success.maybeFields)) options.push("--fields");
    if (e.Option.isNone(flags.success.maybeEvent)) options.push("--event");
    return options;
  });
  return safeWords(candidates);
}
