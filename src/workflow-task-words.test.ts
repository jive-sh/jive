import { expect, test } from "bun:test";
import * as e from "effect";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { completeWorkflowCommand, parseWorkflowCommand, workflowTaskHelp } from "@/workflow-task-words";
import { parseWorkflowWords, type WorkflowSpelling } from "@/workflow-words";

const parse = (...args: ReadonlyArray<string>) => parseWorkflowCommand({ spelling: "workflow", args: ["release", ...args] });

test.each([
  { words: ["counts"], expected: { _tag: "Counts" } },
  { words: ["task", "list"], expected: { _tag: "ListTasks" } },
  { words: ["task", "abc", "get"], expected: { _tag: "GetTask", task: "abc" } },
  { words: ["task", "abc", "notes"], expected: { _tag: "TaskNotes", task: "abc" } },
  { words: ["task", "abc", "move-to", "review"], expected: { _tag: "MoveTask", task: "abc", step: "review" } },
])("reads $words without choosing a queue or interpreting IDs", ({ words, expected }) => {
  expect(parse(...words)).toEqual(e.Result.succeed({ ...expected, name: "release" }));
});

test("create keeps JSON values nested under fields and leaves event selection to the workflow", () => {
  const fields = { name: "a=b", extra: [true, 3, { event: "nested" }], sessionToken: "data" };
  const json = JSON.stringify(fields);
  const request = { _tag: "CreateTask" as const, name: "release", fields };
  expect(parse("task", "create", "--fields", json)).toEqual(e.Result.succeed({ ...request, maybeEvent: e.Option.none() }));
  const withEvent = e.Result.succeed({ ...request, maybeEvent: e.Option.some("arrived") });
  expect(parse("task", "create", "--fields", json, "--event", "arrived")).toEqual(withEvent);
  expect(parse("task", "create", "--event=arrived", `--fields=${json}`)).toEqual(withEvent);
});

test.each([
  { words: ["counts", "extra"] },
  { words: ["counts", "--input", "region"] },
  { words: ["task"] },
  { words: ["task", "list", "extra"] },
  { words: ["task", "create"] },
  { words: ["task", "create", "--event", "start"] },
  { words: ["task", "create", "--fields"] },
  { words: ["task", "create", "--fields", "--event", "start"] },
  { words: ["task", "create", "--fields", "{}", "--event="] },
  { words: ["task", "create", "--fields", "{}", "--event", "   "] },
  { words: ["task", "create", "--fields={}", "--fields", "{}"] },
  { words: ["task", "create", "--event", "a", "--fields={}", "--event=b"] },
  { words: ["task", "create", "--fields", "{}", "--session", "secret"] },
  { words: ["task", "create", "--fields", "{}", "extra"] },
  { words: ["task", "", "notes"] },
  { words: ["task", "--id", "get"] },
  { words: ["task", "abc"] },
  { words: ["task", "abc", "get", "extra"] },
  { words: ["task", "abc", "notes", "--event", "start"] },
  { words: ["task", "abc", "move-to"] },
  { words: ["task", "abc", "move-to", " "] },
  { words: ["task", "abc", "move-to", "--force"] },
  { words: ["task", "abc", "move-to", "review", "--queue", "first"] },
])("refuses incomplete or surplus arguments in $words", ({ words }) => {
  expect(e.Result.isFailure(parse(...words))).toBe(true);
});

const invalidFields = ["{secret", "[]", "null", "1", "true", '"text"'].map((json) => ({ json }));
test.each(invalidFields)("rejects $json without echoing fields", ({ json }) => {
  expect(parse("task", "create", "--fields", json)).toEqual(e.Result.fail("Give --fields a valid JSON object"));
});

test("only singular workflow accepts task operations and a workflow name is required", () => {
  for (const name of ["", " ", "--other"]) {
    expect(e.Result.isFailure(parseWorkflowCommand({ spelling: "workflow", args: [name, "counts"] }))).toBe(true);
  }
  const requests = [{ args: ["release", "counts"] }, { args: ["release", "task", "list"] }];
  for (const { args } of requests) {
    expect(e.Result.isFailure(parseWorkflowCommand({ spelling: "workflows", args }))).toBe(true);
  }
});

