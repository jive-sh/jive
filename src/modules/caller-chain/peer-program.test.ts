import { afterAll, beforeAll, expect, test } from "bun:test";
import * as e from "effect";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { argument0OfProcessArguments, fileIdentity, firstOfNulSeparated, isInstalledJive, isInstalledSkillSync, peerIsInstalledJive, peerProgramOfPid } from "./peer-program";

test("the worker credential caller must match both the installed binary and daemon command", () => {
  const executable = { device: 1n, inode: 2n };
  expect(isInstalledSkillSync({ executable, peer: { executable, argument0: "/scope/bin/skill-sync-daemon" } })).toBe(true);
  expect(isInstalledSkillSync({ executable, peer: { executable, argument0: "/scope/bin/skill-sync" } })).toBe(false);
  expect(isInstalledSkillSync({ executable, command: "skill-sync-managed-worker", peer: { executable, argument0: "/scope/bin/skill-sync-managed-worker" } })).toBe(true);
  expect(isInstalledSkillSync({ executable, command: "skill-sync-managed-worker", peer: { executable: { ...executable, inode: 3n }, argument0: "skill-sync-managed-worker" } })).toBe(false);
  expect(isInstalledSkillSync({ executable, peer: { executable: { ...executable, inode: 3n }, argument0: "skill-sync-daemon" } })).toBe(false);
  expect(isInstalledSkillSync({ executable, peer: { executable: { ...executable, device: 3n }, argument0: "skill-sync-daemon" } })).toBe(false);
});

/**
 * Real processes, read back from the kernel by pid, from copies of and links to one binary laid out as jive installs its
 * commands, so a space or a line break in a path, or a program called like another, is what the system really answers.
 */

const scratch = mkdtempSync(path.join(tmpdir(), "jive peer\n"));
const bin = path.join(scratch, "a b", "jive-native-host c", "bin");
const binary = path.join(bin, "jive");
const own = fileIdentity(process.execPath);
const running: Array<ReturnType<typeof Bun.spawn>> = [];

