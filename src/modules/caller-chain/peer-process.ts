import { dlopen, FFIType } from "bun:ffi";
import { readFileSync } from "node:fs";
import * as e from "effect";
import { once } from "./once";

/**
 * The process on the other end of a local socket, read from the kernel: the peer's pid comes from the socket itself
 * (`LOCAL_PEERPID` on macOS, `SO_PEERCRED` on Linux), so a caller cannot claim to be another program. `jive-daemon` uses
 * it to name the programs asking it to sign in and to decide which program it answers.
 */

const isMacOS = process.platform === "darwin";

// ---- FFI: getsockopt ----

const SOL_LOCAL = 0; // macOS: SOL_LOCAL (sys/un.h)
const LOCAL_PEERPID = 2; // macOS: LOCAL_PEERPID (sys/un.h)
const SOL_SOCKET_LINUX = 1; // Linux: SOL_SOCKET
const SO_PEERCRED_LINUX = 17; // Linux: SO_PEERCRED

const systemLibrary = once(
  () =>
    dlopen(isMacOS ? "libSystem.B.dylib" : "libc.so.6", {
      getsockopt: {
        args: [FFIType.int, FFIType.int, FFIType.int, FFIType.ptr, FFIType.ptr],
        returns: FFIType.int,
      },
    }).symbols,
);

export function getPeerPidFromFd(fd: number): number {
  const { getsockopt } = systemLibrary();
  if (isMacOS) {
    const pidBuf = new Uint8Array(4);
    const lenBuf = new Uint32Array([4]);
    const ret = getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, pidBuf, lenBuf);
    if (ret !== 0) throw new Error(`getsockopt(LOCAL_PEERPID) failed with ret=${ret}`);
    return new DataView(pidBuf.buffer).getInt32(0, true);
  } else {
    // Linux: struct ucred { pid_t pid; uid_t uid; gid_t gid; } = 12 bytes
    const credBuf = new Uint8Array(12);
    const lenBuf = new Uint32Array([12]);
    const ret = getsockopt(fd, SOL_SOCKET_LINUX, SO_PEERCRED_LINUX, credBuf, lenBuf);
    if (ret !== 0) throw new Error(`getsockopt(SO_PEERCRED) failed with ret=${ret}`);
    return new DataView(credBuf.buffer).getInt32(0, true);
  }
}

/** The pid of the process's parent, from `/proc/<pid>/status`; none when it names none. */
export function parentPidLinux(pid: number): e.Option.Option<number> {
  const status = readFileSync(`/proc/${pid}/status`, "utf-8");
  return e.Option.map(e.Option.fromNullOr(/(?<=^PPid:\s+)\d+/m.exec(status)), ([ppid]) => parseInt(ppid, 10));
}