test("list, inspection and --input retain both spellings", () => {
  const unchanged = (spelling: WorkflowSpelling, args: ReadonlyArray<string>) => {
    expect(parseWorkflowCommand({ spelling, args })).toEqual(parseWorkflowWords(spelling, args));
  };
  unchanged("workflow", ["list"]);
  unchanged("workflows", []);
  unchanged("workflow", ["release", "get"]);
  unchanged("workflows", ["release"]);
  unchanged("workflow", ["release", "get", "--input", "region=eu"]);
  unchanged("workflows", ["release", "--input", "region=eu"]);
});

test("task help shows the organization, exact arguments and the running-step restriction", () => {
  const help = workflowTaskHelp("acme");
  const prefix = "  jive org acme workflow <workflow> ";
  const commands = help
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).replace(/ {2}.*/, ""));
  expect(commands).toEqual([
    "counts",
    "task list",
    "task create --fields <json> [--event <event>]",
    "task <task-id> get",
    "task <task-id> notes",
    "task <task-id> move-to <step>",
  ]);
  expect(help).toContain("You cannot move a task while a step is running.");
  expect(help).toContain("separate manual-entry queue");
});

const snapshot: CompletionSnapshot = {
  organizations: ["acme"],
  workflows: [{ name: "release", packageName: "jive-agentic-workflow-preview", version: "0.8.0" }],
  index: {
    format: 1,
    packages: [
      {
        kind: "workflow",
        name: "jive-agentic-workflow-preview",
        version: "1.0.0",
        workflows: [
          { name: "preview", inputs: [{ name: "region", input: { _tag: "Choice", options: ["eu", "us"] } }] },
          { name: "release", inputs: [{ name: "newField", input: { _tag: "Boolean" } }] },
        ],
      },
    ],
  },
};
const tab = (...typed: ReadonlyArray<string>) => completeWorkflowCommand({ organization: "acme", snapshot, spelling: "workflow", typed, current: "" });

test("Tab offers task verbs only for cached installations and never guesses task IDs, steps or events", () => {
  expect(tab()).toEqual(["list", "preview", "release"]);
  expect(tab("list")).toEqual([]);
  expect(tab("preview")).toEqual(["get"]);
  expect(tab("preview", "task")).toEqual([]);
  expect(tab("unknown", "task")).toEqual([]);
  expect(tab("release")).toEqual(["get", "counts", "task"]);
  expect(tab("release", "counts")).toEqual([]);
  expect(tab("release", "get", "--input")).toEqual([]);
  expect(tab("release", "task")).toEqual(["list", "create"]);
  expect(tab("release", "task", "list")).toEqual([]);
  expect(tab("release", "task", "abc")).toEqual(["get", "notes", "move-to"]);
  expect(tab("release", "task", "abc", "move-to")).toEqual([]);
  expect(tab("release", "task", "abc", "notes")).toEqual([]);
  expect(tab("release", "task", "--bad")).toEqual([]);
  expect(completeWorkflowCommand({ organization: "elsewhere", snapshot, spelling: "workflow", typed: ["release"], current: "" })).toEqual([]);
  expect(completeWorkflowCommand({ organization: "acme", snapshot, spelling: "workflows", typed: ["release"], current: "" })).toEqual([]);
});

test("Tab preserves Bash assignment candidates before the CLI filters by prefix", () => {
  const input = { organization: "acme", snapshot, current: "" };
  expect(completeWorkflowCommand({ ...input, spelling: "workflow", typed: ["preview", "get", "--input", "region", "="] })).toEqual(["eu", "us"]);
  expect(completeWorkflowCommand({ ...input, spelling: "workflows", typed: ["preview", "--input", "region", "="] })).toEqual(["eu", "us"]);
});

test("Tab offers unused create flags only after complete, valid values", () => {
  const create = (...words: ReadonlyArray<string>) => tab("release", "task", "create", ...words);
  expect(create()).toEqual(["--fields", "--event"]);
  expect(create("--fields")).toEqual([]);
  expect(create("--event")).toEqual([]);
  expect(create("--fields", "{}")).toEqual(["--event"]);
  expect(create("--fields", "=", "{}")).toEqual(["--event"]);
  expect(create("--event=start")).toEqual(["--fields"]);
  expect(create("--event", "start", "--fields={}")).toEqual([]);
  expect(create("--fields", "[1]")).toEqual([]);
  expect(create("--other")).toEqual([]);
  expect(create("--event=a", "--event=b")).toEqual([]);
});
