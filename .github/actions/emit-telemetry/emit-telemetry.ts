import * as e from "effect";
import { DEFAULT_CLI_TIMEOUT_MS, emitTelemetry, runCli } from "./telemetry";

const { message } = await emitTelemetry(e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)), {
  nowMs: Date.now(),
  maybeJiveBin: e.Option.fromNullOr(Bun.which("jive")),
  timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
  runner: runCli,
});
process.stderr.write(`${message}\n`);
