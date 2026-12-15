import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { userInfo } from "node:os";
import * as path from "node:path";
import { SIGNING_COMMAND_NAME, SSH_COMMAND_NAME } from "@/constants";
import { startTestSshd } from "@/test-sshd";

function* installWrapper(command: typeof SSH_COMMAND_NAME | typeof SIGNING_COMMAND_NAME) {
  const fs = yield* e.FileSystem.FileSystem;
  const os = yield* OSPlatform;
  const root = path.resolve(import.meta.dir, "../../..");
  // Keep the installed binaries outside the checkout and both Unix socket paths short on macOS.
  const scratch = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({
    directory: process.env["RUNNER_TEMP"] ?? path.dirname(root), prefix: "js-",
  }));
  const home = path.join(scratch, "h");
  yield* fs.makeDirectory(home, { mode: 0o700 });
  const env = { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] };
  const runtime = path.join(home, "bun");
  const wrapper = path.join(home, command);
  const platform = process.platform + "-" + process.arch;
  yield* fs.copyFile(process.execPath, runtime);
  yield* fs.copyFile(path.join(root, "dist", platform, "multi-call-binary"), wrapper);
  yield* fs.chmod(runtime, 0o755);
  yield* fs.chmod(wrapper, 0o755);
  const run = (port?: number) => os.spawnProcess({
    command: runtime, args: [path.join(import.meta.dir, "installed-ssh.fixture.ts"), port === undefined ? command : String(port), userInfo().username],
    cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeoutMs: 70_000,
  });
  return { scratch, home, env, run };
}

test.skipIf(process.env["CI"] !== "true")("the built jive-ssh-sign signs binary stdin through the installed organization agent", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const { home, run } = yield* installWrapper(SIGNING_COMMAND_NAME);
    const result = yield* run();
    const log = path.join(home, "client.events");
    const diagnostics = (yield* fs.exists(log)) ? yield* fs.readFileString(log) : "No signing result.";
    expect({ exitCode: result.exitCode, stdout: result.stdout.length, stderr: result.stderr.length }, diagnostics)
      .toEqual({ exitCode: 0, stdout: 0, stderr: 0 });
    expect(diagnostics, diagnostics).toContain("Completed stdin signing checks");
  }), e.Effect.scoped, e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 90_000);

test.skipIf(process.env["CI"] !== "true")("the built jive-ssh authenticates to a pinned OpenSSH server with the selected organization", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const { scratch, home, env, run } = yield* installWrapper(SSH_COMMAND_NAME);
    const sshdDir = path.join(scratch, "sshd");
    yield* fs.makeDirectory(sshdDir, { mode: 0o700 });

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
      `AuthorizedKeysFile "${path.join(home, "authorized_keys")}"`, "PidFile none", "LogLevel DEBUG3",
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
    // The parent owns sshd even if the copied runtime times out. Reap it before reading its log.
    const result = yield* e.Effect.scoped(e.Effect.gen(function* () {
      yield* e.Effect.mapError(startTestSshd({ sshdDir, port }), () => "Could not start the private SSH server.");
      return yield* run(port);
    }));
    const log = yield* fs.readFileString(path.join(sshdDir, "sshd.log"));
    // Only fixed event names and protocol numbers may leave the private fixture.
    const events = log.match(new RegExp([
      /Connection from|Accepted publickey|Failed publickey|monitor_child_preauth|monitor_child_postauth|privsep_postauth/,
      /mm_send_keystate|mm_get_keystate|monitor_apply_keystate|ssh_packet_set_state|do_setusercontext|permanently_set_uid/,
      /(?:send|receive) packet: type (?:5[0-3]|8\d|9\d)\b|Entering interactive session|server_input_channel_open/,
      /session_open|session_input_channel_req|Starting session|do_exec_no_pty|Received SIGCHLD|session_exit_message/,
      /Close session|Received disconnect|Disconnected from|Connection (?:closed|reset)|Broken pipe|fatal|signal \d+|exited with status \d+/,
      /Timeout before authentication|dispatch_run_fatal|fork of unprivileged child failed|ssh_msg_recv|Invalid argument|Bad file descriptor|Resource temporarily unavailable|Too many open files|Cannot allocate memory|timed out|Timeout|Permission denied|killed by signal [0-9]+|exited abnormally|preauth|postauth|send_rexec_state|rexec start|forked child|Could not create new audit session|child exited|Exit status [0-9]+|terminating|No such process|bad packet length|disconnected|Failed to fork/,
      /Permission denied|(?:setaudit_addr failed: )?Operation not permitted|bad ownership or modes|No such file or directory/,
    ].map(pattern => pattern.source).join("|"), "gi")) ?? [];
    const clientLog = path.join(home, "client.events");
    const startup = result.stderr.match(/Cannot find module|ModuleNotFound|SyntaxError|Expected the private SSH fixture|cannot listen|could not listen|Failed to run/gi);
    const client = (yield* fs.exists(clientLog)) ? yield* fs.readFileString(clientLog) : `No wrapper result. ${startup?.join(", ") ?? ""}`;
    const diagnostics = `${client}\nsshd events: ${events.join(", ")}`;
    expect({ exitCode: result.exitCode, stdout: result.stdout.length, stderr: result.stderr.length }, diagnostics)
      .toEqual({ exitCode: 0, stdout: 0, stderr: 0 });
    expect(events.filter(event => event === "Accepted publickey"), diagnostics).toHaveLength(2);
  }), e.Effect.scoped, e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 90_000);
