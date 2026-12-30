import * as e from "effect";
import { fieldValues } from "@/completion-words";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import type { CompletionField, CompletionIndex, WorkflowSummaries } from "@/modules/jive-server/completion";

export type WorkflowSpelling = "workflows" | "workflow";
type WorkflowRequest = { readonly _tag: "List" } | { readonly _tag: "Inspect"; readonly name: string; readonly maybeField: e.Option.Option<string> };

export function parseWorkflowWords(spelling: WorkflowSpelling, args: ReadonlyArray<string>): e.Result.Result<WorkflowRequest, string> {
  const singular = spelling === "workflow";
  if (singular ? args.length === 1 && e.Option.contains(e.Array.head(args), "list") : args.length === 0) return e.Result.succeed({ _tag: "List" });
  const maybeName = e.Array.head(args);
  if (e.Option.isNone(maybeName) || maybeName.value.startsWith("-") || (singular && !e.Option.contains(e.Array.get(args, 1), "get"))) {
    return e.Result.fail(singular ? "Use workflow list or workflow <name> get" : "Give a workflow name before --input");
  }
  const rest = args.slice(singular ? 2 : 1);
  const maybeField = e.Array.get(rest, 1);
  if (
    rest.length !== 0 &&
    (rest.length !== 2 || !e.Option.contains(e.Array.head(rest), "--input") || !e.Option.exists(maybeField, (name) => name !== "" && !name.startsWith("-")))
  ) {
    return e.Result.fail("Use --input <field> to inspect one input");
  }
  return e.Result.succeed({ _tag: "Inspect", name: maybeName.value, maybeField });
}

function publishedWorkflows(index: CompletionIndex) {
  return index.packages.flatMap((pkg) =>
    pkg.kind === "workflow" ? pkg.workflows.map((workflow) => ({ ...workflow, packageName: pkg.name, version: pkg.version })) : [],
  );
}

/** Never substitute a different package's inputs or a newer release's inputs for an installed workflow. */
function resolveWorkflow(name: string, installed: WorkflowSummaries, index: CompletionIndex) {
  const maybeInstalled = e.Array.findFirst(installed, (entry) => entry.name === name);
  const candidates = publishedWorkflows(index).filter((entry) => {
    if (entry.name !== name) return false;
    if (e.Option.isNone(maybeInstalled)) return true;
    return (
      e.Option.contains(e.Option.fromUndefinedOr(maybeInstalled.value.packageName), entry.packageName) &&
      e.Option.contains(e.Option.fromUndefinedOr(maybeInstalled.value.version), entry.version)
    );
  });
  const maybePublished = e.Option.filter(e.Array.head(candidates), () => candidates.length === 1);
  return { maybeInstalled, maybePublished, ambiguous: candidates.length > 1 };
}

export function completeWorkflowWords(
  spelling: WorkflowSpelling,
  typed: ReadonlyArray<string>,
  current: string,
  snapshot: CompletionSnapshot,
): ReadonlyArray<string> {
  const { index, workflows = [] } = snapshot;
  const singular = spelling === "workflow";
  const maybeName = e.Array.head(typed);
  if (e.Option.isNone(maybeName)) {
    const names = new Set(workflows.map(({ name }) => name));
    const byName = e.Array.groupBy(publishedWorkflows(index), (entry) => entry.name);
    for (const [name, matches] of Object.entries(byName)) {
      if (matches.length === 1) names.add(name);
    }
    if (singular) names.add("list");
    return [...names].sort();
  }
  const name = maybeName.value;
  if (singular && name === "list") return [];
  const { maybePublished, maybeInstalled } = resolveWorkflow(name, workflows, index);
  if (singular && typed.length === 1) return e.Option.isSome(maybeInstalled) || e.Option.isSome(maybePublished) ? ["get"] : [];
  if (singular && !e.Option.contains(e.Array.get(typed, 1), "get")) return [];
  if (e.Option.isNone(maybePublished) || maybePublished.value.inputs.length === 0) return [];
  const tail = typed.slice(singular ? 2 : 1);
  if (tail.length === 0) return ["--input"];
  if (tail.length !== 1 || !e.Option.contains(e.Array.head(tail), "--input")) return [];
  const { inputs } = maybePublished.value;
  if (!current.includes("=")) return inputs.map(({ name }) => name).sort();
  return inputs.flatMap((field) => (current.startsWith(field.name + "=") ? fieldValues(field).map((value) => `${field.name}=${value}`) : []));
}

const fieldDescription = ({ name, input }: CompletionField) => {
  const type = input._tag === "Choice" ? input.options.join(" | ") : { FreeText: "text", Json: "JSON", Boolean: "boolean", Number: "number" }[input._tag];
  return `  ${name}  ${type}`;
};

export function workflowDescription(
  request: Extract<WorkflowRequest, { readonly _tag: "Inspect" }>,
  installed: WorkflowSummaries,
  index: CompletionIndex,
): e.Result.Result<string, string> {
  const { name, maybeField } = request;
  const { maybeInstalled, maybePublished, ambiguous } = resolveWorkflow(name, installed, index);
  if (e.Option.isNone(maybeInstalled) && e.Option.isNone(maybePublished)) {
    return e.Result.fail(ambiguous ? `More than one public package declares "${name}"` : `"${name}" is neither installed nor in the local package index`);
  }
  const status = e.Option.isSome(maybeInstalled) ? "installed" : "not installed";
  const heading = `${name} (${status})`;
  if (e.Option.isNone(maybePublished)) {
    const reason = ambiguous ? "Several packages declare this workflow" : "The local index has no matching workflow version";
    return e.Option.isSome(maybeField) ? e.Result.fail(reason) : e.Result.succeed(`${heading}\nInputs unavailable. ${reason}.`);
  }
  const { inputs, packageName, version } = maybePublished.value;
  const title = `${heading}\n${packageName}@${version}`;
  if (e.Option.isNone(maybeField)) {
    const details = inputs.length === 0 ? "No indexed inputs" : ["Inputs", ...inputs.map(fieldDescription)].join("\n");
    return e.Result.succeed(`${title}\n${details}`);
  }
  const pair = maybeField.value;
  const equals = pair.indexOf("=");
  const key = equals < 0 ? pair : pair.slice(0, equals);
  const maybeInput = e.Array.findFirst(inputs, (field) => field.name === key);
  if (e.Option.isNone(maybeInput)) return e.Result.fail(`"${name}" has no indexed input named "${key}"`);
  const field = maybeInput.value;
  if (equals === -1) return e.Result.succeed(`${title}\nInputs\n${fieldDescription(field)}`);
  const options = fieldValues(field);
  if (options.length === 0) return e.Result.fail(`"${key}" has no fixed choices. Use --input ${key} to see its type`);
  const value = pair.slice(equals + 1);
  if (!options.includes(value)) return e.Result.fail(`Choose one of the following values for "${key}": ${options.join(", ")}`);
  return e.Result.succeed(`${title}\n${key} accepts ${value}`);
}
