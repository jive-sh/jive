/**
 * Runs one CI command with inherited stdio, preserves its exact exit code, and appends one NDJSON
 * timing line to `JIVE_CI_STEP_TIMINGS_FILE` (fail-open; never writes to stdout).
 *
 * Usage:
 *   bun time-step.ts <step> -- <command> [args...]
 */

import { appendFileSync } from "node:fs";

const sep = process.argv.indexOf("--");
const [step = ""] = process.argv.slice(2);
const command = sep >= 3 ? process.argv.slice(sep + 1) : [];

if (step === "" || command.length === 0) {
  process.stderr.write("usage: time-step.ts <step> -- <command> [args...]\n");
  process.exit(2);
}

const startedAtMs = Date.now();
const child = Bun.spawn(command, {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});

let cancelled = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    cancelled = true;
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  });
}

const exitCode = await child.exited;
const durationMs = Math.max(0, Date.now() - startedAtMs);
const outcome = cancelled ? "cancelled" : exitCode === 0 ? "success" : "failure";
const { JIVE_CI_STEP_TIMINGS_FILE = "" } = process.env;

if (JIVE_CI_STEP_TIMINGS_FILE !== "") {
  try {
    appendFileSync(JIVE_CI_STEP_TIMINGS_FILE, `${JSON.stringify({ step, startedAtMs, durationMs, outcome })}\n`);
  } catch {
    // Fail open: telemetry recording must never fail a CI step.
  }
}

process.exit(exitCode);
