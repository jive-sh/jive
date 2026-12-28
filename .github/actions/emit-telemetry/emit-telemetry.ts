import * as e from "effect";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CI_STEP_TIMINGS_ENV, DEFAULT_CLI_TIMEOUT_MS, emitTelemetry, runCli } from "./telemetry";

const env = e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr));

function readTextIfPresent(filePath: string): e.Option.Option<string> {
  if (filePath === "" || !existsSync(filePath)) return e.Option.none();
  try {
    return e.Option.some(readFileSync(filePath, "utf8"));
  } catch {
    return e.Option.none();
  }
}

const packageDir = e.pipe(
  e.Record.get(env, "TELEMETRY_PACKAGE_DIR"),
  e.Option.map((value) => value.trim()),
  e.Option.filter((value) => value !== ""),
  e.Option.orElse(() =>
    e.pipe(
      e.Record.get(env, "GITHUB_WORKSPACE"),
      e.Option.map((value) => value.trim()),
      e.Option.filter((value) => value !== ""),
    ),
  ),
  e.Option.getOrElse(() => process.cwd()),
);

const maybeTimingsPath = e.pipe(
  e.Record.get(env, "TELEMETRY_STEP_TIMINGS_FILE"),
  e.Option.map((value) => value.trim()),
  e.Option.filter((value) => value !== ""),
  e.Option.orElse(() =>
    e.pipe(
      e.Record.get(env, CI_STEP_TIMINGS_ENV),
      e.Option.map((value) => value.trim()),
      e.Option.filter((value) => value !== ""),
    ),
  ),
);

const { message } = await emitTelemetry(env, {
  nowMs: Date.now(),
  maybeJiveBin: e.Option.fromNullOr(Bun.which("jive")),
  timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
  runner: runCli,
  maybePackageJsonText: readTextIfPresent(join(packageDir, "package.json")),
  maybeStepTimingsText: e.Option.flatMap(maybeTimingsPath, readTextIfPresent),
});
process.stderr.write(`${message}\n`);
