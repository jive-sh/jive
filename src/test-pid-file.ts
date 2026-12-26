import * as e from "effect";
import { readFileSync } from "node:fs";

const decodeCoded = e.Schema.decodeUnknownOption(e.Schema.Struct({ code: e.Schema.String }));
/** Whether a caught error is the system's own `code`, such as `ENOENT`. */
const hasCode = (error: unknown, code: string): boolean => e.Option.exists(decodeCoded(error), (coded) => coded.code === code);

/** Parses pidfile text strictly as a positive safe integer PID. */
export function parsePid(raw: string): e.Option.Option<number> {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return e.Option.none();
  return e.Option.liftPredicate(Number(trimmed), (pid) => Number.isSafeInteger(pid) && pid > 0);
}

/** What a pidfile holds; none when there is no such file. */
function readText(pidFile: string): e.Option.Option<string> {
  try {
    return e.Option.some(readFileSync(pidFile, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return e.Option.none();
    throw error;
  }
}

/** Reads a pidfile when present and holding a valid positive integer PID; none otherwise. */
export const readPidFile = (pidFile: string): e.Option.Option<number> => e.Option.flatMap(readText(pidFile), parsePid);

/** How long `waitForPidFile` waits, and how often it looks, unless a test says otherwise. */
export const PID_FILE_WAIT = { timeoutMs: 5_000, pollIntervalMs: 100 };

/**
 * Waits until `pidFile` exists and holds a valid positive integer PID, failing clearly if `timeoutMs` expires first.
 * Daemons such as `sshd` can create the pidfile before flushing the PID bytes, so existence alone is insufficient.
 */
export async function waitForPidFile({ pidFile, timeoutMs, pollIntervalMs }: typeof PID_FILE_WAIT & { readonly pidFile: string }): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const maybeText = readText(pidFile);
    const maybePid = e.Option.flatMap(maybeText, parsePid);
    if (e.Option.isSome(maybePid)) return maybePid.value;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const state = e.Option.match(maybeText, { onNone: () => "file does not exist", onSome: (text) => `contents: ${JSON.stringify(text)}` });
      throw new Error(`Timed out after ${timeoutMs}ms waiting for valid PID in ${pidFile} (${state})`);
    }
    await Bun.sleep(Math.min(pollIntervalMs, remainingMs));
  }
}

/** Sends `signal` to `pid`, ignoring `ESRCH` if the process has already exited. */
export function stopProcess(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError(`Expected a positive safe integer PID, received ${String(pid)}`);
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!hasCode(error, "ESRCH")) throw error;
  }
}
