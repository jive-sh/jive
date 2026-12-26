import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parsePid, readPidFile, stopProcess, waitForPidFile } from "@/test-pid-file";

const scratchDirs: Array<string> = [];

function makeScratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "jpf-"));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parsePid accepts only positive safe integer PIDs", () => {
  expect(parsePid("42")).toBe(42);
  expect(parsePid("42\n")).toBe(42);
  expect(parsePid("  12345 \r\n")).toBe(12345);
  expect(parsePid("")).toBeUndefined();
  expect(parsePid("   \n")).toBeUndefined();
  expect(parsePid("0")).toBeUndefined();
  expect(parsePid("-1")).toBeUndefined();
  expect(parsePid("42abc")).toBeUndefined();
  expect(parsePid("42.5")).toBeUndefined();
  expect(parsePid("NaN")).toBeUndefined();
  expect(parsePid("9007199254740992")).toBeUndefined();
});

test("readPidFile returns undefined for missing, empty, or invalid files and parses valid PIDs", () => {
  const dir = makeScratch();
  const pidFile = path.join(dir, "sshd.pid");
  expect(readPidFile(pidFile)).toBeUndefined();
  writeFileSync(pidFile, "");
  expect(readPidFile(pidFile)).toBeUndefined();
  writeFileSync(pidFile, "not-a-pid\n");
  expect(readPidFile(pidFile)).toBeUndefined();
  writeFileSync(pidFile, "4321\n");
  expect(readPidFile(pidFile)).toBe(4321);
});

test("waitForPidFile waits through an empty pidfile until a valid PID is written", async () => {
  const dir = makeScratch();
  const pidFile = path.join(dir, "sshd.pid");
  // Simulate sshd creating the pidfile before flushing the PID bytes.
  writeFileSync(pidFile, "");
  const timer = setTimeout(() => writeFileSync(pidFile, "4242\n"), 40);
  try {
    expect(await waitForPidFile({ pidFile, timeoutMs: 1_000, pollIntervalMs: 10 })).toBe(4242);
  } finally {
    clearTimeout(timer);
  }
});

test("waitForPidFile waits when the pidfile is created late and populated after", async () => {
  const dir = makeScratch();
  const pidFile = path.join(dir, "sshd.pid");
  const createTimer = setTimeout(() => writeFileSync(pidFile, ""), 20);
  const writeTimer = setTimeout(() => writeFileSync(pidFile, "9001\n"), 50);
  try {
    expect(await waitForPidFile({ pidFile, timeoutMs: 1_000, pollIntervalMs: 10 })).toBe(9001);
  } finally {
    clearTimeout(createTimer);
    clearTimeout(writeTimer);
  }
});

test("waitForPidFile fails clearly when the deadline expires before a valid PID appears", async () => {
  const dir = makeScratch();
  const missingFile = path.join(dir, "missing.pid");
  await expect(waitForPidFile({ pidFile: missingFile, timeoutMs: 30, pollIntervalMs: 10 }))
    .rejects.toThrow(`Timed out after 30ms waiting for valid PID in ${missingFile} (file does not exist)`);

  const emptyFile = path.join(dir, "empty.pid");
  writeFileSync(emptyFile, "");
  await expect(waitForPidFile({ pidFile: emptyFile, timeoutMs: 30, pollIntervalMs: 10 }))
    .rejects.toThrow(`Timed out after 30ms waiting for valid PID in ${emptyFile} (contents: "")`);
});

test("stopProcess ignores undefined, rejects invalid PIDs, terminates a live child, and tolerates ESRCH", async () => {
  expect(() => stopProcess(undefined)).not.toThrow();
  expect(() => stopProcess(Number.NaN)).toThrow(RangeError);
  expect(() => stopProcess(0)).toThrow(RangeError);
  expect(() => stopProcess(-1)).toThrow(RangeError);

  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000);"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    stopProcess(child.pid);
    await child.exited;
    // Process has already exited: a second stop must tolerate ESRCH.
    expect(() => stopProcess(child.pid)).not.toThrow();
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
});
