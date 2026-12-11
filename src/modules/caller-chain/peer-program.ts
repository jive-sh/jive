import { dlopen, FFIType, ptr } from "bun:ffi";
import * as e from "effect";
import { readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { installedCommandPath, TOOL_NAME } from "@/constants";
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
  input.peer.executable.device === input.jive.device
  && input.peer.executable.inode === input.jive.inode
  && path.basename(input.peer.argument0) === TOOL_NAME;

const SKILL_SYNC_DAEMON = "skill-sync-daemon";
const SKILL_SYNC_MANAGED_WORKER = "skill-sync-managed-worker";

export const isInstalledSkillSync = ({ peer, executable, command = SKILL_SYNC_DAEMON }: {
  readonly peer: PeerProgram; readonly executable: FileIdentity;
  readonly command?: typeof SKILL_SYNC_DAEMON | typeof SKILL_SYNC_MANAGED_WORKER;
}): boolean =>
  peer.executable.device === executable.device
  && peer.executable.inode === executable.inode
  && path.basename(peer.argument0) === command;

export type PrivilegedRole = "jive" | "skill-sync" | undefined;

/** Classify a single connect-time peer snapshot against this daemon's installation. */
export function installedRole(peer: PeerProgram, runningExecutable: string): PrivilegedRole {
  const command = path.basename(peer.argument0);
  if (command === TOOL_NAME) {
    const jive = fileIdentity(installedCommandPath(runningExecutable, TOOL_NAME));
    return isInstalledJive({ peer, jive }) ? "jive" : undefined;
  }
  if (command !== SKILL_SYNC_DAEMON && command !== SKILL_SYNC_MANAGED_WORKER) return undefined;
  const jive = realpathSync(runningExecutable);
  if (path.basename(path.dirname(path.dirname(jive))) !== "jive") return undefined;
  const executable = fileIdentity(path.resolve(path.dirname(jive), "..", "..", "skill-sync", "bin", command));
  return isInstalledSkillSync({ peer, executable, command }) ? "skill-sync" : undefined;
}

export function privilegedRoleOf(fd: unknown): PrivilegedRole {
  if (typeof fd !== "number") return undefined;
  try {
    return roleOfPeerPid(getPeerPidFromFd(fd), process.execPath);
  } catch {
    return undefined;
  }
}

/** Keep PID and file lookup behind the socket boundary. CI supplies synthetic OS records here. */
export function roleOfPeerPid(pid: number, runningExecutable: string, os = {
  platform: process.platform,
  executable: (pid: number) => fileIdentity(process.platform === "linux" ? `/proc/${pid}/exe` : executablePathMacOS(pid)),
  arguments: (pid: number): Uint8Array => process.platform === "linux" ? readFileSync(`/proc/${pid}/cmdline`) : processArgumentsMacOS(pid),
}): PrivilegedRole {
  if (os.platform !== "linux" && os.platform !== "darwin") return undefined;
  const executable = os.executable(pid);
  const bytes = os.arguments(pid);
  const name = os.platform === "linux" ? firstOfNulSeparated(bytes) : argument0OfProcessArguments(bytes);
  if (e.Option.isNone(name)) return undefined;
  return installedRole({ executable, argument0: name.value }, runningExecutable);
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
  if (count < 1 || pathEnd <= 4) return e.Option.none();
  // XNU exec_extract_strings aligns the saved path (including "executable_path=" and its
  // terminator) to the new image's pointer width. Both supported macOS packages are 64-bit.
  // kern.procargs2 strips the prefix and prepends sizeof(argc). Never scan past an empty argv[0].
  const prefixLength = "executable_path=".length;
  const pathBytes = pathEnd - 4 + 1;
  const start = 4 + Math.ceil((prefixLength + pathBytes) / 8) * 8 - prefixLength;
  if (bytes.subarray(pathEnd, start).some(byte => byte !== 0)) return e.Option.none();
  const name = firstOfNulSeparated(bytes.subarray(start));
  const invoked = decodeText(bytes.subarray(4, pathEnd));
  if (e.Option.isNone(name) || path.basename(name.value) !== path.basename(invoked)) return e.Option.none();
  let cursor = start;
  for (let index = 0; index < count; index++) {
    const end = bytes.indexOf(0, cursor);
    if (end < 0) return e.Option.none();
    cursor = end + 1;
  }
  return name;
}

const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
const MAX_PATH_BYTES = 4 * 1024;
const MAX_ARGUMENT_BYTES = 1024 * 1024;

type SysctlFn = (name: number, count: number, value: number, size: number, newValue: null, newSize: number) => number;
type ProcPidPathFn = (pid: number, buffer: number, size: number) => number;
let macOS: { readonly sysctl: SysctlFn; readonly proc_pidpath: ProcPidPathFn } | undefined;

function macOSLibrary() {
  macOS ??= dlopen("libSystem.B.dylib", {
    sysctl: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.int },
    proc_pidpath: { args: [FFIType.int, FFIType.ptr, FFIType.u32], returns: FFIType.int },
  }).symbols as unknown as { readonly sysctl: SysctlFn; readonly proc_pidpath: ProcPidPathFn };
  return macOS;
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
  if (macOSLibrary().sysctl(ptr(name), name.length, ptr(buffer), ptr(size), null, 0) !== 0) throw new Error("sysctl kern.procargs2 failed");
  return buffer.subarray(0, Number(size[0]));
}
