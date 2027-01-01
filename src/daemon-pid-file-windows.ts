import { dlopen, FFIType } from "bun:ffi";
import * as e from "effect";
import * as path from "node:path";
import { TOOL_NAME } from "./constants";
import { once } from "./modules/caller-chain/once";
import { fileIdentity } from "./modules/caller-chain/peer-program";

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const kernel = once(
  () =>
    dlopen("kernel32.dll", {
      OpenProcess: { args: [FFIType.u32, FFIType.int, FFIType.u32], returns: FFIType.u64 },
      QueryFullProcessImageNameW: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.int },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.int },
    }).symbols,
);

interface WindowsOwner {
  readonly pid: number;
  readonly daemonName: string;
}

/** The image name can rule out an owner at startup. It cannot authenticate an installed caller or identify argv[0]. */
const inspect = e.Option.liftThrowable(({ pid, daemonName }: WindowsOwner) => {
  const { OpenProcess, QueryFullProcessImageNameW, CloseHandle } = kernel();
  const handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (handle === 0n) return false;
  try {
    const image = new Uint16Array(32768);
    const size = new Uint32Array([image.length]);
    if (QueryFullProcessImageNameW(handle, 0, image, size) === 0) return false;
    const length = new DataView(size.buffer).getUint32(0, true);
    if (length === 0 || length >= image.length || !e.Option.contains(e.Option.fromUndefinedOr(image[length]), 0)) return false;
    const file = new TextDecoder("utf-16le", { fatal: true }).decode(image.subarray(0, length));
    if (!path.win32.isAbsolute(file) || file.includes("\0")) return false;
    const name = path.win32.basename(file).toLowerCase();
    // A short name can hide the command. Jive's commands are hard links to a shared executable in each installation.
    if (!name.endsWith(".exe") || name.includes("~")) return false;
    const command = name.slice(0, -4);
    if (command === "" || command === daemonName.toLowerCase() || command === "multi-call-binary") return false;
    if (command === TOOL_NAME || command.startsWith(`${TOOL_NAME}-`) || command.startsWith("bun") || command === "node") return false;
    const candidate = fileIdentity(file);
    const self = fileIdentity(process.execPath);
    return candidate.device !== self.device || candidate.inode !== self.inode;
  } finally {
    CloseHandle(handle);
  }
});

export const unrelatedWindowsProcess = (input: WindowsOwner): boolean => e.Option.contains(inspect(input), true);
