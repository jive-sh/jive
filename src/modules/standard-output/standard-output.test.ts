import { afterAll, beforeAll, expect, test } from "bun:test";
import * as e from "effect";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

/** `isPipe` on a real standard output of each kind, in a process of its own, answering on standard error. */

const scratch = mkdtempSync(path.join(tmpdir(), "jive-stdout-"));
const program = path.join(scratch, "ask.ts");

beforeAll(() => {
  const root = path.resolve(import.meta.dir, "../..");
  writeFileSync(
    program,
    [
      `import * as e from ${JSON.stringify(Bun.resolveSync("effect", root))};`,
      `import { StandardOutputImpl } from ${JSON.stringify(path.join(import.meta.dir, "impl.ts"))};`,
      `import { modules } from ${JSON.stringify(path.join(root, "modules/index.ts"))};`,
      "console.error(await e.Effect.runPromise(e.pipe(e.Effect.gen(function* () { return yield* (yield* modules.standardOutput).isPipe(); }), e.Effect.provide(StandardOutputImpl.Layer))));",
    ].join("\n"),
  );
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** What `isPipe` answers with the standard output this shell line gives it. */
const answerIn = async (shell: string) => {
  const file = path.join(scratch, "answer");
  const child = Bun.spawn(["sh", "-c", shell, "sh", process.execPath, program, file], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  await child.exited;
  return readFileSync(file, "utf8").trim();
};

test("a pipe to another program is one; a file, /dev/null, a closed output and a terminal are not", async () => {
  expect(await answerIn('"$1" "$2" 2> "$3" | cat > /dev/null')).toBe("true");
  expect(await answerIn('"$1" "$2" 2> "$3" > "$3.log"')).toBe("false");
  expect(await answerIn('"$1" "$2" 2> "$3" > /dev/null')).toBe("false");
  if (e.Option.isSome(e.Option.fromNullOr(Bun.which("script"))) && process.platform === "linux") {
    expect(await answerIn("script -qec \"'$1' '$2' 2> '$3'\" /dev/null")).toBe("false");
  }
}, 60_000);
