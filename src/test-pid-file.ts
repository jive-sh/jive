import { readFileSync } from "node:fs";

/** Parses pidfile text strictly as a positive safe integer PID. */
export function parsePid(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Reads a pidfile when present and holding a valid positive integer PID, or returns `undefined`. */
export function readPidFile(pidFile: string): number | undefined {
  try {
    return parsePid(readFileSync(pidFile, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Waits until `pidFile` exists and holds a valid positive integer PID, failing clearly if `timeoutMs` (default 5s)
 * expires first. Daemons such as `sshd` can create the pidfile before flushing the PID bytes, so existence alone is
 * insufficient.
 */
export async function waitForPidFile(input: {
  readonly pidFile: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}): Promise<number> {
  const timeoutMs = input.timeoutMs !== undefined ? input.timeoutMs : 5_000;
  const pollIntervalMs = input.pollIntervalMs !== undefined ? input.pollIntervalMs : 100;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const pid = readPidFile(input.pidFile);
    if (pid !== undefined) return pid;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      let state = "file does not exist";
      try {
        const raw = readFileSync(input.pidFile, "utf8");
        const finalPid = parsePid(raw);
        if (finalPid !== undefined) return finalPid;
        state = `contents: ${JSON.stringify(raw)}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for valid PID in ${input.pidFile} (${state})`);
    }
    await Bun.sleep(Math.min(pollIntervalMs, remainingMs));
  }
}

/** Sends `signal` to `pid` when defined, ignoring `ESRCH` if the process has already exited. */
export function stopProcess(pid: number | undefined, signal: NodeJS.Signals = "SIGTERM"): void {
  if (pid === undefined) return;
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError(`Expected a positive safe integer PID, received ${String(pid)}`);
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
}
