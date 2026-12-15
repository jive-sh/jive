import { expect, test } from "bun:test";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import type { OperatorFailure } from "@/modules/jive-server/operator-protocol";
import { workflowCommands } from "./workflow-commands";
import type { WorkflowRead } from "./workflow-read";
import type { IWorkflowTaskWriter } from "./workflow-task-write";

const name = "studio";
const fields = { version: "1.2.0", options: { tags: ["one", "two"] } };
const create = ["create", "--fields", JSON.stringify(fields), "--event", "submitted"];
const move = ["t1", "move-to", "review"];

async function run(input: {
  readonly words: ReadonlyArray<string>;
  readonly workflow?: string;
  readonly readOnly?: boolean;
  readonly complete?: boolean;
  readonly denyRead?: boolean;
  readonly error?: OperatorFailure;
  readonly reply?: string | null;
}) {
  const writes: Array<Parameters<IWorkflowTaskWriter["write"]>[0]> = [];
  const reads: WorkflowRead[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sink = (lines: string[]) => e.Sink.forEach((chunk: string | Uint8Array) =>
    e.Effect.sync(() => { lines.push(String(chunk)); }));
  const writer: IWorkflowTaskWriter = {
    *write(call) {
      writes.push(call);
      if (input.error) return yield* e.Effect.fail(input.error);
      if (input.reply !== undefined) return input.reply;
      return call.request._tag === "Create" ? "t1" : null;
    },
  };
  const maybeWriter = input.readOnly ? e.Option.none<IWorkflowTaskWriter>() : e.Option.some(writer);
  const workflow = workflowCommands({ name, daemon: modules.daemonClient, maybeWriter });
  const cli = Cli.make("jive", { org: { studio: { workflow } } });
  const args = [...(input.complete ? ["--compgen"] : []), "org", name, "workflow", input.workflow ?? "release", "task", ...input.words];
  const result = await e.Effect.runPromise(e.pipe(
    Cli.run(cli, { version: "0.0.0-test" }),
    e.Effect.provide(DaemonClientImpl.mockLayer({
      *readWorkflow(read) {
        reads.push(read);
        if (input.denyRead) return yield* new DaemonRefused({ message: "private-credential" });
        if (read._tag === "Tasks") return { _tag: "Tasks", value: ["t1"] };
        if (read._tag === "Notes") return { _tag: "Notes", value: [] };
        if (read._tag !== "Workflow") return yield* new DaemonRefused({ message: "unexpected read" });
        return { _tag: "Workflow", value: {
          version: "v1", budgets: { agents: 1, cpu: 1 },
          graph: {
            name: read.workflow, endStates: ["done"],
            lines: [
              { id: "incoming", from: { event: "arrival" }, to: { step: "review" } },
              { id: "requested", from: { event: "submitted" }, to: { step: "review" } },
            ],
            events: [{ id: "arrival", kind: "task" }, { id: "tick", kind: "timer" }, { id: "submitted", kind: "request" }],
            steps: [{ id: "review", kind: "code", endStates: ["done"] }, { id: "bad\nstep", kind: "code", endStates: [] }],
          },
        } };
      },
    })),
    e.Effect.provide(e.Stdio.layerTest({
      args: e.Effect.succeed(args), stdout: () => sink(stdout), stderr: () => sink(stderr),
    })),
    e.Effect.result,
  ));
  return { result, writes, reads, stdout: stdout.join(""), stderr: stderr.join("") };
}

for (const workflow of ["release", "list"]) {
  test("create and move-to each send exactly one scoped request in " + workflow, async () => {
    const created = await run({ workflow, words: create });
    expect(created.writes).toEqual([{ name, request: { _tag: "Create", workflow, fields, event: "submitted" } }]);
    expect(created.reads).toEqual([]);
    expect(created.stdout).toBe("t1\n");
    const defaults = await run({ workflow, words: ["create", "--fields={}"] });
    expect(defaults.writes).toEqual([{ name, request: { _tag: "Create", workflow, fields: {} } }]);
    const moved = await run({ workflow, words: move });
    expect(e.Result.isSuccess(moved.result)).toBe(true);
    expect(moved.writes).toEqual([{ name, request: { _tag: "MoveTo", workflow, task: "t1", step: "review" } }]);
    expect(moved.reads).toEqual([]);
    expect(moved.stdout).toBe("");
    const retained = await run({ workflow, words: ["create", "notes"] });
    expect(retained.reads).toEqual([{ _tag: "Notes", name, workflow, task: "create" }]);
    expect(retained.writes).toEqual([]);
  });

  test("completion offers a step with several incoming queues once and never invokes the writer in " + workflow, async () => {
    for (const entry of [
      { words: ["create", "--event", ""], expected: "arrival\nsubmitted\n" },
      { words: ["t1", "move-to", ""], expected: "review\n" },
    ]) {
      const answer = await run({ workflow, words: entry.words, complete: true });
      expect(answer.reads).toEqual([{ _tag: "Workflow", name, workflow }]);
      expect(answer.stdout).toBe(entry.expected);
      expect(answer.writes).toEqual([]);
      const denied = await run({ workflow, words: entry.words, complete: true, denyRead: true });
      expect(denied.stdout + denied.stderr).toBe("");
      expect(denied.writes).toEqual([]);
    }
    const tasks = await run({ workflow, words: [""], complete: true });
    expect(tasks.stdout).toBe("list\ncreate\nt1\n");
    const original = await run({ workflow, words: [""], complete: true, readOnly: true });
    expect(original.stdout).toBe("list\nt1\n");
    expect(original.writes).toEqual([]);
  });
}

test("move-to help explains how to select a step with several incoming queues", async () => {
  const answer = await run({ words: ["t1", "move-to", "--help"] });
  expect(answer.stdout).toContain("Choose the step even if it has several incoming queues.");
  expect(answer.writes).toEqual([]);
  expect(answer.reads).toEqual([]);
});

test.each([
  { name: "line break", step: "private-credential\nnext" },
  { name: "line separator", step: "private-credential\u2028next" },
  { name: "direction override", step: "private-credential\u202e" },
  { name: "control code", step: "private-credential\u009b31m" },
])("a writer cannot print an active step containing a $name", async ({ step }) => {
  const answer = await run({ words: move, error: { status: "active", step } });
  expect(answer.stdout + answer.stderr).toBe("");
  expect(answer.writes).toHaveLength(1);
  expect(answer.reads).toEqual([]);
  const { result } = answer;
  const failure: unknown = e.Result.isFailure(result) ? result.failure : undefined;
  if (!(failure instanceof BadPreconditionsError)) throw new Error("Expected a command refusal");
  expect(failure.cause).toBe("Jive could not confirm the task change.");
  expect(failure.fix).not.toContain("private-credential");
});

test("a read-only client cannot invoke a write by typing the command directly", async () => {
  for (const workflow of ["release", "list"]) {
    for (const words of [create, move]) {
      const answer = await run({ workflow, words, readOnly: true });
      expect(e.Result.isFailure(answer.result)).toBe(true);
      expect(answer.writes).toEqual([]);
      expect(answer.reads).toEqual([]);
    }
  }
})

test.each([
  { words: ["create"] },
  { words: ["create", "--event", "submitted"] },
  { words: ["create", "--fields", '{"bad":"private-credential"'] },
  { words: ["create", "--fields", "[]"] },
  { words: ["create", "--fields", "null"] },
  { words: ["create", "--fields", '{"bad":1e999}'] },
  { words: [...create, "--event=again"] },
  { words: [...create, "--fields", "{}"] },
  { words: [...create, "--account", "private-credential"] },
  { words: ["create", "--fields={}", "--event="] },
  { words: ["t1", "move-to"] },
  { words: ["t1", "move-to", "bad\nstep"] },
  { words: ["t1", "move-to", "--force"] },
  { words: [...move, "--event", "submitted"] },
])("invalid input reaches no writer and is never echoed for $words", async ({ words }) => {
  const answer = await run({ words });
  expect(e.Result.isFailure(answer.result)).toBe(true);
  expect(answer.writes).toEqual([]);
  expect(answer.reads).toEqual([]);
  expect(answer.stdout + answer.stderr + JSON.stringify(answer.result)).not.toContain("private-credential");
});

test("denial, lost and malformed replies never trigger a retry", async () => {
  for (const input of [
    { words: create, error: "refused" }, { words: create, error: "unavailable" },
    { words: move, error: "ambiguous" }, { words: create, error: { status: "active", step: "private-credential" } },
    { words: move, reply: "private-credential" }, { words: create, reply: "private-credential\n" },
    { words: create, reply: null },
  ] as const) {
    const answer = await run(input);
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.writes).toHaveLength(1);
    expect(answer.stdout).toBe("");
    expect(answer.stderr + JSON.stringify(answer.result)).not.toContain("private-credential");
  }
});
