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
    const scratch = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".ssh-ci-" }));
    const home = path.join(scratch, "h");
    const sshdDir = path.join(scratch, "sshd");
    yield* fs.makeDirectory(home, { mode: 0o700 });
    yield* fs.makeDirectory(sshdDir, { mode: 0o700 });
    const env = { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] };
    const runtime = path.join(home, "bun");
    const wrapper = path.join(home, SSH_COMMAND_NAME);
    const platform = process.platform + "-" + process.arch;
    yield* fs.copyFile(process.execPath, runtime);
    yield* fs.copyFile(path.join(root, "dist", platform, "multi-call-binary"), wrapper);
    yield* fs.chmod(runtime, 0o755);
    yield* fs.chmod(wrapper, 0o755);

    const hostKey = path.join(sshdDir, "host_key");
    const generated = yield* os.spawnProcess({
      command: "/usr/bin/ssh-keygen", args: ["-q", "-t", "ed25519", "-N", "", "-f", hostKey], cwd: home, env,
    });
    expect(generated.exitCode).toBe(0);
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    const ssh = path.join(home, ".ssh");
    yield* fs.makeDirectory(ssh, { mode: 0o700 });
    const pin = yield* fs.readFileString(hostKey + ".pub");
    yield* fs.writeFileString(path.join(ssh, "known_hosts"), `[127.0.0.1]:${port} ${pin}`, { mode: 0o600 });
    const configFile = path.join(sshdDir, "sshd_config");
    const config = [
      `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey "${hostKey}"`,
      `AuthorizedKeysFile "${path.join(home, "authorized_keys")}"`, "PidFile none",
      "StrictModes no", "UsePAM no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
      "PermitUserRC no", "DisableForwarding yes", "AuthenticationMethods publickey", "",
    ].join("\n");
    yield* fs.writeFileString(configFile, config, { mode: 0o600 });
    const settings = yield* os.spawnProcess({
      command: "/usr/sbin/sshd", args: ["-T", "-f", configFile],
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeoutMs: 10_000,
    });
    expect(settings.exitCode).toBe(0);
    // Match the direct client fixture on OpenSSH versions with per-source penalties.
    if (/^persourcepenalties /im.test(settings.stdout)) {
      yield* fs.writeFileString(configFile, config + "PerSourcePenaltyExemptList 127.0.0.1\n");
    }
    yield* startTestSshd({ sshdDir, port });
    const result = yield* os.spawnProcess({
      command: runtime, args: [path.join(import.meta.dir, "installed-ssh.fixture.ts"), String(port)],
      cwd: home, env, timeoutMs: 70_000,
    });
    const log = yield* fs.readFileString(path.join(sshdDir, "sshd.log"));
    // Keep the order of server events on failure without printing keys, usernames or command lines.
    const events = log.match(
      /Accepted publickey|Failed publickey|Starting session|Close session|Received disconnect|Connection (?:closed|reset)|Permission denied|(?:setaudit_addr failed: )?Operation not permitted|bad ownership or modes|fatal|signal \d+/gi,
    ) ?? [];
    const diagnostics = `sshd events: ${events.join(", ")}`;
    expect(result, diagnostics).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(events.filter(event => event === "Accepted publickey"), diagnostics).toHaveLength(2);
  }), e.Effect.scoped, e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 90_000);
