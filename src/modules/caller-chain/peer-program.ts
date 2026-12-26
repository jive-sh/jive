import { dlopen, FFIType, ptr } from "bun:ffi";
import * as e from "effect";
import { readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { installedCommandPath, TOOL_NAME } from "@/constants";
import { once } from "./once";
import { getPeerPidFromFd } from "./peer-process";

/**
 * Which program is on the other end of a local socket, as the kernel holds it, for a decision rather than for a person
 * to read (`program-names.ts`): the file its executable is, and its first argument alone. Neither is read out of a
 * command line joined by spaces, where a space in a path moves where a name ends.
 */
export interface PeerProgram {
  readonly executable: FileIdentity;
  readonly argument0: string;
}

/** A file by what it is rather than what it is called: the jive commands are links to one file. */
export interface FileIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export function fileIdentity(file: string): FileIdentity {
  const { dev, ino } = statSync(file, { bigint: true });
  return { device: dev, inode: ino };
}

/**
 * Whether the peer is the `jive` installed beside this daemon: its executable is that file, and it was started as
 * `jive`. Every jive command is that one binary, which runs the command its first argument names, so the name says
 * which command the process is; a program elsewhere that calls itself `jive` is another file.
 */
export const isInstalledJive = (input: { readonly peer: PeerProgram; readonly jive: FileIdentity }): boolean =>
  input.peer.executable.device === input.jive.device && input.peer.executable.inode === input.jive.inode && path.basename(input.peer.argument0) === TOOL_NAME;

const SKILL_SYNC_DAEMON = "skill-sync-daemon";
const SKILL_SYNC_MANAGED_WORKER = "skill-sync-managed-worker";

export const isInstalledSkillSync = ({
  peer,
  executable,
  command,
}: {
  readonly peer: PeerProgram;
  readonly executable: FileIdentity;
  readonly command: typeof SKILL_SYNC_DAEMON | typeof SKILL_SYNC_MANAGED_WORKER;
}): boolean => peer.executable.device === executable.device && peer.executable.inode === executable.inode && path.basename(peer.argument0) === command;

/** Both daemons must come from the same package installation scope. */
export function peerIsInstalledSkillSync(fd: unknown): boolean {
  if (typeof fd !== "number") return false;
  try {
    const jive = realpathSync(process.execPath);
    if (path.basename(path.dirname(path.dirname(jive))) !== "jive") return false;
    const peer = peerProgramOfPid(getPeerPidFromFd(fd));
    const command = path.basename(peer.argument0);
    if (command !== SKILL_SYNC_DAEMON && command !== SKILL_SYNC_MANAGED_WORKER) return false;
    const executable = fileIdentity(path.resolve(path.dirname(jive), "..", "..", "skill-sync", "bin", command));
    return isInstalledSkillSync({ peer, executable, command });
  } catch {
    return false;
  }
}

/** The same for the process on the socket `fd`; false when anything about it, or the installed `jive`, can't be read. */
export function peerIsInstalledJive(fd: unknown): boolean {
  if (typeof fd !== "number") return false;
  try {
    return isInstalledJive({ peer: peerProgramOfPid(getPeerPidFromFd(fd)), jive: fileIdentity(installedCommandPath(process.execPath, TOOL_NAME)) });
  } catch {
    return false;
  }
}

export function peerProgramOfPid(pid: number): PeerProgram {
  if (process.platform === "linux") {
    return {
      executable: fileIdentity(`/proc/${pid}/exe`),
      argument0: e.Option.getOrThrow(firstOfNulSeparated(readFileSync(`/proc/${pid}/cmdline`))),
    };
  }
  if (process.platform === "darwin") {
    return {
      executable: fileIdentity(executablePathMacOS(pid)),
      argument0: e.Option.getOrThrow(argument0OfProcessArguments(processArgumentsMacOS(pid))),
    };
  }
  throw new Error(`which program a process runs can't be read on ${process.platform}`);
}

const decodeText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** The first of the NUL-terminated strings `/proc/<pid>/cmdline` holds; none when it is empty or not terminated. */
export function firstOfNulSeparated(bytes: Uint8Array): e.Option.Option<string> {
  const end = bytes.indexOf(0);
  return end > 0 ? e.Option.some(decodeText(bytes.subarray(0, end))) : e.Option.none();
}

/**
 * The first argument in what `sysctl kern.procargs2` answers: the argument count, the executable's path, at least one
 * NUL, then each argument, NUL-terminated. None when there is no argument or the answer ends before it does.
 */
export function argument0OfProcessArguments(bytes: Uint8Array): e.Option.Option<string> {
  if (bytes.byteLength < 4) return e.Option.none();
  const count = new DataView(bytes.buffer, bytes.byteOffset, 4).getInt32(0, true);
  const pathEnd = bytes.indexOf(0, 4);
  if (count < 1 || pathEnd < 0) return e.Option.none();
  const afterPath = bytes.subarray(pathEnd);
  const start = afterPath.findIndex((byte) => byte !== 0);
  return start < 0 ? e.Option.none() : firstOfNulSeparated(afterPath.subarray(start));
}

const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
const MAX_PATH_BYTES = 4 * 1024;
const MAX_ARGUMENT_BYTES = 1024 * 1024;

const macOSLibrary = once(
  () =>
    dlopen("libSystem.B.dylib", {
      // The fifth is a pointer to a new value; nothing is set here, so it is always the null pointer, 0.
      sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.int },
      proc_pidpath: { args: [FFIType.int, FFIType.ptr, FFIType.u32], returns: FFIType.int },
      proc_pidinfo: { args: [FFIType.int, FFIType.int, FFIType.u64, FFIType.ptr, FFIType.int], returns: FFIType.int },
    }).symbols,
);

