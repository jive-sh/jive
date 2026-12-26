import { expect, test } from "bun:test";
import { basename } from "node:path";
import { realpathSync } from "node:fs";
import { executableNamesOf } from "./program-names";

test("the kernel identifies the executable even when the caller supplies a different argv[0] and a credential", async () => {
  const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)", "synthetic-credential"], {
    argv0: "synthetic-launch-name",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    const names = executableNamesOf(child.pid);
    expect(names.slice(-1)).toEqual([basename(realpathSync(process.execPath))]);
    expect(names).not.toContain("synthetic-launch-name");
    expect(names).not.toContain("synthetic-credential");
  } finally {
    child.kill();
    await child.exited;
  }
});

test("an unreadable caller has no executable chain", () => {
  expect(executableNamesOf(2 ** 30)).toEqual([]);
});
