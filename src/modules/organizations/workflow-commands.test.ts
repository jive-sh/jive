import { expect, test } from "bun:test";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import { workflowCommands } from "./workflow-commands";
import type { WorkflowRead } from "./workflow-read";

const name = "studio";
const cli = Cli.make("jive", { org: { studio: { workflow: workflowCommands({ name, daemon: modules.daemonClient }) } } });

async function run(input: { words: readonly string[]; complete?: boolean; names?: readonly string[]; deny?: boolean }) {
  const stdout: string[] = [];
  const reads: WorkflowRead[] = [];
  const args = [...(input.complete ? ["--compgen"] : []), "org", name, "workflow", ...input.words];
  const result = await e.Effect.runPromise(e.pipe(
    Cli.run(cli, { version: "0.0.0-test" }),
    e.Effect.provide(DaemonClientImpl.mockLayer({
      *listWorkflows() { return input.names ?? ["list", "release"]; },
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
  return { result, stdout: stdout.join(""), reads };
}

test("list alone lists workflows and a further word selects the workflow named list", async () => {
  expect((await run({ words: ["list"] })).stdout).toBe("list\nrelease\n");
  expect((await run({ words: ["list", "task", "list"] })).stdout).toBe("t1\nt2\n");
  const notes = await run({ words: ["list", "task", "t1", "notes"] });
  expect(notes.stdout).toBe("[]\n");
  expect(notes.reads).toEqual([{ _tag: "Notes", name, workflow: "list", task: "t1" }]);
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
  expect(answer.stdout).toBe(expected);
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
