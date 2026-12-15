import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { BadPreconditionsError, UsageError } from "@/errors";
import { ActiveTaskRun, WorkflowWord, type OperatorFailure } from "@/modules/jive-server/operator-protocol";
import { MemberOrganizationName } from "./repository";
import { TaskId, WorkflowName } from "./workflow-read";

export type TaskWrite = e.Data.TaggedEnum<{
  Create: { readonly workflow: string; readonly fields: e.Schema.JsonObject; readonly event?: string };
  MoveTo: { readonly workflow: string; readonly task: string; readonly step: string };
}>;

/**
 * Proposal only. A trusted peer must select the deployment from the current sign-in, require a live
 * organization decision on every write and screen replies for credentials. Never retry a lost response.
 * Creation returns the public task ID. A confirmed move returns null. Only a refused move can name a running step.
 */
export interface IWorkflowTaskWriter {
  /** Discovery only. Execution must always recheck the exact mounted action and current authorization. */
  supports?(input: { readonly name: string; readonly command: TaskWrite["_tag"] }): EffectGen<boolean>;
  write(input: { readonly name: string; readonly request: TaskWrite }): EffectGen<string | null, OperatorFailure>;
}

const validOrganization = e.Schema.is(MemberOrganizationName.check(e.Schema.isTrimmed()));
const validWorkflow = e.Schema.is(WorkflowName);
const validTask = e.Schema.is(TaskId);
export const validWorkflowWord = e.Schema.is(WorkflowWord);
const activeRun = e.Schema.decodeUnknownOption(ActiveTaskRun, { onExcessProperty: "error" });
const fieldsFromJson = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.JsonObject));

// The workflow named "list" passes all its words through. Give both paths the same strict flag grammar.
function taskRequest({ workflow, words }: {
  readonly workflow: string;
  readonly words: ReadonlyArray<string>;
}): e.Option.Option<TaskWrite> {
  const [verb, task, action, step] = words;
  if (!validWorkflow(workflow) || verb !== "task") return e.Option.none();
  if (action === "move-to") {
    if (words.length !== 4 || !validTask(task) || task.startsWith("-") || task === "list" || task === "create" || !validWorkflowWord(step)) return e.Option.none();
    return e.Option.some({ _tag: "MoveTo", workflow, task, step });
  }
  if (task !== "create") return e.Option.none();
  const flags = new Map<string, string>();
  for (let i = 2; i < words.length; i++) {
    const word = words[i]!;
    const equals = word.indexOf("=");
    const key = equals === -1 ? word : word.slice(0, equals);
    if ((key !== "--fields" && key !== "--event") || flags.has(key)) return e.Option.none();
    const value = equals === -1 ? words[++i] : word.slice(equals + 1);
    if (!value || value.startsWith("-")) return e.Option.none();
    flags.set(key, value);
  }
  const maybeFields = fieldsFromJson(flags.get("--fields"));
  const event = flags.get("--event");
  if (e.Option.isNone(maybeFields) || (event !== undefined && !validWorkflowWord(event))) return e.Option.none();
  return e.Option.some({ _tag: "Create", workflow, fields: maybeFields.value, ...(event === undefined ? {} : { event }) });
}

export function* writeTask(input: {
  readonly name: string;
  readonly workflow: string;
  readonly words: ReadonlyArray<string>;
  readonly writer: IWorkflowTaskWriter;
}) {
  const maybeRequest = taskRequest(input);
  if (!validOrganization(input.name) || e.Option.isNone(maybeRequest)) {
    return yield* new UsageError({
      command: ["org"],
      problems: ["Use task create --fields <json-object> [--event <event>] or task <id> move-to <step>."],
    });
  }
  const request = maybeRequest.value;
  const result = yield* e.Effect.result(e.Effect.gen(() => input.writer.write({ name: input.name, request })));
  if (e.Result.isFailure(result)) {
    if (result.failure === "unsupported") return yield* new BadPreconditionsError({
      cause: "This organization deployment does not support the requested task change.",
      fix: "Check the organization's deployed workflow actions",
    });
    if (request._tag === "MoveTo") {
      const active = activeRun(result.failure);
      if (e.Option.isSome(active)) return yield* new BadPreconditionsError({
        cause: `The task was not moved. The active run is at step “${active.value.step}”.`,
        fix: "Wait for the run to finish before requesting a move",
      });
      if (result.failure === "ambiguous") return yield* new BadPreconditionsError({
        cause: "This deployment could not choose a queue for the destination step.",
        fix: "Check whether the deployed workflow supports manual entry at this step",
      });
    }
    if (result.failure === "refused") return yield* new BadPreconditionsError({
      cause: "The organization refused this task operation.", fix: "Check your access and the workflow's current state",
    });
  }
  if (e.Result.isSuccess(result)) {
    if (request._tag === "MoveTo" && result.success === null) return;
    if (request._tag === "Create" && validTask(result.success)) {
      const stdio = yield* e.Stdio.Stdio;
      return yield* e.Stream.run(e.Stream.make(result.success + "\n"), stdio.stdout());
    }
  }
  return yield* new BadPreconditionsError({
    cause: "Jive could not confirm the task change.", fix: "Inspect the workflow's tasks before trying again",
  });
}
