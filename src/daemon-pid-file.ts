import * as e from "effect";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { peerProgramOfPid, type PeerProgram } from "./modules/caller-chain/peer-program";
import { probeUnixSocket, releaseFileLock, tryAcquireFileLock, writeLockOwner, type SocketProbeResult } from "./daemon-pid-file-posix";
import { unrelatedWindowsProcess } from "./daemon-pid-file-windows";
import { parsePid } from "./pid";

const readText = e.Option.liftThrowable((pidFile: string) => readFileSync(pidFile, "utf-8"));
const readPid = (pidFile: string) => e.Option.flatMap(readText(pidFile), parsePid);
const missingProcess = e.Schema.is(e.Schema.Struct({ code: e.Schema.Literal("ESRCH") }));
const readProgram = e.Option.liftThrowable(peerProgramOfPid);

const probePid = (pid: number) => process.kill(pid, 0);

const MAX_PID_FILE_RECHECKS = 5;
const LOCK_CONTENTION_WAIT_MS = 250;
const LOCK_CONTENTION_POLL_MS = 10;

const isPosix = process.platform === "darwin" || process.platform === "linux";
const heldLocks = new Map<string, number>();
let exitLockReleaseRegistered = false;

export interface DaemonPidCheckInput {
  readonly daemonName: string;
  readonly pidFile: string;
  readonly served: string;
  readonly sockets?: ReadonlyArray<string>;
}

export type Incumbent = { readonly _tag: "Pid"; readonly pid: number } | { readonly _tag: "ActiveSocket" };

export interface IncumbentInspection {
  readonly probePid?: (pid: number) => void;
  readonly readProgram?: (pid: number) => e.Option.Option<PeerProgram>;
  readonly probeSocket?: (socketPath: string) => SocketProbeResult;
}

const lockFilePath = (pidFile: string): string => `${pidFile}.lock`;

function registerLockCleanupOnExit(): void {
  if (exitLockReleaseRegistered) return;
  exitLockReleaseRegistered = true;
  process.on("exit", releaseAllLocks);
}

function releaseLock(pidFile: string): void {
  const resolved = path.resolve(pidFile);
  const fd = heldLocks.get(resolved);
  if (fd === undefined) return;
  heldLocks.delete(resolved);
  releaseFileLock(fd);
}

function releaseAllLocks(): void {
  for (const [resolved, fd] of heldLocks) {
    heldLocks.delete(resolved);
    releaseFileLock(fd);
  }
}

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

function socketsOf(input: DaemonPidCheckInput): ReadonlyArray<string> {
  return input.sockets !== undefined ? input.sockets : [input.served];
}

function findSocketIncumbent(input: {
  readonly sockets: ReadonlyArray<string>;
  readonly pidFile: string;
  readonly probeSocket: (socketPath: string) => SocketProbeResult;
  readonly probePid: (pid: number) => void;
}): e.Option.Option<Incumbent> {
  let sawUnknown = false;
  for (const socketPath of input.sockets) {
    const result = input.probeSocket(socketPath);
    if (result._tag === "Listening") {
      if (e.Option.contains(result.maybePeerPid, process.pid)) continue;
      const maybePid = e.Option.orElse(result.maybePeerPid, () => e.Option.filter(readPid(input.pidFile), (pid) => pid !== process.pid));
      return e.Option.some(
        e.Option.match(maybePid, {
          onNone: (): Incumbent => ({ _tag: "ActiveSocket" }),
          onSome: (pid): Incumbent => ({ _tag: "Pid", pid }),
        }),
      );
    }
    if (result._tag === "Unknown") sawUnknown = true;
  }
  if (sawUnknown) {
    const maybeLive = e.Option.filter(readPid(input.pidFile), (pid) => pid !== process.pid && mayBeRunning(pid, input.probePid));
    if (e.Option.isSome(maybeLive)) return e.Option.some({ _tag: "Pid", pid: maybeLive.value });
  }
  return e.Option.none();
}

function findWindowsIncumbent(input: DaemonPidCheckInput, probe: (pid: number) => void): e.Option.Option<Incumbent> {
  const maybePid = e.Option.filter(readPid(input.pidFile), (pid) => {
    if (pid === process.pid) return false;
    // Both the liveness probe and OpenProcess take a DWORD. Never inspect a truncated PID.
    if (pid > 0xffffffff) return true;
    const state = processState(pid, probe);
    if (state === "unknown" || (state === "running" && !unrelatedWindowsProcess({ pid, daemonName: input.daemonName }))) return true;
    // If a new daemon claimed the file while we inspected its predecessor, leave its sockets alone.
    return !e.Option.contains(readPid(input.pidFile), pid);
  });
  return e.Option.map(maybePid, (pid): Incumbent => ({ _tag: "Pid", pid }));
}

