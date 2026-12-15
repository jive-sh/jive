import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { version } from "../package.json";
import { showCreateKindHelp } from "@/modules/abstracts/create-help";
import { ModulesLayer } from "@/modules/runtime";
import type { organizationJive } from "@/program";

export const runJive = (program: typeof organizationJive) => e.pipe(
  program,
  e.Effect.flatMap(cli => {
    // Usage errors must print the help of the same command tree that rejected the arguments.
    const run = e.Effect.gen(function* () {
      // Cli.run can write shell startup files before the installed command's handler runs.
      const words = yield* (yield* e.Stdio.Stdio).args;
      if (yield* showCreateKindHelp(words)) return;
      return yield* Cli.run(cli, { version });
    });
    const helpOnStderr = (command: ReadonlyArray<string>) => e.Effect.gen(function* () {
      const stdio = yield* e.Stdio.Stdio;
      yield* e.pipe(
        run,
        e.Effect.provideService(e.Stdio.Stdio, e.Stdio.make({
          args: e.Effect.succeed([...command, "--help"]),
          stdout: (options) => stdio.stderr(options),
          stderr: (options) => stdio.stderr(options),
          stdin: stdio.stdin,
        })),
      );
    });
    return e.pipe(run, e.Effect.catchTags({
      BadArgumentError: error => error.report(),
      BadPreconditionsError: error => error.report(),
      NotLoggedInError: error => error.report(),
      UsageError: error => e.Effect.andThen(helpOnStderr(error.command), error.report()),
    }));
  }),
  e.Effect.provide(ModulesLayer),
  e.Effect.provide(OSPlatformImpl.Layer),
  e.Effect.provide(Cli.terminalLogger),
  e.Effect.provide(BunServices.layer),
);
