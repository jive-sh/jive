import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";

/** The user's home is the trusted parent. Inspect and chmod the directory we opened, never a symlink. */
export function prepareDaemonDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o022) !== 0) {
      throw new Error(`unsafe daemon directory: ${directory}`);
    }
    if ((stat.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}
