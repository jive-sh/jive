import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { version } from "../../package.json";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { getPeerPidFromFd } from "@/modules/caller-chain/peer-process";
import { fileIdentity, isInstalledJive, peerProgramOfPid } from "@/modules/caller-chain/peer-program";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { acme, runDeclaredGit, studio } from "@/modules/jive-server/declared-git-fixture";
import { OperatorFixture } from "@/modules/jive-server/operator-fixture";
import { job } from "./pipeline";

const root = path.resolve(import.meta.dir, "../..");
const scratch = { directory: path.join(root, "node_modules"), prefix: ".jc-" };
const host = e.Layer.provideMerge(OSPlatformImpl.Layer, BunServices.layer);
let binary: string;

function expectPublic(output: string) {
  expect(/fixture-\w+-secret|membershipCheck|private diagnostic|eyJ[\w-]+\./.test(output)).toBe(false);
}

/** Each test installs the same build in a new home. Only the publishing commands receive a synthetic job identity. */
function* install() {
  const fs = yield* e.FileSystem.FileSystem;
  const os = yield* OSPlatform;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped(scratch));
  const cwd = path.join(home, "workspace");
  const executable = path.join(home, "jive");
  const paths = jiveHomePaths(home);
  yield* fs.link(binary, executable);
  yield* fs.makeDirectory(cwd);
  yield* fs.makeDirectory(paths.jiveHome, { mode: 0o700 });
  const env = {
    HOME: home, TMPDIR: home, PATH: process.env["PATH"], CI: "true", JIVE_SSH_ORG: studio.name,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "none", GIT_TERMINAL_PROMPT: "0",
  };
  // Do not let workspace discovery walk up into the checkout containing this test.
  const git = (args: string[]) => os.spawnProcess({ command: "git", args, cwd, env, timeoutMs: 10_000 });
  expect((yield* git(["init", "--quiet"])).exitCode).toBe(0);
  function* run({ args, identity = false, command = executable }: {
    readonly args: readonly string[]; readonly identity?: boolean; readonly command?: string;
  }) {
    const result = yield* os.spawnProcess({ command, args, cwd, env: identity ? { ...env, ...job } : env, timeoutMs: 15_000 });
    expectPublic(result.stdout + result.stderr);
    return result;
  }
  const jive = fileIdentity(executable);
  const serve = (fetch: typeof globalThis.fetch) => e.pipe(
    serveExtensionDaemon(paths.daemonSocket, fd => {
      if (typeof fd !== "number") return false;
      try {
        return isInstalledJive({ peer: peerProgramOfPid(getPeerPidFromFd(fd)), jive });
      } catch {
        return false;
      }
    }),
    e.Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return { fs, home, cwd, paths, executable, env, git, run, serve };
}