/**
 * When a process started and where its stack begins, from `/proc/<pid>/stat`; none when it doesn't say, as for another
 * person's process. Start time distinguishes reused PIDs. The initial stack address also changes across exec with ASLR.
 */
export function startInStat(stat: string): e.Option.Option<{ readonly start: string; readonly stack: string }> {
  // Fields 22 and 28 follow the parenthesized comm (which itself may contain ')').
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const field = (number: number) => e.Option.filter(e.Array.get(fields, number - 3), (text) => text !== "");
  return e.Option.all({ start: field(22), stack: e.Option.filter(field(28), (address) => address !== "0") });
}

/** Bind a deferred command check to the process and executable observed when the socket opened. */
export function peerIdentity(fd: number): string {
  const pid = getPeerPidFromFd(fd);
  if (process.platform === "linux") {
    const { device, inode } = fileIdentity(`/proc/${pid}/exe`);
    const maybeStarted = startInStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    if (e.Option.isNone(maybeStarted)) throw new Error("unavailable peer identity");
    const { start, stack } = maybeStarted.value;
    return `${pid}:${device}:${inode}:${start}:${stack}`;
  }
  if (process.platform === "darwin") {
    const { device, inode } = fileIdentity(executablePathMacOS(pid));
    // XNU proc_uniqidentifierinfo contains p_uniqueid at byte 16 and p_idversion at byte 32.
    const PROC_PIDUNIQIDENTIFIERINFO = 17;
    const buffer = new Uint8Array(56);
    const size = macOSLibrary().proc_pidinfo(pid, PROC_PIDUNIQIDENTIFIERINFO, 0n, ptr(buffer), buffer.byteLength);
    if (size !== buffer.byteLength) throw new Error("unavailable peer identity");
    const view = new DataView(buffer.buffer);
    return `${pid}:${device}:${inode}:${view.getBigUint64(16, true)}:${view.getInt32(32, true)}`;
  }
  throw new Error("unsupported peer identity");
}

export function executablePathMacOS(pid: number): string {
  const buffer = new Uint8Array(MAX_PATH_BYTES);
  const length = macOSLibrary().proc_pidpath(pid, ptr(buffer), buffer.byteLength);
  if (length <= 0) throw new Error("proc_pidpath gave no path");
  return decodeText(buffer.subarray(0, length));
}

function processArgumentsMacOS(pid: number): Uint8Array {
  const name = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
  const buffer = new Uint8Array(MAX_ARGUMENT_BYTES);
  const size = new BigUint64Array([BigInt(buffer.byteLength)]);
  if (macOSLibrary().sysctl(ptr(name), name.length, ptr(buffer), ptr(size), 0n, 0n) !== 0) throw new Error("sysctl kern.procargs2 failed");
  return buffer.subarray(0, Number(new DataView(size.buffer).getBigUint64(0, true)));
}
