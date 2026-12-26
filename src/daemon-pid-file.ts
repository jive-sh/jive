import * as e from "effect";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";

/**
 * How each jive daemon keeps to one per person when several copies of jive are installed, each registering its own:
 * the first records its pid, and a later one that finds that pid alive stands down.
 */

const readPid = e.Option.liftThrowable((pidFile: string) => Number.parseInt(readFileSync(pidFile, "utf-8"), 10));
/** Signal 0 sends nothing; it only asks whether the process exists, and throws when it doesn't. */
const askWhetherRunning = e.Option.liftThrowable((pid: number) => process.kill(pid, 0));

/** The live daemon the pidfile names, unless it is this process; none when no pidfile can be read, or nothing runs under its pid. */
const incumbentPid = (pidFile: string): e.Option.Option<number> =>
  e.Option.filter(readPid(pidFile), (pid) => Number.isInteger(pid) && pid !== process.pid && e.Option.isSome(askWhetherRunning(pid)));

/**
 * Exits when another daemon already serves `served`, from a second installed copy of jive. Exiting zero is what keeps
 * the service manager from restarting this one forever, and it happens before anything could remove the incumbent's
 * socket.
 */
export function standDownIfAnotherServes(input: { readonly daemonName: string; readonly pidFile: string; readonly served: string }): void {
  const maybeIncumbent = incumbentPid(input.pidFile);
  if (e.Option.isNone(maybeIncumbent)) return;
  process.stderr.write(`${input.daemonName} ${maybeIncumbent.value} already serves ${input.served}; standing down\n`);
  process.exit(0);
}

/** Records this process in the pidfile, and removes the record when it exits if it is still this process's. */
export function holdPidFile(pidFile: string): void {
  mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  writeFileSync(pidFile, String(process.pid));
  process.on("exit", () => {
    // Only this daemon's own pidfile: a later daemon may have written its own after this one stood down.
    try {
      if (readFileSync(pidFile, "utf-8") === String(process.pid)) rmSync(pidFile);
    } catch {
      // Already gone, or unreadable: there is no record of this process to remove.
    }
  });
}

/**
 * As `standDownIfAnotherServes`, for a daemon only an older jive ran (0.7.0's `jive-signing-agent` and
 * `jive-extension-daemon`). Upgrading removes its registration and then starts this one, but launchd's `bootout`
 * returns before that daemon has exited, so this one first waits up to `waitMs` for it to go. Standing down at once
 * would leave nothing serving the sockets until the next login: exiting zero is not restarted.
 */
export function standDownIfStillServedAfter(input: {
  readonly daemonName: string;
  readonly pidFile: string;
  readonly served: string;
  readonly waitMs: number;
}): void {
  const deadline = Date.now() + input.waitMs;
  while (e.Option.isSome(incumbentPid(input.pidFile)) && Date.now() < deadline) Bun.sleepSync(100);
  standDownIfAnotherServes(input);
}
