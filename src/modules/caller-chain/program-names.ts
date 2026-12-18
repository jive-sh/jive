import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { executablePathMacOS } from "./peer-program";

/** Executable basenames from the kernel, oldest ancestor first and the direct caller last. */
export function executableNamesOf(initialPid: number): string[] {
  const names: string[] = [];
  const visited = new Set<number>();
  let pid = initialPid;
  while (pid > 0 && names.length < 8 && !visited.has(pid)) {
    visited.add(pid);
    try {
      if (process.platform === "linux") {
        names.push(basename(readlinkSync(`/proc/${pid}/exe`)));
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        pid = Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]);
      } else if (process.platform === "darwin") {
        names.push(basename(executablePathMacOS(pid)));
        pid = Number(execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
      } else {
        break;
      }
    } catch {
      // A parent may have exited or belong to another user. Keep the descendants we could identify.
      break;
    }
  }
  return names.reverse();
}