/**
 * Checks whether another daemon already serves `input.served` (or any socket in `input.sockets`) on macOS/Linux.
 *
 * 1. A live listener on any daemon socket always preserves the serving daemon, even if the PID file is stale,
 *    corrupted, or missing.
 * 2. When no socket is accepting connections yet, only a confirmed running `daemonName` process (by `argv[0]`,
 *    covering an installed daemon still starting up or a legacy 0.7.0 daemon) counts as an incumbent. An unknown
 *    process or an unrelated Bun executable that is not serving the socket does not block startup.
 * 3. If the PID file changes while inspecting a non-serving PID, re-evaluate until it stabilizes; if it keeps
 *    changing across every retry, stand down conservatively rather than clobbering an active contender.
 */
function findPosixIncumbent(input: DaemonPidCheckInput, inspection: IncumbentInspection): e.Option.Option<Incumbent> {
  const probe = inspection.probePid !== undefined ? inspection.probePid : probePid;
  const programOf = inspection.readProgram !== undefined ? inspection.readProgram : readProgram;
  const probeSocket = inspection.probeSocket !== undefined ? inspection.probeSocket : probeUnixSocket;
  const sockets = socketsOf(input);

  for (let attempt = 0; attempt < MAX_PID_FILE_RECHECKS; attempt++) {
    const maybeSocket = findSocketIncumbent({ sockets, pidFile: input.pidFile, probeSocket, probePid: probe });
    if (e.Option.isSome(maybeSocket)) return maybeSocket;

    const maybePid = readPid(input.pidFile);
    if (e.Option.isNone(maybePid)) return e.Option.none();
    const pid = maybePid.value;
    if (pid === process.pid) return e.Option.none();

    if (processState(pid, probe) === "running") {
      const maybeProgram = programOf(pid);
      if (e.Option.isSome(maybeProgram) && path.basename(maybeProgram.value.argument0) === input.daemonName) {
        return e.Option.some({ _tag: "Pid", pid });
      }
    }

    // Re-read after inspection: if the PID file stayed on the same non-serving PID, verify the socket once more and
    // proceed; if another writer replaced or removed it, re-evaluate the new state on the next iteration.
    if (e.Option.contains(readPid(input.pidFile), pid)) {
      return findSocketIncumbent({ sockets, pidFile: input.pidFile, probeSocket, probePid: probe });
    }
  }

  const maybeSocket = findSocketIncumbent({ sockets, pidFile: input.pidFile, probeSocket, probePid: probe });
  if (e.Option.isSome(maybeSocket)) return maybeSocket;
  return e.Option.map(
    e.Option.filter(readPid(input.pidFile), (pid) => pid !== process.pid),
    (pid): Incumbent => ({ _tag: "Pid", pid }),
  );
}

/** Reports an active incumbent without acquiring the startup lock. */
export function findIncumbent(input: DaemonPidCheckInput, inspection: IncumbentInspection = {}): e.Option.Option<Incumbent> {
  if (process.platform === "win32") {
    return findWindowsIncumbent(input, inspection.probePid !== undefined ? inspection.probePid : probePid);
  }
  return findPosixIncumbent(input, inspection);
}

function exitStandingDown(input: DaemonPidCheckInput, incumbent: Incumbent): never {
  releaseAllLocks();
  const owner = incumbent._tag === "Pid" ? String(incumbent.pid) : "another process";
  process.stderr.write(`${input.daemonName} ${owner} already serves ${input.served}; standing down\n`);
  process.exit(0);
}

function readBusyHolder(input: DaemonPidCheckInput, lockFile: string): e.Option.Option<Incumbent> {
  const maybeLockPid = e.Option.filter(readPid(lockFile), (pid) => pid !== process.pid && mayBeRunning(pid));
  if (e.Option.isSome(maybeLockPid)) return e.Option.some({ _tag: "Pid", pid: maybeLockPid.value });
  const maybeSocket = findSocketIncumbent({ sockets: socketsOf(input), pidFile: input.pidFile, probeSocket: probeUnixSocket, probePid });
  if (e.Option.isSome(maybeSocket)) return maybeSocket;
  const maybeFilePid = e.Option.filter(readPid(input.pidFile), (pid) => pid !== process.pid && mayBeRunning(pid));
  return e.Option.map(maybeFilePid, (pid): Incumbent => ({ _tag: "Pid", pid }));
}

function acquirePosixLockOrStandDown(input: DaemonPidCheckInput): void {
  if (!isPosix) return;
  const resolved = path.resolve(input.pidFile);
  if (heldLocks.has(resolved)) return;
  const lockFile = lockFilePath(input.pidFile);
  const deadline = Date.now() + LOCK_CONTENTION_WAIT_MS;

  while (true) {
    const acquired = tryAcquireFileLock(lockFile);
    if (acquired._tag === "Acquired") {
      writeLockOwner(acquired.fd, String(process.pid));
      heldLocks.set(resolved, acquired.fd);
      registerLockCleanupOnExit();
      return;
    }
    if (acquired._tag === "Unavailable") return;

    const maybeHolder = readBusyHolder(input, lockFile);
    if (e.Option.isSome(maybeHolder)) exitStandingDown(input, maybeHolder.value);
    if (Date.now() >= deadline) exitStandingDown(input, { _tag: "ActiveSocket" });
    Bun.sleepSync(LOCK_CONTENTION_POLL_MS);
  }
}

