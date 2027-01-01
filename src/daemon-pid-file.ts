import * as e from "effect";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { peerProgramOfPid } from "./modules/caller-chain/peer-program";
import { unrelatedWindowsProcess } from "./daemon-pid-file-windows";
import { parsePid } from "./pid";

const readText = e.Option.liftThrowable((pidFile: string) => readFileSync(pidFile, "utf-8"));
const readPid = (pidFile: string) => e.Option.flatMap(readText(pidFile), parsePid);
const missingProcess = e.Schema.is(e.Schema.Struct({ code: e.Schema.Literal("ESRCH") }));
const readProgram = e.Option.liftThrowable(peerProgramOfPid);

const probePid = (pid: number) => process.kill(pid, 0);

/** Signal zero sends nothing. Only ESRCH confirms that the process is gone. */
function processState(pid: number, probe: (pid: number) => void = probePid) {
  try {
    probe(pid);
    return "running";
  } catch (error) {
    return missingProcess(error) ? "missing" : "unknown";
  }
}

export function mayBeRunning(pid: number, probe: (pid: number) => void = probePid): boolean {
  return processState(pid, probe) !== "missing";
}

/**
 * Installed Jive commands share one binary, so the command is identified by argv[0] even across different installs.
 * A source daemon runs under Bun. Preserve a possible source owner or unreadable process, including during startup
 * before it can accept connections. A reused PID for a different command cannot own this daemon's socket.
 */
const incumbentPid = ({ pidFile, daemonName }: { readonly pidFile: string; readonly daemonName: string }): e.Option.Option<number> =>
  e.Option.filter(readPid(pidFile), (pid) => {
    if (pid === process.pid) return false;
    if (process.platform === "win32") {
      // Both the liveness probe and OpenProcess take a DWORD. Never inspect a truncated PID.
      if (pid > 0xffffffff) return true;
      const state = processState(pid);
      if (state === "unknown" || (state === "running" && !unrelatedWindowsProcess({ pid, daemonName }))) return true;
    } else {
      if (!mayBeRunning(pid)) return false;
      const maybeProgram = readProgram(pid);
      if (e.Option.isNone(maybeProgram)) return true;
      const command = path.basename(maybeProgram.value.argument0);
      if (command === daemonName || command === "bun" || command === "bun-debug" || command === "bun-profile") return true;
    }
    // If a new daemon claimed the file while we inspected its predecessor, leave its sockets alone.
    return !e.Option.contains(readPid(pidFile), pid);
  });

/**
 * Exits when another daemon already serves `served`, from a second installed copy of jive. Exiting zero is what keeps
 * the service manager from restarting this one forever, and it happens before anything could remove the incumbent's
 * socket.
 */
export function standDownIfAnotherServes(input: { readonly daemonName: string; readonly pidFile: string; readonly served: string }): void {
  const maybeIncumbent = incumbentPid(input);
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
  const maybeOlder = incumbentPid(input);
  if (e.Option.isNone(maybeOlder)) return;
  while (Date.now() < deadline && e.Option.contains(readPid(input.pidFile), maybeOlder.value) && mayBeRunning(maybeOlder.value)) {
    Bun.sleepSync(100);
  }
  standDownIfAnotherServes(input);
}
