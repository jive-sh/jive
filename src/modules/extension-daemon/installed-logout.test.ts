import { expect, test } from "bun:test";
import * as e from "effect";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { DAEMON_NAME, NATIVE_HOST_COMMAND_NAME, PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { fileIdentity } from "@/modules/caller-chain/peer-program";
import { extensionIdOf } from "./native-messaging/extension-id";
import { encodeFrame, FrameReader } from "./native-messaging/framing";
import { EXTENSION_PUBLIC_KEY, ResponseEnvelope } from "./protocol";

const root = path.resolve(import.meta.dir, "../../..");
const base = path.join(root, "dist", "base");
const built = existsSync(path.join(base, "postinstall.cjs"));
if (!built && process.env["CI"] !== undefined) throw new Error(`Missing ${base}/postinstall.cjs. CI must build Jive before auditing it.`);

const origin = `chrome-extension://${extensionIdOf(EXTENSION_PUBLIC_KEY)}/`;
const decodeAnswer = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(ResponseEnvelope));

test.skipIf(!built || process.platform === "win32")("only the installed native host and CLI can sign out through the daemon socket", async () => {
  // A macOS socket path must fit in 104 bytes, including the terminator.
  const home = realpathSync(mkdtempSync(path.join(root, "node_modules", "jl-")));
  const paths = jiveHomePaths(home);
  const environment = {
    cwd: home,
    env: { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] },
    timeout: 20_000,
    killSignal: "SIGKILL",
  };
  try {
    mkdirSync(paths.jiveHome, { mode: 0o700 });
    // As in the build's local install, let the shipped installer link every command to this platform's
    // binary. Repair mode skips OS registration and shell completion.
    cpSync(base, home, { recursive: true });
    const platform = `${process.platform}-${process.arch}`;
    const dependency = path.join(home, "node_modules", `${PACKAGE_NAME}-${platform}`);
    mkdirSync(path.dirname(dependency), { recursive: true });
    cpSync(path.join(root, "dist", platform), dependency, { recursive: true });
    const install = Bun.spawn([process.execPath, path.join(home, "postinstall.cjs"), "--repair-only"], {
      ...environment, stdin: "ignore", stdout: "ignore", stderr: "inherit",
    });
    expect(await install.exited).toBe(0);
    const installed = path.join(home, "bin");
    const executable = fileIdentity(path.join(installed, DAEMON_NAME));
    expect(fileIdentity(path.join(installed, TOOL_NAME))).toEqual(executable);
    expect(fileIdentity(path.join(installed, NATIVE_HOST_COMMAND_NAME))).toEqual(executable);

    // The socket server resolves its installed peers beside process.execPath.
    const runtime = path.join(installed, "bun");
    copyFileSync(process.execPath, runtime);
    chmodSync(runtime, 0o755);

    // A second installation can run the same commands under the same names, but it is a different file.
    const other = path.join(home, "other");
    mkdirSync(other);
    copyFileSync(path.join(installed, TOOL_NAME), path.join(other, TOOL_NAME));
    chmodSync(path.join(other, TOOL_NAME), 0o755);
    linkSync(path.join(other, TOOL_NAME), path.join(other, NATIVE_HOST_COMMAND_NAME));
    expect(fileIdentity(path.join(other, TOOL_NAME))).not.toEqual(executable);

    const fromHost = async ({ directory, request }: { directory: string; request: "SignOut" | "SignOutAndConfirm" }) => {
      const child = Bun.spawn([path.join(directory, NATIVE_HOST_COMMAND_NAME), origin], {
        ...environment, stdin: "pipe", stdout: "pipe", stderr: "inherit",
      });
      try {
        const requestId = "extension-v1";
        child.stdin.write(encodeFrame(JSON.stringify({ protocolVersion: 1, requestId, request: { _tag: request } })));
        await child.stdin.flush();
        const reader = child.stdout.getReader();
        const frames = new FrameReader();
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Native host closed before replying");
          const [frame] = frames.push(chunk.value);
          if (frame === undefined) continue;
          const answer = decodeAnswer(frame);
          expect(answer.requestId).toBe(requestId);
          return answer.response;
        }
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    };
    const logout = async (directory: string) => {
      const child = Bun.spawn([path.join(directory, TOOL_NAME), "user", "logout"], {
        ...environment, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      try {
        const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { exitCode, stdout, stderr };
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    };

    const daemon = Bun.spawn([runtime, path.join(import.meta.dir, "installed-logout.fixture.ts")], {
      ...environment, timeout: 60_000, stdin: "pipe", stdout: "pipe", stderr: "inherit",
    });
    try {
      expect((await daemon.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("!"));
      const session = Buffer.from(JSON.stringify({ sessionToken: "fixture-only", expiresAt: Date.now() + 60_000 }));
      writeFileSync(paths.sessionFile, session, { mode: 0o600 });
      expect((await fromHost({ directory: other, request: "SignOut" }))._tag).toBe("Refused");
      expect(readFileSync(paths.sessionFile).equals(session)).toBe(true);
      const denied = await logout(other);
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain("This program cannot sign out");
      expect(readFileSync(paths.sessionFile).equals(session)).toBe(true);

      expect((await fromHost({ directory: installed, request: "SignOutAndConfirm" }))._tag).toBe("Failed");
      expect(readFileSync(paths.sessionFile).equals(session)).toBe(true);
      expect(await fromHost({ directory: installed, request: "SignOut" })).toEqual({ _tag: "SignedOut" });
      expect(existsSync(paths.sessionFile)).toBe(false);

      writeFileSync(paths.sessionFile, session, { mode: 0o600 });
      const confirmed = await logout(installed);
      expect(confirmed.exitCode).toBe(0);
      expect(confirmed.stdout).toContain("Signed out of Jive on this machine");
      expect(existsSync(paths.sessionFile)).toBe(false);

      // Even the right inode and command name cannot stand in for a missing installed host.
      renameSync(path.join(installed, NATIVE_HOST_COMMAND_NAME), path.join(other, NATIVE_HOST_COMMAND_NAME));
      writeFileSync(paths.sessionFile, session, { mode: 0o600 });
      expect((await fromHost({ directory: other, request: "SignOut" }))._tag).toBe("Refused");
      expect(readFileSync(paths.sessionFile).equals(session)).toBe(true);

      daemon.stdin.end();
      expect(await daemon.exited).toBe(0);
      expect(await Bun.file(path.join(home, "exchanges.json")).json()).toEqual([
        { cli: false, host: false, request: "SignOut", response: "Refused", matched: true },
        { cli: false, host: false, request: "SignOutAndConfirm", response: "Refused", matched: true },
        { cli: false, host: true, request: "SignOut", response: "SignedOut", matched: true },
        { cli: true, host: false, request: "SignOutAndConfirm", response: "SessionRemoved", matched: true },
        { cli: false, host: false, request: "SignOut", response: "Refused", matched: true },
      ]);
    } finally {
      if (daemon.exitCode === null) daemon.kill();
      await daemon.exited;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
