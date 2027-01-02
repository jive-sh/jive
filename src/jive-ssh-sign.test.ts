import { expect, test } from "bun:test";
import * as path from "node:path";

/** Git reads a signature from jive-ssh-sign's stdout, so nothing else may ever be written there, a failure's report included. */

test("a defect before ssh-keygen runs leaves stdout empty, says one line on stderr without its details, and exits 1", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--preload",
      path.join(import.meta.dir, "..", "test", "inject-signing-defect.ts"),
      path.join(import.meta.dir, "entrypoints", "jive-ssh-sign.ts"),
      "-Y",
      "sign",
      "-n",
      "git",
      "-f",
      "acme.pub",
      "commit",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ stdout, stderr, exitCode }).toEqual({ stdout: "", stderr: "jive-ssh-sign: stopped by an unexpected Error\n", exitCode: 1 });
});
