/**
 * Preloaded by src/jive-ssh-sign.test.ts into jive-ssh-sign: reading its own options fails with a defect, before it asks the
 * daemon or runs ssh-keygen. The defect's message stands for what must never reach the output, as the text being signed.
 */
import { mock } from "bun:test";
import * as path from "node:path";
import * as commandLine from "../src/modules/ssh-wrappers/command-line";

await mock.module(path.join(import.meta.dir, "..", "src", "modules", "ssh-wrappers", "command-line.ts"), () => ({
  ...commandLine,
  sshKeygenOptions: () => {
    throw new Error("the text being signed");
  },
}));
