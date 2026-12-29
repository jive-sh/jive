/**
 * Emits `@jive-sh/jive`'s plan-driven CI/CD build plan (`jive:cicd:build:plan`) by running
 * `jive-library cicd build-plan` and pinning the post-matrix `assemble` job to `macos-latest`.
 *
 * The five per-platform AoT compilation legs cross-compile on `ubuntu-latest` in parallel, while
 * `assemble` (`JIVE_BUILD_TARGET=base`) runs on macOS so `native/secure-enclave/build.ts` can
 * compile the universal Swift `native/bin/jive-secure-enclave` helper before `jive-library`
 * copies `native/bin` into `dist/base/`.
 */
import * as e from "effect";
import { BuildPlan } from "jive-abstract-library";

const ASSEMBLE_RUNNER = "macos-latest";
const BuildPlanJson = e.Schema.fromJsonString(BuildPlan);

/** Pins a `BuildPlan`'s post-matrix `assemble` runner to `macos-latest` when `assemble` is present. */
export function pinMacosAssemble(plan: BuildPlan): BuildPlan {
  const maybeAssemble = e.Option.fromUndefinedOr(plan.assemble);
  if (e.Option.isNone(maybeAssemble)) return plan;
  return {
    ...plan,
    assemble: {
      ...maybeAssemble.value,
      runsOn: ASSEMBLE_RUNNER,
    },
  };
}

/** Decodes `jive-library cicd build-plan` stdout, pins `assemble.runsOn` to macOS, and re-encodes it. */
export function rewriteBuildPlanJson(stdout: string): string {
  const decoded = e.Schema.decodeUnknownSync(BuildPlanJson, { onExcessProperty: "error" })(stdout.trim());
  return e.Schema.encodeSync(BuildPlanJson)(pinMacosAssemble(decoded));
}

if (import.meta.main) {
  const result = Bun.spawnSync(["jive-library", "cicd", "build-plan"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    process.stderr.write(`jive-library cicd build-plan exited ${result.exitCode}\n`);
    process.exit(result.exitCode);
  }
  process.stdout.write(`${rewriteBuildPlanJson(result.stdout.toString())}\n`);
}
