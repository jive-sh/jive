import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { version } from "../../../package.json";
import { TOOL_NAME } from "@/constants";
import { BadPreconditionsError, UsageError } from "@/errors";
import type { Module } from "@/modules";
import type { IWorkflowClient } from "@/modules/daemon-client/workflows";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { TaskId, WorkflowName, type WorkflowRead } from "./workflow-read";
import { validWorkflowWord, writeTask, type IWorkflowTaskWriter } from "./workflow-task-write";

type WorkflowClient = e.Context.Key<Module.daemonClient, IWorkflowClient>;

type Target = { readonly name: string; readonly workflow: string };
type Selection = WorkflowRead | { readonly _tag: "List"; readonly name: string };
const isWorkflowName = e.Schema.is(WorkflowName);
const isTaskId = e.Schema.is(TaskId);

// Cli.choose also lists choices for help. Only Tab on a value needs live task IDs or support probes.
const completingChoice = e.Effect.gen(function* () {
  const args = yield* (yield* e.Stdio.Stdio).args;
  return args[0] === "--compgen" && !args.at(-1)?.startsWith("-");
});

// "list" selects the directory only at the end of the command. A workflow can itself be called "list".
function selectRead(target: Target, words: ReadonlyArray<string>): e.Option.Option<Selection> {
  const [verb, task, action] = words;
  if (!target.name.trim() || !isWorkflowName(target.workflow)) return e.Option.none();
  if (!words.length && target.workflow === "list") return e.Option.some({ _tag: "List", name: target.name });
  if (words.length === 1 && verb === "get") return e.Option.some({ _tag: "Workflow", ...target });
  if (words.length === 1 && verb === "counts") return e.Option.some({ _tag: "Counts", ...target });
  if (verb !== "task" || !isTaskId(task)) return e.Option.none();
  if (words.length === 2 && task === "list") return e.Option.some({ _tag: "Tasks", ...target });
  if (words.length === 3 && action === "get") return e.Option.some({ _tag: "Task", ...target, task });
  if (words.length === 3 && action === "notes") return e.Option.some({ _tag: "Notes", ...target, task });
  return e.Option.none();
}

const commandFor = ({ daemon, target, maybeWriter }: {
  readonly daemon: WorkflowClient;
  readonly target: Target;
  readonly maybeWriter: e.Option.Option<IWorkflowTaskWriter>;
}) => (path: ReadonlyArray<string>, description: string) => ({
  description,
  *run({ args }: { readonly args: ReadonlyArray<string> }) {
    const words = [...path, ...args];
    const selected = selectRead(target, words);
    if (e.Option.isNone(selected)) {
      if (e.Option.isSome(maybeWriter) && words[0] === "task" && (words[1] === "create" || words[2] === "move-to")) {
        return yield* writeTask({ ...target, words, writer: maybeWriter.value });
      }
      const command = ["org", target.name, "workflow", target.workflow, ...path];
      return yield* new UsageError({ command, problems: ["Give each name and ID as one nonempty argument and omit trailing arguments."] });
    }
    const read = selected.value;
    const client = yield* daemon;
    const result = yield* e.Effect.result(e.Effect.gen(function* () {
      if (read._tag === "List") return yield* client.listWorkflows(read.name);
      const answer = yield* client.readWorkflow(read);
      return answer._tag === "Tasks" ? answer.value : [JSON.stringify(answer.value)];
    }));
    if (e.Result.isFailure(result)) {
      const error = result.failure;
      return yield* new BadPreconditionsError(error._tag === "DaemonRefused"
        ? { cause: error.message, fix: "Check your sign-in, the organization and its deployed workflow queries" }
        : daemonProblem(error));
    }
    if (read._tag === "List" && !result.success.every(isWorkflowName)) {
      return yield* new BadPreconditionsError({ cause: "The daemon returned an invalid workflow name.", fix: "Check the organization's installed workflows" });
    }
    const stdio = yield* e.Stdio.Stdio;
    yield* e.Stream.run(e.Stream.fromIterable(result.success.map((line) => `${line}\n`)), stdio.stdout());
  },
});

