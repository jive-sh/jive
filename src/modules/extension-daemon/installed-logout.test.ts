import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { DAEMON_NAME, NATIVE_HOST_COMMAND_NAME, PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { fileIdentity } from "@/modules/caller-chain/peer-program";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { sshString } from "@/modules/signing-agent/protocol";
import { platformWithHome } from "@/test-platform";
import { extensionIdOf } from "./native-messaging/extension-id";
import { encodeFrame, FrameReader } from "./native-messaging/framing";
import { EXTENSION_PUBLIC_KEY, ResponseEnvelope } from "./protocol";

const root = path.resolve(import.meta.dir, "../../..");
const base = path.join(root, "dist", "base");
const built = existsSync(path.join(base, "postinstall.cjs"));
if (!built && process.env["CI"] !== undefined) throw new Error(`Missing ${base}/postinstall.cjs. CI must build Jive before auditing it.`);

const origin = `chrome-extension://${extensionIdOf(EXTENSION_PUBLIC_KEY)}/`;
const decodeAnswer = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(ResponseEnvelope));
const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(Buffer.from("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const organizationKey = { organization: "studio", organizationId: "org-1", publicKey: publicKey(1) };
const legacyKey = publicKey(2) + " fixture@jive.sh\n";
const unrelatedKey = publicKey(3) + " unrelated\n";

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
    chmodSync(home, 0o700);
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

    // Use real session generations and cache ownership records for each new login.
    const job = { sessionToken: "fixture-pipeline", expiresAt: Date.now() + 60_000 };
    const sessions = e.pipe(
      SessionImpl.Layer,
      e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
      e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({ *idToken() { return "fixture-identity"; } })),
      e.Layer.provideMerge(JiveServerImpl.mockLayer({ *signInPipeline() { return job; } })),
      e.Layer.provideMerge(platformWithHome(home)),
      e.Layer.provideMerge(BunServices.layer),
      e.Layer.provideMerge(e.Layer.succeed(modules.organizationKeyDirectory, {
        *publicKeys() { return [organizationKey]; },
      })),
    );
    const organizationFile = path.join(paths.sshDirectory, organizationKey.organization + ".pub");
    const unrelatedFile = path.join(paths.sshDirectory, "unmanaged.pub");
    const seedLegacyKey = () => writeFileSync(paths.accountPublicKeyFile, legacyKey, { flag: "wx", mode: 0o600 });
    const signIn = async () => {
      await e.Effect.runPromise(e.pipe(
        e.Effect.gen(function* () {
          yield* (yield* modules.session).adopt({ sessionToken: "fixture-personal", expiresAt: Date.now() + 60_000 });
        }),
        e.Effect.provide(sessions),
      ));
      seedLegacyKey();
      expect(readFileSync(organizationFile, "utf8")).toBe(organizationKey.publicKey + "\n");
      return readFileSync(paths.sessionFile);
    };
    const daemon = Bun.spawn([runtime, path.join(import.meta.dir, "installed-logout.fixture.ts")], {
      ...environment, timeout: 60_000, stdin: "pipe", stdout: "pipe", stderr: "inherit",
    });
    try {
      expect((await daemon.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("!"));
      const machineKey = readFileSync(paths.machineKeyFile);
      mkdirSync(paths.sshDirectory, { mode: 0o700 });
      writeFileSync(unrelatedFile, unrelatedKey, { flag: "wx", mode: 0o600 });
      const expectUnrelatedFiles = () => {
        expect(readFileSync(unrelatedFile, "utf8")).toBe(unrelatedKey);
        expect(readFileSync(paths.machineKeyFile).equals(machineKey)).toBe(true);
      };
      const expectSignedOut = () => {
        expect(existsSync(paths.sessionFile)).toBe(false);
        expect(existsSync(paths.accountPublicKeyFile)).toBe(false);
        expect(existsSync(organizationFile)).toBe(false);
        expect(readdirSync(paths.sshDirectory)).toEqual(["unmanaged.pub"]);
        expectUnrelatedFiles();
      };
      const expectLegacyFiles = (before: Buffer) => {
        expect(readFileSync(paths.sessionFile).equals(before)).toBe(true);
        expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe(legacyKey);
        expectUnrelatedFiles();
      };
      const expectLoginIntact = (before: Buffer) => {
        expectLegacyFiles(before);
        expect(readFileSync(organizationFile, "utf8")).toBe(organizationKey.publicKey + "\n");
      };
      const expectRefusals = async (expectUnchanged: () => void) => {
        expect((await fromHost({ directory: other, request: "SignOut" }))._tag).toBe("Refused");
        expectUnchanged();
        const denied = await logout(other);
        expect(denied.exitCode).toBe(1);
        expect(denied.stderr).toContain("This program cannot sign out");
        expectUnchanged();
        expect((await fromHost({ directory: installed, request: "SignOutAndConfirm" }))._tag).toBe("Failed");
        expectUnchanged();
      };
      const confirmLogout = async () => {
        const confirmed = await logout(installed);
        expect(confirmed.exitCode).toBe(0);
        expect(confirmed.stdout).toContain("Signed out of Jive on this machine");
      };

      // A pre-upgrade login has no generation or organization key record.
      const session = Buffer.from(JSON.stringify({ sessionToken: "fixture-only", expiresAt: Date.now() + 60_000 }));
      writeFileSync(paths.sessionFile, session, { mode: 0o600 });
      seedLegacyKey();
      await expectRefusals(() => expectLegacyFiles(session));
      expect(await fromHost({ directory: installed, request: "SignOut" })).toEqual({ _tag: "SignedOut" });
      expectSignedOut();

      // An old writer can put the same file back after logout, outside the generation lock.
      writeFileSync(paths.sessionFile, session, { mode: 0o600 });
      seedLegacyKey();
      await confirmLogout();
      expectSignedOut();

      const personal = await signIn();
      await expectRefusals(() => expectLoginIntact(personal));
      expect(await fromHost({ directory: installed, request: "SignOut" })).toEqual({ _tag: "SignedOut" });
      expectSignedOut();

      await signIn();
      await confirmLogout();
      expectSignedOut();

      // The personal session can be gone even though the daemon could not safely remove the cached key.
      await signIn();
      const extraLink = path.join(home, "linked-account.pub");
      linkSync(paths.accountPublicKeyFile, extraLink);
      const incomplete = await logout(installed);
      expect(incomplete.exitCode).toBe(1);
      expect(incomplete.stdout).not.toContain("Signed out");
      expect(incomplete.stderr).toContain("Could not remove all cached Jive SSH public keys on this machine");
      expect(incomplete.stderr).not.toContain("Could not remove the saved Jive session");
      expect(existsSync(paths.sessionFile)).toBe(false);
      expect(existsSync(organizationFile)).toBe(false);
      expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe(legacyKey);
      expectUnrelatedFiles();
      rmSync(extraLink);
      await confirmLogout();
      expectSignedOut();

      await e.Effect.runPromise(e.pipe(
        e.Effect.gen(function* () { yield* (yield* modules.session).signInAsPipeline(); }),
        e.Effect.provide(sessions),
      ));
      const pipeline = readFileSync(paths.sessionFile);
      const expectPipelineIntact = async () => {
        expect(readFileSync(paths.sessionFile).equals(pipeline)).toBe(true);
        const current = await e.Effect.runPromise(e.pipe(
          e.Effect.gen(function* () { return yield* (yield* modules.session).currentPipeline(); }),
          e.Effect.provide(sessions),
        ));
        expect(e.Option.exists(current, session => session.sessionToken === job.sessionToken)).toBe(true);
        expectUnrelatedFiles();
      };
      await confirmLogout();
      await expectPipelineIntact();
      expect(await fromHost({ directory: installed, request: "SignOut" })).toEqual({ _tag: "SignedOut" });
      await expectPipelineIntact();

      // Even the right inode and command name cannot stand in for a missing installed host.
      renameSync(path.join(installed, NATIVE_HOST_COMMAND_NAME), path.join(other, NATIVE_HOST_COMMAND_NAME));
      const replacement = await signIn();
      expect((await fromHost({ directory: other, request: "SignOut" }))._tag).toBe("Refused");
      expectLoginIntact(replacement);

      daemon.stdin.end();
      expect(await daemon.exited).toBe(0);
      const confirmedExchange = {
        cli: true, host: false, request: "SignOutAndConfirm", response: "SessionRemoved", matched: true, sshKeyCacheCleared: true,
      };
      const personalExchanges = [
        { cli: false, host: false, request: "SignOut", response: "Refused", matched: true },
        { cli: false, host: false, request: "SignOutAndConfirm", response: "Refused", matched: true },
        { cli: false, host: true, request: "SignOut", response: "SignedOut", matched: true },
        confirmedExchange,
      ];
      expect(await Bun.file(path.join(home, "exchanges.json")).json()).toEqual([
        ...personalExchanges,
        ...personalExchanges,
        { cli: true, host: false, request: "SignOutAndConfirm", response: "Failed", matched: true },
        confirmedExchange,
        confirmedExchange,
        { cli: false, host: true, request: "SignOut", response: "SignedOut", matched: true },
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
