import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { BadPreconditionsError, UsageError } from "@/errors";
import type { Module } from "@/modules";
import type { IWorkflowClient } from "@/modules/daemon-client/workflows";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { TaskId, WorkflowName, type WorkflowRead } from "./workflow-read";

type WorkflowClient = e.Context.Key<Module.daemonClient, IWorkflowClient>;

type Target = { readonly name: string; readonly workflow: string };
type Selection = WorkflowRead | { readonly _tag: "List"; readonly name: string };
const isWorkflowName = e.Schema.is(WorkflowName);
const isTaskId = e.Schema.is(TaskId);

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

const commandFor = (daemon: WorkflowClient, target: Target) => (path: ReadonlyArray<string>, description: string) => ({
  description,
  *run({ args }: { readonly args: ReadonlyArray<string> }) {
    const selected = selectRead(target, [...path, ...args]);
    if (e.Option.isNone(selected)) {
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

export const workflowCommands = ({ name, daemon }: { readonly name: string; readonly daemon: WorkflowClient }) => Cli.choose({
  description: "list installed workflows or choose a workflow to inspect",
  *choices() {
    const client = yield* daemon;
    const listed = yield* e.Effect.result(e.Effect.gen(() => client.listWorkflows(name)));
    return e.Result.isSuccess(listed) && listed.success.every(isWorkflowName) ? [...new Set(["list", ...listed.success])] : ["list"];
  },
  next(workflow) {
    const target = { name, workflow };
    const read = commandFor(daemon, target);
    const taskChoices = function* () {
      const client = yield* daemon;
      const listed = yield* e.Effect.result(e.Effect.gen(() => client.readWorkflow({ _tag: "Tasks", ...target })));
      return e.Result.isSuccess(listed) && listed.success._tag === "Tasks" ? [...new Set(["list", ...listed.success.value])] : ["list"];
    };
    const taskCommands = (task: string) => ({
      get: Cli.command(read(["task", task, "get"], "show task fields, files, places and retained step runs")),
      notes: Cli.command(read(["task", task, "notes"], "show the task's retained step-run notes, oldest first")),
    });
    const commands = {
      get: Cli.command(read(["get"], "show the registered workflow graph and version")),
      counts: Cli.command(read(["counts"], "show task counts by line, step and end state")),
      task: Cli.choose({
        description: "list task IDs or choose a task to inspect",
        choices: taskChoices,
        next(task) {
          if (task === "list") return Cli.command(read(["task", task], "list retained task IDs across the workflow"));
          return taskCommands(task);
        },
      }),
    };
    if (workflow !== "list") return commands;
    return Cli.passThroughCommand({
      ...read([], "list installed workflows, or inspect the workflow named list with get, counts or task"),
      *complete({ typed }) {
        if (!typed.length) return Object.keys(commands).sort();
        if (typed[0] !== "task") return [];
        if (typed.length === 1) return yield* taskChoices();
        if (typed.length === 2 && typed[1] !== "list" && isTaskId(typed[1])) return Object.keys(taskCommands(typed[1]));
        return [];
      },
    });
  },
});
