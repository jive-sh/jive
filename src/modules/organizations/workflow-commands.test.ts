import { expect, test } from "bun:test";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import { workflowCommands } from "./workflow-commands";
import type { WorkflowRead } from "./workflow-read";
import type { IWorkflowTaskWriter } from "./workflow-task-write";

const name = "studio";

async function run(input: { words: readonly string[]; complete?: boolean; names?: readonly string[]; deny?: boolean; writer?: IWorkflowTaskWriter }) {
  const stdout: string[] = [];
  const listings: string[] = [];
  const reads: WorkflowRead[] = [];
  const workflow = workflowCommands({ name, daemon: modules.daemonClient, maybeWriter: e.Option.fromUndefinedOr(input.writer) });
  const cli = Cli.make("jive", { org: { studio: { workflow } } });
  const args = [...(input.complete ? ["--compgen"] : []), "org", name, "workflow", ...input.words];
  const result = await e.Effect.runPromise(e.pipe(
    Cli.run(cli, { version: "0.0.0-test" }),
    e.Effect.provide(DaemonClientImpl.mockLayer({
      *listWorkflows(organization) {
        listings.push(organization);
        return input.names ?? ["list", "release"];
      },
      *readWorkflow(read) {
        reads.push(read);
        if (input.deny) return yield* new DaemonRefused({ message: "access denied" });
        if (read._tag === "Tasks") return { _tag: "Tasks", value: ["t1", "t2"] };
        if (read._tag === "Notes") return { _tag: "Notes", value: [] };
        return yield* new DaemonRefused({ message: "unexpected read" });
      },
    })),
    e.Effect.provide(e.Stdio.layerTest({
      args: e.Effect.succeed(args),
      stdout: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => { stdout.push(String(chunk)); })),
    })),
    e.Effect.result,
  ));
  return { result, stdout: stdout.join(""), reads, listings };
}

test("list alone lists workflows and a further word selects the workflow named list", async () => {
  const directory = await run({ words: ["list"] });
  expect(directory.stdout).toBe("list\nrelease\n");
  expect(directory.listings).toEqual([name]);
  expect(directory.reads).toEqual([]);
  expect((await run({ words: ["list", "task", "list"] })).stdout).toBe("t1\nt2\n");
  const notes = await run({ words: ["list", "task", "t1", "notes"] });
  expect(notes.stdout).toBe("[]\n");
  expect(notes.reads).toEqual([{ _tag: "Notes", name, workflow: "list", task: "t1" }]);
});

test("standalone list help stays local and the end of flags stops nested help", async () => {
  const help = await run({ words: ["list", "--help"] });
  expect(help.stdout).toContain("list installed workflows, or inspect the workflow named list");
  expect(help.listings).toEqual([]);
  expect(help.reads).toEqual([]);
  const literal = await run({ words: ["list", "get", "--", "--help"] });
  expect(e.Result.isFailure(literal.result)).toBe(true);
  expect(literal.stdout).toBe("");
  expect(literal.listings).toEqual([]);
  expect(literal.reads).toEqual([]);
});

test.each([
  { path: ["get"] },
  { path: ["counts"] },
  { path: ["task"] },
  { path: ["task", "list"] },
  { path: ["task", "t1"] },
  { path: ["task", "t1", "get"] },
  { path: ["task", "t1", "notes"] },
])("help for list $path matches ordinary workflow help without discovery", async ({ path }) => {
  for (const flag of ["--help", "-h"]) {
    const ordinary = await run({ words: ["release", ...path, flag] });
    const namedList = await run({ words: ["list", ...path, flag] });
    expect(ordinary.stdout).toStartWith(["Usage: jive org studio workflow release", ...path].join(" "));
    expect(namedList.stdout).toBe(ordinary.stdout.replace("workflow release", "workflow list"));
    for (const answer of [ordinary, namedList]) {
      expect(e.Result.isSuccess(answer.result)).toBe(true);
      expect(answer.listings).toEqual([]);
      expect(answer.reads).toEqual([]);
    }
  }
});

test("help for the workflow named list never probes or writes tasks", async () => {
  const calls: string[] = [];
  const writer: IWorkflowTaskWriter = {
    *supports({ command }) { calls.push(command); return true; },
    *write({ request }) { calls.push(request._tag); return null; },
  };
  for (const { path, flag } of [
    { path: ["task"], flag: "--help" },
    { path: ["task", "create"], flag: "-h" },
    { path: ["task", "t1"], flag: "-h" },
    { path: ["task", "t1", "move-to"], flag: "--help" },
  ]) {
    const answer = await run({ words: ["list", ...path, flag], writer });
    expect(e.Result.isSuccess(answer.result)).toBe(true);
    expect(answer.stdout).toStartWith(["Usage: jive org studio workflow list", ...path].join(" "));
    expect(answer.listings).toEqual([]);
    expect(answer.reads).toEqual([]);
    expect(calls).toEqual([]);
  }
});

test.each([
  { words: ["-"], expected: "--help\n-h\n" },
  { words: ["get", "--h"], expected: "--help\tShow this help\n" },
  { words: ["counts", "-"], expected: "--help\tShow this help\n" },
  { words: ["task", "--h"], expected: "" },
  { words: ["task", "list", "--"], expected: "--help\tShow this help\n" },
  { words: ["task", "t1", "-h"], expected: "-h\n" },
  { words: ["task", "t1", "get", "-h"], expected: "" },
  { words: ["task", "t1", "notes", "--"], expected: "--help\tShow this help\n" },
  { words: ["get", "--", "--h"], expected: "" },
  { words: ["unknown", "--h"], expected: "" },
])("flag completion for list $words follows the CLI protocol without lookups", async ({ words, expected }) => {
  for (const workflow of ["release", "list"]) {
    const answer = await run({ words: [workflow, ...words], complete: true });
    expect(answer.stdout).toBe(expected);
    expect(answer.listings).toEqual([]);
    expect(answer.reads).toEqual([]);
  }
});

test.each([
  { words: [""], expected: "list\nrelease\n" },
  { words: ["list", ""], expected: "counts\nget\ntask\n" },
  { words: ["list", "co"], expected: "counts\n" },
  { words: ["list", "task", ""], expected: "list\nt1\nt2\n", tasks: true },
  { words: ["list", "task", "t2"], expected: "t2\n", tasks: true },
  { words: ["list", "task", "t1", ""], expected: "get\nnotes\n" },
  { words: ["list", "task", "t1", "n"], expected: "notes\n" },
  { words: ["list", "task", "t1", "notes", ""], expected: "" },
  { words: ["list", "task", "list", ""], expected: "" },
  { words: ["list", "get", ""], expected: "" },
  { words: ["list", "unknown", ""], expected: "" },
])("Tab completes $words through the workflow named list", async ({ words, expected, tasks }) => {
  const answer = await run({ words, complete: true });
  const candidates = answer.stdout.replace(/\t[^\n]*/g, "");
  expect(tasks ? answer.stdout : candidates).toBe(expected);
  expect(answer.reads).toEqual(tasks ? [{ _tag: "Tasks", name, workflow: "list" }] : []);
});

test("failed completion offers no IDs and an invalid workflow name reaches neither stdout nor Tab", async () => {
  expect((await run({ words: ["list", "task", ""], complete: true, deny: true })).stdout).toBe("list\n");
  const names = ["release", "bad\nname"];
  expect((await run({ words: [""], complete: true, names })).stdout).toBe("list\n");
  const listed = await run({ words: ["list"], names });
  expect(e.Result.isFailure(listed.result)).toBe(true);
  expect(listed.stdout).toBe("");
});
