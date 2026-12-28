import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { modules } from "@/modules";
import { TerminalPromptImpl } from "./impl";

/**
 * The terminal prompt against a fake terminal that answers each read with the next of its answers, and a closed input
 * once they run out. The prompt asks only when stdin is a terminal, which a test's stdin is not, so these tests say it is.
 */

const maybeOriginalIsTTY = e.Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(process.stdin, "isTTY"));
let stdinIsTerminal = true;
beforeEach(() => {
  stdinIsTerminal = true;
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, get: () => stdinIsTerminal });
});
afterEach(() => {
  if (e.Option.isSome(maybeOriginalIsTTY)) Object.defineProperty(process.stdin, "isTTY", maybeOriginalIsTTY.value);
  else Reflect.deleteProperty(process.stdin, "isTTY");
});

function choose(input: { readonly answers: ReadonlyArray<string>; readonly options: ReadonlyArray<string> }) {
  const answers = [...input.answers];
  const shown: Array<string> = [];
  const terminal = e.Terminal.make({
    columns: e.Effect.succeed(80),
    rows: e.Effect.succeed(24),
    size: e.Effect.die("the prompt never watches the terminal's size"),
    readInput: e.Effect.die("the prompt reads lines only"),
    readLine: e.Effect.suspend(() => e.Effect.mapError(e.Effect.fromOption(e.Option.fromUndefinedOr(answers.shift())), () => new e.Terminal.QuitError())),
    display: (text) =>
      e.Effect.sync(() => {
        shown.push(text);
      }),
  });
  return e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.prompt).choose({ question: "license:", options: input.options });
      }),
      e.Effect.result,
      e.Effect.provide(TerminalPromptImpl.Layer),
      e.Effect.provideService(e.Terminal.Terminal, terminal),
    ),
  ).then((result) => ({ result, shown: shown.join("") }));
}

describe("choose", () => {
  test("lists the options numbered under the question, and takes one by its number", async () => {
    const { result, shown } = await choose({ answers: ["2"], options: ["MIT", "Apache-2.0"] });
    expect(result).toEqual(e.Result.succeed(e.Option.some("Apache-2.0")));
    expect(shown).toBe("license:\n  1. MIT\n  2. Apache-2.0\nChoose one, by its number or as written: ");
  });

  test("takes an option as written, trimmed, and an option that is a number as written rather than by position", async () => {
    expect((await choose({ answers: ["  MIT "], options: ["MIT", "Apache-2.0"] })).result).toEqual(e.Result.succeed(e.Option.some("MIT")));
    expect((await choose({ answers: ["1"], options: ["2", "1"] })).result).toEqual(e.Result.succeed(e.Option.some("1")));
  });

  const refused = [
    { name: "a number past the last option", answer: "3" },
    { name: "zero", answer: "0" },
    { name: "a number with a leading zero", answer: "01" },
    { name: "text that is no option", answer: "GPL" },
  ];
  test.each(refused)("asks again after $name", async ({ answer }) => {
    const { result, shown } = await choose({ answers: [answer, "1"], options: ["MIT", "Apache-2.0"] });
    expect(result).toEqual(e.Result.succeed(e.Option.some("MIT")));
    expect(shown).toEndWith(`${JSON.stringify(answer)} is not one of the 2 options\nChoose one, by its number or as written: `);
  });

  test("answers none to an empty line or a closed input", async () => {
    expect((await choose({ answers: [""], options: ["MIT"] })).result).toEqual(e.Result.succeed(e.Option.none()));
    expect((await choose({ answers: [], options: ["MIT"] })).result).toEqual(e.Result.succeed(e.Option.none()));
  });

  test("refuses, showing nothing, when stdin is not a terminal", async () => {
    stdinIsTerminal = false;
    const { result, shown } = await choose({ answers: ["1"], options: ["MIT"] });
    expect(e.Result.isFailure(result) && result.failure._tag).toBe("NoTerminalToAsk");
    expect(shown).toBe("");
  });
});

function askSecret(events: ReadonlyArray<e.Terminal.UserInput>) {
  const shown: Array<string> = [];
  const terminal = e.Terminal.make({
    columns: e.Effect.succeed(80),
    rows: e.Effect.succeed(24),
    size: e.Effect.die("unused"),
    readLine: e.Effect.die("askSecret uses readInput, never readLine"),
    readInput: e.Effect.gen(function* () {
      const queue = yield* e.Queue.unbounded<e.Terminal.UserInput, e.Cause.Done>();
      for (const event of events) yield* e.Queue.offer(queue, event);
      yield* e.Queue.end(queue);
      return queue;
    }),
    display: (text) =>
      e.Effect.sync(() => {
        shown.push(text);
      }),
  });
  return e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const prompt = yield* modules.prompt;
        const interactive = yield* prompt.isInteractive();
        const secret = yield* prompt.askSecret("Admin key:");
        return { interactive, secret };
      }),
      e.Effect.result,
      e.Effect.provide(TerminalPromptImpl.Layer),
      e.Effect.provideService(e.Terminal.Terminal, terminal),
    ),
  ).then((result) => ({ result, shown: shown.join("") }));
}

const key = (name: string, maybeInput: e.Option.Option<string> = e.Option.none(), ctrl = false): e.Terminal.UserInput => ({
  input: maybeInput,
  key: { name, ctrl, meta: false, shift: false },
});

describe("askSecret and isInteractive", () => {
  test("reads characters without echoing them, supports backspace, and ends on return", async () => {
    const { result, shown } = await askSecret([
      key("a", e.Option.some("s")),
      key("b", e.Option.some("e")),
      key("x", e.Option.some("x")),
      key("backspace"),
      key("c", e.Option.some("c")),
      key("return"),
    ]);
    expect(result).toEqual(e.Result.succeed({ interactive: true, secret: "sec" }));
    expect(shown).toBe("Admin key: \n");
    expect(shown).not.toContain("sec");
  });

  test("cancels to empty string on Ctrl-C and refuses without displaying when non-TTY", async () => {
    const cancelled = await askSecret([key("a", e.Option.some("a")), key("c", e.Option.none(), true)]);
    expect(cancelled.result).toEqual(e.Result.succeed({ interactive: true, secret: "" }));

    stdinIsTerminal = false;
    const nonTty = await askSecret([]);
    expect(e.Result.isFailure(nonTty.result) && nonTty.result.failure._tag).toBe("NoTerminalToAsk");
    expect(nonTty.shown).toBe("");
  });
});
