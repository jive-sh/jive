import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { confirmConnectorDisconnect } from "./confirm-connector-disconnect";

const scope = { organization: "acme", connector: "maple" };
const review = {
  ...scope,
  yes: false,
  connections: [
    { connectionId: "maple:c2", ref: "maple.staging", account: { name: "Équipe" } },
    { connectionId: "maple:c1", ref: "maple.prod", account: { name: "Équipe" } },
  ],
};
const confirmed = e.Exit.succeed(e.Option.some({ ...scope, connectionIds: ["maple:c2", "maple:c1"] }));
const list = "Accounts to disconnect\n  maple.staging — Équipe\n  maple.prod — Équipe";
const warning = "Warning: This will uninstall maple from acme.";
const preview = `${list}\n${warning}\n`;
const question = "Uninstall connector? [y/N] ";

function run(
  input: {
    readonly review: Parameters<typeof confirmConnectorDisconnect>[0];
    readonly readLine: e.Terminal.Terminal["readLine"];
  },
  write: e.Effect.Effect<void, e.PlatformError.PlatformError> = e.Effect.void,
) {
  const shown: Array<string> = [];
  const terminal = e.Terminal.make({
    columns: e.Effect.succeed(80),
    rows: e.Effect.succeed(24),
    size: e.Effect.die("unexpected resize subscription"),
    readInput: e.Effect.die("expected a line prompt"),
    readLine: input.readLine,
    display: (text) =>
      e.Effect.gen(function* () {
        yield* write;
        shown.push(text);
      }),
  });
  return e.Effect.runPromiseExit(
    e.pipe(
      e.Effect.gen(() => confirmConnectorDisconnect(input.review)),
      e.Effect.provideService(e.References.MinimumLogLevel, "Fatal"),
      e.Effect.provide(Cli.terminalLogger),
      e.Effect.provide(TerminalPromptImpl.Layer),
      e.Effect.provideService(e.Terminal.Terminal, terminal),
    ),
  ).then((exit) => ({ exit, shown }));
}

describe("connector uninstall confirmation", () => {
  const maybeOriginalIsTTY = e.Option.fromUndefinedOr(Object.getOwnPropertyDescriptor(process.stdin, "isTTY"));
  let interactive = true;
  beforeEach(() => {
    interactive = true;
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, get: () => interactive });
  });
  afterEach(() => {
    if (e.Option.isSome(maybeOriginalIsTTY)) Object.defineProperty(process.stdin, "isTTY", maybeOriginalIsTTY.value);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  });

  test.each([
    { name: "Enter", readLine: e.Effect.succeed("") },
    { name: "whitespace", readLine: e.Effect.succeed("   ") },
    { name: "no", readLine: e.Effect.succeed("no") },
    { name: "an ambiguous answer", readLine: e.Effect.succeed("yes please") },
    { name: "closed input", readLine: e.Effect.fail(new e.Terminal.QuitError()) },
  ])("declines on $name", async ({ readLine }) => {
    const { exit, shown } = await run({ review, readLine });
    expect(shown).toEqual([preview, question]);
    expect(exit).toEqual(e.Exit.succeed(e.Option.none()));
  });

  test("cancellation interrupts confirmation", async () => {
    const { exit, shown } = await run({ review, readLine: e.Effect.interrupt });
    expect(shown).toEqual([preview, question]);
    expect(e.Exit.hasInterrupts(exit)).toBe(true);
  });

  test("without a terminal even a piped yes cannot confirm", async () => {
    interactive = false;
    const { exit, shown } = await run({ review, readLine: e.Effect.succeed("yes") });
    expect(shown).toEqual([preview]);
    const maybeError = e.Exit.findErrorOption(exit);
    expect(e.Option.isSome(maybeError) && maybeError.value._tag).toBe("NoTerminalToAsk");
  });

  test.each([{ answer: "y" }, { answer: " YES " }])("confirms only the accounts displayed before $answer", async ({ answer }) => {
    const connections = review.connections.map((connection) => ({ ...connection }));
    const readLine = e.Effect.sync(() => {
      connections.splice(0, connections.length, { connectionId: "maple:c3", ref: "maple.prod", account: { name: "Replacement" } });
      return answer;
    });
    const { exit, shown } = await run({ review: { ...review, connections }, readLine });
    expect(shown).toEqual([preview, question]);
    expect(exit).toEqual(confirmed);
  });

  test("--yes skips only the question, even without a terminal", async () => {
    interactive = false;
    const { exit, shown } = await run({ review: { ...review, yes: true }, readLine: e.Effect.die("unexpected prompt") });
    expect(shown).toEqual([preview]);
    expect(exit).toEqual(confirmed);
  });

  test.each([{ yes: false }, { yes: true }])("warns even with zero accounts and yes=$yes", async ({ yes }) => {
    const { exit, shown } = await run({ review: { ...scope, connections: [], yes }, readLine: e.Effect.succeed("") });
    const output = [`No accounts to disconnect\n${warning}\n`];
    expect(shown).toEqual(yes ? output : [...output, question]);
    expect(exit).toEqual(e.Exit.succeed(yes ? e.Option.some({ ...scope, connectionIds: [] }) : e.Option.none()));
  });

  test.each([{ yes: false }, { yes: true }])("stops if the review cannot be written with yes=$yes", async ({ yes }) => {
    const failure = e.PlatformError.badArgument({ module: "Terminal", method: "display" });
    const { exit, shown } = await run({ review: { ...review, yes }, readLine: e.Effect.die("unexpected prompt") }, e.Effect.fail(failure));
    expect(shown).toEqual([]);
    const maybeError = e.Exit.findErrorOption(exit);
    expect(e.Option.isSome(maybeError) && maybeError.value._tag).toBe("BadPreconditionsError");
  });

  test("keeps control characters out of every label and private fields out of the transcript", async () => {
    const account = { name: "Jane\r\n\u001b[2J\u009b\u202e\u2028Doe", id: "private-account" };
    const connections = [{ connectionId: "private-connection", ref: "maple.\tprod", account }];
    const { exit, shown } = await run({
      review: { organization: "acme\u0007", connector: "maple\u2029", connections, yes: false },
      readLine: e.Effect.succeed("n"),
    });
    expect(shown).toEqual(["Account to disconnect\n  maple.�prod — Jane���[2J���Doe\nWarning: This will uninstall maple� from acme�.\n", question]);
    expect(exit).toEqual(e.Exit.succeed(e.Option.none()));
  });
});
