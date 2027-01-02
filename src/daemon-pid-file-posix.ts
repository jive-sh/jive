import { dlopen, FFIType, ptr, read } from "bun:ffi";
import * as e from "effect";
import { closeSync, constants as fsConstants, ftruncateSync, mkdirSync, openSync, writeSync } from "node:fs";
import { constants as osConstants } from "node:os";
import * as path from "node:path";
import { once } from "./modules/caller-chain/once";
import { getPeerPidFromFd } from "./modules/caller-chain/peer-process";

const isMacOS = process.platform === "darwin";
const isPosix = isMacOS || process.platform === "linux";

const AF_UNIX = 1;
const SOCK_STREAM = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;

export type SocketProbeResult =
  | { readonly _tag: "Listening"; readonly maybePeerPid: e.Option.Option<number> }
  | { readonly _tag: "NotListening" }
  | { readonly _tag: "Unknown" };

export type FileLockResult =
  | { readonly _tag: "Acquired"; readonly fd: number }
  | { readonly _tag: "Busy" }
  | { readonly _tag: "Unavailable" };

const readPeerPid = e.Option.liftThrowable(getPeerPidFromFd);

const posixLibrary = once(() => {
  if (isMacOS) {
    const { symbols } = dlopen("libSystem.B.dylib", {
      socket: { args: [FFIType.int, FFIType.int, FFIType.int], returns: FFIType.int },
      connect: { args: [FFIType.int, FFIType.ptr, FFIType.u32], returns: FFIType.int },
      close: { args: [FFIType.int], returns: FFIType.int },
      flock: { args: [FFIType.int, FFIType.int], returns: FFIType.int },
      __error: { args: [], returns: FFIType.ptr },
    });
    return {
      socket: symbols.socket,
      connect: symbols.connect,
      close: symbols.close,
      flock: symbols.flock,
      errnoPointer: symbols.__error,
    };
  }
  const { symbols } = dlopen("libc.so.6", {
    socket: { args: [FFIType.int, FFIType.int, FFIType.int], returns: FFIType.int },
    connect: { args: [FFIType.int, FFIType.ptr, FFIType.u32], returns: FFIType.int },
    close: { args: [FFIType.int], returns: FFIType.int },
    flock: { args: [FFIType.int, FFIType.int], returns: FFIType.int },
    __errno_location: { args: [], returns: FFIType.ptr },
  });
  return {
    socket: symbols.socket,
    connect: symbols.connect,
    close: symbols.close,
    flock: symbols.flock,
    errnoPointer: symbols.__errno_location,
  };
});

function readErrno(): e.Option.Option<number> {
  return e.Option.map(e.Option.fromNullOr(posixLibrary().errnoPointer()), (pointer) => read.i32(pointer, 0));
}

const isErrno = (maybeErrno: e.Option.Option<number>, expected: ReadonlyArray<number>): boolean =>
  e.Option.exists(maybeErrno, (code) => expected.includes(code));

/**
 * Checks synchronously whether a live process is accepting connections on `socketPath`, and reads the kernel-reported
 * peer PID (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` on macOS) when connected. Only fixed-arity syscalls are called so
 * the ABI holds on both x64 and arm64.
 */
export function probeUnixSocket(socketPath: string): SocketProbeResult {
  if (!isPosix) return { _tag: "Unknown" };
  const pathBytes = new TextEncoder().encode(socketPath);
  // The kernel's limit on a unix socket path, NUL terminator included (`sun_path`): 104 bytes on macOS, 108 on Linux.
  const maxPathBytes = isMacOS ? 104 : 108;
  if (pathBytes.length === 0 || pathBytes.length >= maxPathBytes || pathBytes.includes(0)) {
    return { _tag: "NotListening" };
  }
  const addressLength = 2 + pathBytes.length + 1;
  const address = new Uint8Array(2 + maxPathBytes);
  if (isMacOS) {
    address[0] = addressLength;
    address[1] = AF_UNIX;
  } else {
    new DataView(address.buffer).setUint16(0, AF_UNIX, true);
  }
  address.set(pathBytes, 2);

  const { socket, connect, close } = posixLibrary();
  // On Linux, SOCK_NONBLOCK equals O_NONBLOCK, avoiding a variadic fcntl call and preventing blocking on a full backlog.
  const socketType = isMacOS ? SOCK_STREAM : SOCK_STREAM | fsConstants.O_NONBLOCK;
  const fd = socket(AF_UNIX, socketType, 0);
  if (fd < 0) return { _tag: "Unknown" };

  try {
    let ret = -1;
    let maybeErrno: e.Option.Option<number> = e.Option.none();
    for (let attempt = 0; attempt < 5; attempt++) {
      ret = connect(fd, ptr(address), addressLength);
      if (ret === 0) break;
      maybeErrno = readErrno();
      if (!e.Option.contains(maybeErrno, osConstants.errno.EINTR)) break;
    }
    if (ret === 0) {
      const maybePeerPid = e.Option.filter(readPeerPid(fd), (pid) => pid > 0);
      return { _tag: "Listening", maybePeerPid };
    }
    if (isErrno(maybeErrno, [osConstants.errno.EINPROGRESS, osConstants.errno.EAGAIN, osConstants.errno.EWOULDBLOCK])) {
      return { _tag: "Listening", maybePeerPid: e.Option.none() };
    }
    if (
      isErrno(maybeErrno, [
        osConstants.errno.ENOENT,
        osConstants.errno.ECONNREFUSED,
        osConstants.errno.ENOTDIR,
        osConstants.errno.ENOTSOCK,
        osConstants.errno.EPROTOTYPE,
      ])
    ) {
      return { _tag: "NotListening" };
    }
    return { _tag: "Unknown" };
  } finally {
    close(fd);
  }
}

/**
 * Acquires a non-blocking exclusive `flock` on `lockFile`, held for the process lifetime and released automatically by
 * the kernel on exit or crash. The lock file itself is never unlinked so concurrent contenders always lock the same
 * inode.
 */
export function tryAcquireFileLock(lockFile: string): FileLockResult {
  if (!isPosix) return { _tag: "Unavailable" };
  let fd: number;
  try {
    mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    fd = openSync(lockFile, fsConstants.O_CREAT | fsConstants.O_RDWR, 0o600);
  } catch {
    return { _tag: "Unavailable" };
  }
  const { flock } = posixLibrary();
  let ret = -1;
  let maybeErrno: e.Option.Option<number> = e.Option.none();
  for (let attempt = 0; attempt < 5; attempt++) {
    ret = flock(fd, LOCK_EX | LOCK_NB);
    if (ret === 0) return { _tag: "Acquired", fd };
    maybeErrno = readErrno();
    if (!e.Option.contains(maybeErrno, osConstants.errno.EINTR)) break;
  }
  try {
    closeSync(fd);
  } catch {
    // Closing a failed lock descriptor is best-effort.
  }
  if (isErrno(maybeErrno, [osConstants.errno.EWOULDBLOCK, osConstants.errno.EAGAIN])) {
    return { _tag: "Busy" };
  }
  return { _tag: "Unavailable" };
}

export function writeLockOwner(fd: number, text: string): void {
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0, "utf8");
  } catch {
    // Exclusive ownership is held by the open descriptor even if recording the PID fails.
  }
}

export function releaseFileLock(fd: number): void {
  try {
    ftruncateSync(fd, 0);
  } catch {
    // Best-effort clear before releasing the lock descriptor.
  }
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
}
