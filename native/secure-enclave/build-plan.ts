/** The base package includes a universal Swift helper. Only that task needs a macOS runner. */
import * as e from "effect";
import { BuildPlan } from "jive-abstract-library";

const BuildPlanJson = e.Schema.fromJsonString(BuildPlan);

export function rewriteBuildPlanJson(stdout: string): string {
  const plan = e.Schema.decodeUnknownSync(BuildPlanJson, { onExcessProperty: "error" })(stdout.trim());
  return e.Schema.encodeSync(BuildPlanJson)({
    ...plan,
    tasks: plan.tasks.map((task) => (task.id === "base" ? { ...task, runsOn: "macos-latest" } : task)),
  });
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