export const workflowCommands = ({ name, daemon, maybeWriter = e.Option.none<IWorkflowTaskWriter>() }: {
  readonly name: string;
  readonly daemon: WorkflowClient;
  readonly maybeWriter?: e.Option.Option<IWorkflowTaskWriter>;
}) => Cli.choose({
  description: "list installed workflows or choose a workflow to inspect",
  *choices() {
    const client = yield* daemon;
    const listed = yield* e.Effect.result(e.Effect.gen(() => client.listWorkflows(name)));
    return e.Result.isSuccess(listed) && listed.success.every(isWorkflowName) ? [...new Set(["list", ...listed.success])] : ["list"];
  },
  next(workflow) {
    const target = { name, workflow };
    const read = commandFor({ daemon, target, maybeWriter });
    const writes = e.Option.isSome(maybeWriter);
    const supports = e.Option.isSome(maybeWriter) ? maybeWriter.value.supports?.bind(maybeWriter.value) : undefined;
    function* available(command: "Create" | "MoveTo") {
      return supports ? yield* supports({ name, command }) : writes;
    }
    function* taskActions() {
      return (yield* completingChoice) && (yield* available("MoveTo")) ? ["get", "move-to", "notes"] : ["get", "notes"];
    }
    const taskChoices = function* () {
      const discover = yield* completingChoice;
      const create = discover ? yield* available("Create") : writes && !supports;
      const base = create ? ["list", "create"] : ["list"];
      if (!discover) return base;
      const client = yield* daemon;
      const listed = yield* e.Effect.result(e.Effect.gen(() => client.readWorkflow({ _tag: "Tasks", ...target })));
      return e.Result.isSuccess(listed) && listed.success._tag === "Tasks" ? [...new Set([...base, ...listed.success.value])] : base;
    };
    function* graphChoices(kind: "event" | "step") {
      if (kind === "step" && !(yield* available("MoveTo"))) return [];
      const client = yield* daemon;
      const answer = yield* e.Effect.result(e.Effect.gen(() => client.readWorkflow({ _tag: "Workflow", ...target })));
      if (e.Result.isFailure(answer) || answer.success._tag !== "Workflow") return [];
      const { graph } = answer.success.value;
      if (graph.name !== workflow) return [];
      const entries = kind === "step" ? graph.steps : graph.events.filter(({ kind }) => kind === "task" || kind === "request");
      return entries.map(({ id }) => id).filter(validWorkflowWord);
    }
    function* createChoices(typed: ReadonlyArray<string>) {
      if (typed.at(-1) === "--fields" || !(yield* available("Create"))) return [];
      if (typed.at(-1) === "--event") return yield* graphChoices("event");
      return ["--fields", "--event"].filter((flag) => !typed.some((word) => word === flag || word.startsWith(flag + "=")));
    }
    const taskCommands = (task: string) => {
      const reads = {
        get: Cli.command(read(["task", task, "get"], "show task fields, files, places and retained step runs")),
        notes: Cli.command(read(["task", task, "notes"], "show the task's retained step-run notes, oldest first")),
      };
      if (!writes) return reads;
      const move = Cli.passThroughCommand({
        ...read(["task", task, "move-to"],
          "Move this task to <step> without replaying its event. Choose the step even if it has several incoming queues. " +
          "If a run is active, Jive shows the running step and leaves the task untouched."),
        *complete({ typed }) { return typed.length ? [] : yield* graphChoices("step"); },
      });
      if (!supports) return { ...reads, "move-to": move };
      return Cli.choose({
        description: "inspect a task or request a move",
        choices: taskActions,
        next(action) {
          if (action === "get" || action === "notes") return reads[action];
          if (action === "move-to") return move;
          return Cli.command({
            description: "choose a task operation",
            *run() {
              return yield* new UsageError({ command: ["org", name, "workflow", workflow, "task", task], problems: ["Unknown task operation."] });
            },
          });
        },
      });
    };
    const commands = {
      get: Cli.command(read(["get"], "show the registered workflow graph and version")),
      counts: Cli.command(read(["counts"], "show task counts by line, step and end state")),
      task: Cli.choose({
        description: writes ? "list, create, inspect or move a task" : "list task IDs or choose a task to inspect",
        choices: taskChoices,
        next(task) {
          if (task === "list") return Cli.command(read(["task", task], "list retained task IDs across the workflow"));
          if (writes && task === "create") return Cli.passThroughCommand({
            ...read(["task", task], "create a task with --fields <json-object> and optional --event <event>"),
            *complete({ typed }) { return yield* createChoices(typed); },
          });
          return taskCommands(task);
        },
      }),
    };
    if (workflow !== "list") return commands;
    const directory = read([], "list installed workflows, or inspect the workflow named list with get, counts or task");
    // Keep the workflow name inside the tree so root-only flags cannot run after it.
    const nested = Cli.make([TOOL_NAME, "org", name, "workflow"].join(" "), { list: commands });
    const runNested = (args: ReadonlyArray<string>) => e.pipe(
      Cli.run(nested, { version }),
      e.Effect.updateService(e.Stdio.Stdio, stdio => e.Stdio.make({ ...stdio, args: e.Effect.succeed(args) })),
    );
    return Cli.passThroughCommand({
      description: directory.description,
      *run({ args }) {
        if (!args.length) return yield* directory.run({ args });
        return yield* runNested([workflow, ...args]);
      },
      *complete({ typed, current }) {
        // Cli.run writes the filtered candidates with their descriptions directly to stdout.
        yield* runNested(["--compgen", workflow, ...typed, current]);
        return [];
      },
    });
  },
});