/**
 * Exits when another daemon already serves `served`, from a second installed copy of jive or a simultaneous start.
 * Exiting zero keeps the service manager from restarting this one forever, and happens before anything could remove
 * the incumbent's sockets. On macOS and Linux, holds an exclusive kernel lock on `${pidFile}.lock` for this process's
 * lifetime so simultaneous starts serialize atomically before sockets are bound.
 */
export function standDownIfAnotherServes(input: DaemonPidCheckInput): void {
  acquirePosixLockOrStandDown(input);
  const maybeIncumbent = findIncumbent(input);
  if (e.Option.isNone(maybeIncumbent)) return;
  exitStandingDown(input, maybeIncumbent.value);
}

/** Records this process in the pidfile, and removes the record when it exits if it is still this process's. */
export function holdPidFile(pidFile: string): void {
  mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  if (isPosix) {
    const resolved = path.resolve(pidFile);
    if (!heldLocks.has(resolved)) {
      const acquired = tryAcquireFileLock(lockFilePath(pidFile));
      if (acquired._tag === "Acquired") {
        writeLockOwner(acquired.fd, String(process.pid));
        heldLocks.set(resolved, acquired.fd);
        registerLockCleanupOnExit();
      }
    }
    const staging = `${pidFile}.${process.pid}.tmp`;
    writeFileSync(staging, String(process.pid), { mode: 0o600 });
    renameSync(staging, pidFile);
  } else {
    writeFileSync(pidFile, String(process.pid));
  }
  process.on("exit", () => {
    // Only this daemon's own pidfile: a later daemon may have written its own after this one stood down.
    try {
      if (readFileSync(pidFile, "utf-8") === String(process.pid)) rmSync(pidFile);
    } catch {
      // Already gone, or unreadable: there is no record of this process to remove.
    }
    releaseLock(pidFile);
  });
}

/**
 * Checks whether a legacy 0.7.0 daemon named in `input.pidFile` still serves `input.served`.
 * Unlike `findIncumbent`, a missing legacy pidfile never matches another daemon already serving the socket.
 */
function findLegacyIncumbent(input: DaemonPidCheckInput, inspection: IncumbentInspection = {}): e.Option.Option<Incumbent> {
  if (process.platform === "win32") {
    return findWindowsIncumbent(input, inspection.probePid !== undefined ? inspection.probePid : probePid);
  }
  const probe = inspection.probePid !== undefined ? inspection.probePid : probePid;
  const programOf = inspection.readProgram !== undefined ? inspection.readProgram : readProgram;
  const probeSocket = inspection.probeSocket !== undefined ? inspection.probeSocket : probeUnixSocket;
  const maybePid = readPid(input.pidFile);
  if (e.Option.isNone(maybePid)) return e.Option.none();
  const pid = maybePid.value;
  if (pid === process.pid || !mayBeRunning(pid, probe)) return e.Option.none();

  for (const socketPath of socketsOf(input)) {
    const result = probeSocket(socketPath);
    if (result._tag === "Listening") {
      if (e.Option.isNone(result.maybePeerPid) || e.Option.contains(result.maybePeerPid, pid)) {
        return e.Option.some({ _tag: "Pid", pid });
      }
    }
  }

  if (processState(pid, probe) === "running") {
    const maybeProgram = programOf(pid);
    if (e.Option.isSome(maybeProgram) && path.basename(maybeProgram.value.argument0) === input.daemonName) {
      return e.Option.some({ _tag: "Pid", pid });
    }
  }
  return e.Option.none();
}

/**
 * As `standDownIfAnotherServes`, for a daemon only an older jive ran (0.7.0's `jive-signing-agent` and
 * `jive-extension-daemon`). Upgrading removes its registration and then starts this one, but launchd's `bootout`
 * returns before that daemon has exited, so this one first waits up to `waitMs` for it to go. Standing down at once
 * would leave nothing serving the sockets until the next login: exiting zero is not restarted.
 */
export function standDownIfStillServedAfter(input: DaemonPidCheckInput & { readonly waitMs: number }): void {
  const deadline = Date.now() + input.waitMs;
  if (e.Option.isNone(findLegacyIncumbent(input))) return;
  while (Date.now() < deadline && e.Option.isSome(findLegacyIncumbent(input))) {
    Bun.sleepSync(100);
  }
  const maybeStillServing = findLegacyIncumbent(input);
  if (e.Option.isSome(maybeStillServing)) exitStandingDown(input, maybeStillServing.value);
}
