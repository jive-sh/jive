import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { BadPreconditionsError, NotLoggedInError } from "./index";

/** What a person reads when a command is refused, and the exit code a script reads. */

async function reported(error: { readonly report: () => e.Effect.Effect<never, { readonly exitCode: number }> }) {
  const lines: Array<string> = [];
  const failure = await e.Effect.runPromise(
    e.pipe(
      error.report(),
      e.Effect.flip,
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            lines.push(String(message));
          }),
        ]),
      ),
    ),
  );
  return { exitCode: failure.exitCode, lines };
}

describe("not being signed in", () => {
  test.each([
    { name: "says so", maybeReason: e.Option.none<string>(), cause: "You are not logged in" },
    {
      name: "says why when there is more to it",
      maybeReason: e.Option.some("your Jive session has expired or was ended"),
      cause: "You are not logged in (your Jive session has expired or was ended)",
    },
  ])("$name, with exit code 3", async ({ maybeReason, cause }) => {
    expect(await reported(new NotLoggedInError({ maybeReason }))).toEqual({ exitCode: 3, lines: [`${cause}\nFix: Run \`jive user login\``] });
  });
});

describe("what the person can do nothing about", () => {
  test.each([
    { name: "with nothing more known", error: BadPreconditionsError.withoutFix("It broke"), fix: "Report bug to jive maintainers" },
    {
      name: "with what the tool jive ran said",
      error: BadPreconditionsError.fromInternalError("It broke", "ENOENT"),
      fix: "Report bug to jive maintainers; internal error: ENOENT",
    },
    { name: "with a tool that said nothing", error: BadPreconditionsError.fromInternalError("It broke", ""), fix: "Report bug to jive maintainers" },
  ])("$name asks for a report, with exit code 1", async ({ error, fix }) => {
    expect(await reported(error)).toEqual({ exitCode: 1, lines: [`It broke\nFix: ${fix}`] });
  });
});

test("an error with no fix prints its cause alone", async () => {
  expect(await reported(new BadPreconditionsError({ cause: "It broke", fix: "" }))).toEqual({ exitCode: 1, lines: ["It broke"] });
});