beforeAll(() => {
  mkdirSync(bin, { recursive: true });
  copyFileSync(process.execPath, binary);
  chmodSync(binary, 0o755);
  // As jive installs its commands: every one a link to one file.
  linkSync(binary, path.join(bin, "jive-native-host"));
  linkSync(binary, path.join(bin, "jive-daemon"));
});
afterAll(async () => {
  for (const child of running) child.kill();
  await Promise.all(running.map(({ exited }) => exited));
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * The program of a process just started, once it is that program: until its exec finishes it is still this test's own
 * executable, or has no arguments yet, and a read then would be of neither.
 */
const programOf = (pid: number) => {
  const until = Date.now() + 2000;
  while (true) {
    try {
      const program = peerProgramOfPid(pid);
      if (program.executable.inode !== own.inode || program.executable.device !== own.device) return program;
    } catch {
      // Not readable yet.
    }
    if (Date.now() > until) throw new Error("the process did not become the program it was started as");
    Bun.sleepSync(5);
  }
};

/** Starts `file`, as `argument0` when given, and answers whether it is the jive at `binary`. */
const programStartedAs = (file: string, argument0?: string) => {
  const child = Bun.spawn([file, ...(file === "/bin/sleep" ? ["60"] : ["-e", "await Bun.sleep(60_000)"])], { ...(argument0 === undefined ? {} : { argv0: argument0 }), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  running.push(child);
  return programOf(child.pid);
};

const isJive = (file: string, argument0?: string) =>
  isInstalledJive({ peer: programStartedAs(file, argument0), jive: fileIdentity(binary) });

test("the kernel identifies the installed Skill-sync daemon and refuses an executable impersonating it", () => {
  const installed = path.join(scratch, "skill-sync-daemon");
  linkSync(binary, installed);
  const executable = fileIdentity(installed);
  expect(isInstalledSkillSync({ peer: programStartedAs(installed), executable })).toBe(true);
  expect(isInstalledSkillSync({ peer: programStartedAs(binary), executable })).toBe(false);
  expect(isInstalledSkillSync({ peer: programStartedAs("/bin/sleep", "skill-sync-daemon"), executable })).toBe(false);
});

test("the installed jive is recognised through a path with spaces, a line break and another command's name in it, and through a symlink", () => {
  expect(isJive(binary)).toBe(true);
  expect(isJive(binary, "jive")).toBe(true);
  const onPath = path.join(scratch, "jive");
  symlinkSync(binary, onPath);
  expect(isJive(onPath)).toBe(true);
});

test("the native host and the daemon, the same file under other names, are not jive", () => {
  expect(isJive(path.join(bin, "jive-native-host"))).toBe(false);
  expect(isJive(path.join(bin, "jive-daemon"))).toBe(false);
  for (const argument0 of ["jive-native-host", "/x y/jive-native-host", "/x/jive native-host", "jive\n-native-host", "jive ", "/jive/other"]) {
    expect({ argument0, isJive: isJive(binary, argument0) }).toEqual({ argument0, isJive: false });
  }
});

test("a program elsewhere that is called jive, or started as jive, is not it", () => {
  const impostor = path.join(scratch, "elsewhere", "jive");
  mkdirSync(path.dirname(impostor));
  copyFileSync(process.execPath, impostor);
  chmodSync(impostor, 0o755);
  expect(isJive(impostor)).toBe(false);
  expect(isJive("/bin/sleep", "jive")).toBe(false);
  expect(isJive("/bin/sleep", binary)).toBe(false);
});

test("a script called jive is its interpreter, so it is not jive", () => {
  const script = path.join(scratch, "script", "jive");
  mkdirSync(path.dirname(script));
  writeFileSync(script, "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
  const child = Bun.spawn([script], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  running.push(child);
  expect(isInstalledJive({ peer: programOf(child.pid), jive: fileIdentity(binary) })).toBe(false);
});

test("a process, a socket or an installed jive that can't be read is not jive", () => {
  expect(() => peerProgramOfPid(2 ** 30)).toThrow();
  expect(peerIsInstalledJive(undefined)).toBe(false);
  expect(peerIsInstalledJive("3")).toBe(false);
  expect(peerIsInstalledJive(-1)).toBe(false);
  expect(peerIsInstalledJive(9999)).toBe(false);
});

const bytes = (text: string) => new TextEncoder().encode(text);

test("the first argument is read alone, whatever is in it or after it, and an empty or cut answer has none", () => {
  expect(firstOfNulSeparated(bytes("/a b/jive-native-host\0chrome-extension://x/\0"))).toEqual(e.Option.some("/a b/jive-native-host"));
  expect(firstOfNulSeparated(bytes("jive\nx\0jive\0"))).toEqual(e.Option.some("jive\nx"));
  for (const cut of ["", "\0", "jive", "\0jive\0"]) expect(firstOfNulSeparated(bytes(cut))).toEqual(e.Option.none());

  const answer = (count: number, rest: string) => {
    const body = bytes(rest);
    const all = new Uint8Array(4 + body.byteLength);
    new DataView(all.buffer).setInt32(0, count, true);
    all.set(body, 4);
    return all;
  };
  expect(argument0OfProcessArguments(answer(2, "/bin/jive\0\0\0\0/a b/jive-native-host\0x\0PATH=/x\0"))).toEqual(e.Option.some("/a b/jive-native-host"));
  expect(argument0OfProcessArguments(answer(1, "/bin/jive\0jive\0"))).toEqual(e.Option.some("jive"));
  for (const cut of [answer(0, "/bin/jive\0\0jive\0"), answer(1, "/bin/jive"), answer(1, "/bin/jive\0\0\0"), answer(1, "/bin/jive\0jive"), new Uint8Array(3)]) {
    expect(argument0OfProcessArguments(cut)).toEqual(e.Option.none());
  }
});
