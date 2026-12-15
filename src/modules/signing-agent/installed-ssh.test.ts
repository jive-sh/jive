import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { SSH_COMMAND_NAME } from "@/constants";
import { startTestSshd } from "@/test-sshd";

test.skipIf(process.env["CI"] !== "true")("the built jive-ssh authenticates to a pinned OpenSSH server with the selected organization", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const root = path.resolve(import.meta.dir, "../../..");
    const home = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".ssh-ci-" });
    const env = { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] };
    const runtime = path.join(home, "bun");
    const wrapper = path.join(home, SSH_COMMAND_NAME);
    const platform = process.platform + "-" + process.arch;
    yield* fs.copyFile(process.execPath, runtime);
    yield* fs.copyFile(path.join(root, "dist", platform, "multi-call-binary"), wrapper);
    yield* fs.chmod(runtime, 0o755);
    yield* fs.chmod(wrapper, 0o755);

    const hostKey = path.join(home, "host_key");
    const generated = yield* os.spawnProcess({
      command: "/usr/bin/ssh-keygen", args: ["-q", "-t", "ed25519", "-N", "", "-f", hostKey], cwd: home, env,
    });
    expect(generated.exitCode).toBe(0);
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    yield* fs.makeDirectory(path.join(home, ".ssh"), { mode: 0o700 });
    const pin = yield* fs.readFileString(hostKey + ".pub");
    yield* fs.writeFileString(path.join(home, ".ssh", "known_hosts"), `[127.0.0.1]:${port} ${pin}`);
    yield* fs.writeFileString(path.join(home, "sshd_config"), [
      `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${path.join(home, "authorized_keys")}`, "PidFile none",
      "StrictModes no", "UsePAM no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
      "PermitUserRC no", "DisableForwarding yes", "AuthenticationMethods publickey", "",
    ].join("\n"));
    yield* startTestSshd({ sshdDir: home, port });
    const result = yield* os.spawnProcess({
      command: runtime, args: [path.join(import.meta.dir, "installed-ssh.fixture.ts"), String(port)],
      cwd: home, env, timeoutMs: 70_000,
    });
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(yield* fs.readFileString(path.join(home, "sshd.log"))).toContain("Accepted publickey");
  }), e.Effect.scoped, e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 90_000);