describe.skipIf(process.env["CI"] !== "true" || process.platform === "win32")("compiled organization CLI", () => {
  const scope = e.Scope.makeUnsafe();
  beforeAll(() => e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped(scratch);
    binary = path.join(directory, "jive");
    yield* (yield* OSPlatform).compileExecutable({
      root, entrypoint: path.join(import.meta.dir, "organization.ts"), outfile: binary,
      target: "bun-" + process.platform + "-" + process.arch,
    });
    yield* fs.chmod(binary, 0o755);
  }), e.Effect.provide(host), e.Scope.provide(scope),
  e.Effect.onError(cause => e.Scope.close(scope, e.Exit.failCause(cause))))), 90_000);
  afterAll(() => e.Effect.runPromise(e.Scope.close(scope, e.Exit.void)));

  test("grouped commands, completion and usage errors share the organization command tree", () =>
    e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
      const { run } = yield* install();
      expect(yield* run({ args: ["--version"] })).toEqual({ exitCode: 0, stdout: version + "\n", stderr: "" });
      const login = yield* run({ args: ["user", "login", "--help"] });
      expect(login.stdout).toContain("~/.jive/ssh/<org>.pub");
      expect(login.stdout).toContain("--cicd");
      expect((yield* run({ args: ["init", "--help"] })).stdout).toContain("Each connection supplies the author");
      expect((yield* run({ args: ["--compgen", "pkg", ""] })).stdout).toMatch(/^load\t/m);
      const help = yield* run({ args: ["pkg", "load", "--help"] });
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toStartWith("Usage: jive pkg load <choice>");
      expect(yield* run({ args: ["pkg", "load", "team", ".."] })).toEqual({
        exitCode: 2, stdout: "", stderr: help.stdout + "ERROR: Give a GitHub owner and repository name\n",
      });
      const org = yield* run({ args: ["org", "acme", "--help"] });
      for (const name of ["connector", "resource", "workflow"]) expect(org.stdout).toContain("  " + name);
      const invalid = yield* run({ args: ["org", "acme", "resource", "git-host.site", "get", "--input", "[]"] });
      expect(invalid.exitCode).toBe(2);
      expect(invalid.stdout).toBe("");
      expect(invalid.stderr).toStartWith(org.stdout + "ERROR: Give --input a JSON object");
    }), e.Effect.scoped, e.Effect.provide(host))), 30_000);

  test("only the installed peer can read an organization resource and each call needs current access", () =>
    runDeclaredGit(function* ({ daemon, directory }) {
      // Disable the source fixture's simulated peer. The binary uses its own socket with kernel peer checks.
      directory.installed = false;
      yield* e.pipe(e.Effect.gen(function* () {
        const { run, home, executable, fs, serve } = yield* install();
        const operator = new OperatorFixture();
        operator.role = "member";
        operator.session = directory.session;
        yield* serve(operator.fetch);
        const alias = path.join(home, "other");
        yield* fs.link(executable, alias);
        const args = ["--compgen", "org", ""];
        expect(yield* run({ command: alias, args })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
        expect(operator.history).toEqual([]);
        expect(yield* run({ args })).toEqual({ exitCode: 0, stdout: "acme\n", stderr: "" });
        // This daemon has no organization key directory. Login must stop before opening a browser.
        const login = yield* run({ args: ["user", "login"] });
        expect(login.exitCode).toBe(1);
        expect(login.stderr).toContain("could not start an organization sign-in");
        const get = ["org", "acme", "resource", "git-host.site", "get"];
        expect(yield* run({ args: get })).toEqual({
          exitCode: 0, stderr: "",
          stdout: '{"id":"team/web","organization":"Team","name":"Web","immutableId":"42","ownerImmutableId":"17"}\n',
        });
        const reads = () => operator.commands.filter(call => call.path === "namedResources:call").length;
        expect(reads()).toBe(2);
        operator.fault = "owner moved";
        const transferred = yield* run({ args: get });
        expect(transferred.exitCode).toBe(1);
        expect(transferred.stdout).toBe("");
        expect(reads()).toBeGreaterThan(2);
        const beforeRevocation = reads();
        operator.fault = "";
        operator.live = false;
        const denied = yield* run({ args: get });
        expect(denied.exitCode).toBe(1);
        expect(denied.stdout).toBe("");
        expect(denied.stderr).toContain("could not confirm the resource and its connection");
        expect(reads()).toBe(beforeRevocation);
        expect(operator.violations).toEqual([]);
      }), e.Effect.scoped, e.Effect.provideService(modules.extensionDaemon, daemon), e.Effect.provide(host));
    }), 30_000);

  test("init selects a declared connection despite the shell default and refuses read-only setup", () =>
    runDeclaredGit(function* ({ daemon, directory }) {
      directory.installed = false;
      yield* e.pipe(e.Effect.gen(function* () {
        const { cwd, env, executable, fs, git, paths, run, serve } = yield* install();
        yield* serve(directory.fetch);
        expect((yield* git(["remote", "add", "origin", "https://github.com/team/site"])).exitCode).toBe(0);
        const config = path.join(cwd, ".git", "config");
        const before = yield* fs.readFileString(config);
        const skipped = yield* run({ args: ["pkg", "load", "team", "deploy-only"] });
        expect(skipped.exitCode).toBe(0);
        expect(skipped.stdout.match(/Skipping Git setup and fetch for team\/deploy-only/g)).toHaveLength(1);
        const ambiguous = yield* run({ args: ["pkg", "load", "team", "site"] });
        expect(ambiguous.exitCode).toBe(1);
        expect(ambiguous.stderr).toContain("A terminal is required to choose Git host connections for team/site");
        expect(directory.calls).toContain("gitSetup:tree");
        expect(directory.checkedConnections).toEqual([]);

        const prompt = "Enter one number per row in order, separated by spaces:";
        let output = "";
        let answered = false;
        const exitCode = yield* e.Effect.promise(async () => {
          const decoder = new TextDecoder();
          await using terminal = new Bun.Terminal({
            data(pty, chunk) {
              output += decoder.decode(chunk, { stream: true });
              if (!answered && output.includes(prompt)) {
                answered = true;
                pty.write("1\n");
              }
            },
          });
          return await Bun.spawn([executable, "init"], { cwd, env, terminal, timeout: 15_000, killSignal: "SIGKILL" }).exited;
        });
        expectPublic(output);
        expect(output.split(prompt)).toHaveLength(2);
        expect(output).toContain("1. acme / forge:a (Ada Author <ada@acme.example>)");
        expect(output).toContain("2. studio / forge:b (Mo Author <mo@studio.example>)");
        expect(exitCode).toBe(1);
        expect(directory.checkedConnections).toEqual([acme.connectionId]);

        directory.members = [acme];
        const single = yield* run({ args: ["init"] });
        expect(single.exitCode).toBe(1);
        expect(single.stderr).toContain("could not confirm Git signing and SSH transport permissions");
        expect(directory.checkedConnections).toEqual([acme.connectionId, acme.connectionId]);
        directory.fault = "undeclared";
        const setup = yield* run({ args: ["init"] });
        expect(setup.exitCode).toBe(0);
        expect(setup.stdout).toContain("Setting up the workspace at " + cwd);
        expect(setup.stdout.match(/Skipping Git setup and fetch for team\/site/g)).toHaveLength(1);
        directory.signedIn = false;
        const signedOut = yield* run({ args: ["init"] });
        expect(signedOut.exitCode).toBe(1);
        expect(signedOut.stderr).toContain("could not confirm your sign-in and organization memberships");
        expect(directory.checkedConnections).toHaveLength(2);
        expect(directory.calls).not.toContain("ssh:sign");
        expect(yield* fs.readFileString(config)).toBe(before);
        expect(yield* fs.exists(path.join(cwd, ".gitmodules"))).toBe(false);
        expect(yield* fs.exists(path.join(cwd, "packages"))).toBe(false);
        expect(yield* fs.exists(paths.accountPublicKeyFile)).toBe(false);
      }), e.Effect.scoped, e.Effect.provideService(modules.extensionDaemon, daemon), e.Effect.provide(host));
    }), 60_000);

  test("legacy deployment and registry jobs keep their separate credentials and JSON output", () =>
    e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
      const { run, paths, fs } = yield* install();
      const login = ["login", "--cicd"];
      const deploy = ["provision", "convex-deployment", "acme"];
      const missing = yield* run({ args: login });
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("ACTIONS_ID_TOKEN_REQUEST_URL");
      const unsigned = yield* run({ args: deploy });
      expect(unsigned.exitCode).toBe(1);
      expect(unsigned.stderr).toContain("jive login --cicd");
      expect(yield* fs.exists(paths.sessionFile)).toBe(false);
      const signedIn = yield* run({ args: login, identity: true });
      expect(signedIn.exitCode).toBe(0);
      expect(signedIn.stdout).toContain("Signed in to Jive until");
      const registry = ["provision", "connector-package-registry", "@acme/example", "--instance", '{"packageName":"@acme/example"}'];
      expect(yield* run({ args: registry, identity: true })).toEqual({
        exitCode: 0, stdout: "{}\n", stderr: "jive: connector-package-registry @acme/example is ready (npm)\n",
      });
      const missingJob = yield* run({ args: registry });
      expect(missingJob.exitCode).toBe(1);
      expect(missingJob.stdout).toBe("");
      expect(missingJob.stderr).toContain("ACTIONS_ID_TOKEN_REQUEST_URL");
      expect(yield* run({ args: deploy })).toEqual({
        exitCode: 0, stdout: '{"url":"https://acme.invalid"}\n', stderr: "jive: convex-deployment acme is ready (deployment)\n",
      });
      expect((yield* run({ args: ["user", ...login], identity: true })).exitCode).toBe(0);
      expect(yield* fs.exists(paths.accountPublicKeyFile)).toBe(false);
    }), e.Effect.scoped, e.Effect.provide(host))), 30_000);
});
