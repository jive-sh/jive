import * as e from "effect";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";

export const startTestSshd = ({ sshdDir, port }: { readonly sshdDir: string; readonly port: number }) =>
  e.Effect.gen(function* () {
    const log = path.join(sshdDir, "sshd.log");
    const child = yield* e.Effect.acquireRelease(
      e.Effect.sync(() => Bun.spawn(["/usr/sbin/sshd", "-D", "-f", path.join(sshdDir, "sshd_config"), "-E", log], {
        cwd: sshdDir, stdin: "ignore", stdout: "ignore", stderr: "inherit",
      })),
      (sshd) => e.Effect.promise(async () => {
        if (sshd.exitCode === null && sshd.signalCode === null) sshd.kill("SIGTERM");
        await sshd.exited;
      }),
    );

    // A TCP probe could reach another process that took the port after the test released it.
    const deadline = performance.now() + 5_000;
    while (true) {
      const output = existsSync(log) ? readFileSync(log, "utf8") : "";
      if (child.exitCode !== null || child.signalCode !== null) {
        return yield* e.Effect.fail(`sshd exited before listening (${child.signalCode ?? child.exitCode}): ${output}`);
      }
      if (output.includes(`Server listening on 127.0.0.1 port ${port}.`)) return;
      if (performance.now() >= deadline) return yield* e.Effect.fail(`sshd timed out listening on port ${port}: ${output}`);
      yield* e.Effect.sleep(50);
    }
  });
