import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { ModulesLayer } from "@/modules/runtime";
import { jive } from "@/program";

// Only the child created by the interruption test may run this command or exit without finalizers.
const root = process.cwd();
const home = e.Option.getOrThrow(e.Option.fromUndefinedOr(process.env["HOME"]));
const scratch = path.dirname(home);
if (
  !import.meta.main ||
  !e.Option.contains(e.Option.fromUndefinedOr(process.env["JIVE_UNLOAD_TEST_PARENT"]), String(process.ppid)) ||
  !path.basename(scratch).startsWith("jive-program-test-") ||
  path.dirname(root) !== path.join(scratch, "monorepos") ||
  !path.basename(root).startsWith("unload-interrupted-")
) {
  throw new Error("Expected the interruption test's disposable workspace");
}

const name = "decomp-project-image";
const link = path.join(root, "packages", "@acme", "inner", "node_modules", name);
const files = e.pipe(
  e.Layer.effect(
    e.FileSystem.FileSystem,
    e.Effect.gen(function* () {
      const fs = yield* e.FileSystem.FileSystem;
      return {
        ...fs,
        rename(from: string, to: string) {
          const moved = fs.rename(from, to);
          if (from !== link) return moved;
          // A failed Effect would run the rollback and scoped cleanup that a stopped process cannot run.
          return e.Effect.andThen(
            moved,
            e.Effect.sync(() => {
              writeFileSync(path.join(home, "displaced-link"), to, { flag: "wx" });
              process.exit(76);
            }),
          );
        },
      };
    }),
  ),
  e.Layer.provide(BunServices.layer),
);

await e.Effect.runPromise(
  e.pipe(
    Cli.run(jive, { version: "0.0.0-test" }),
    e.Effect.provide(ModulesLayer),
    e.Effect.provide(OSPlatformImpl.Layer),
    e.Effect.provide(files),
    e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(["pkg", "unload", "acme", name]) })),
    e.Effect.provide(BunServices.layer),
  ),
);
