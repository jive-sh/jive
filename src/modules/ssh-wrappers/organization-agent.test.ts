import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { ChildProcessSpawner } from "effect/process";
import { OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { installedCommandPath, SSH_COMMAND_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { OrganizationConfig } from "@/modules/git/organization-config";
import type { OrganizationUse } from "@/modules/signing-agent/organization-protocol";
import { sshString } from "@/modules/signing-agent/protocol";
import { sshInvocation, sshKeygenInvocation } from "./command-line";
import { runOrganizationWrapper, type OrganizationAgent } from "./organization-agent";
import { signingRoute, transportRoute, type WrapperRoute } from "./organization-invocation";

const layer = e.Layer.mergeAll(BunServices.layer, OSPlatformImpl.Layer, e.Logger.layer([]));
const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(new TextEncoder().encode("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const key = { accountId: "member-1", organization: "acme", organizationId: "org-17", generation: 3, publicKey: publicKey(1) };
const gitIdentity = { name: "Git Author", email: "git@example.test" };
const url = "git@github.com:team/site.git";
const repository = { owner: "team", name: "site" };
const git = { gitIdentity, connectionId: "github:work", immutableId: "123", ownerImmutableId: "45" };
const digest = createHash("sha512").update("release\n").digest("hex");
const commitData = [
  "tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  "author Git Author <git@example.test> 1710000000 +0000",
  "committer Git Author <git@example.test> 1710000000 +0000", "", "Fixture commit", "",
].join("\n");
const commitDigest = createHash("sha512").update(commitData).digest("hex");

function* fixture() {
  const fs = yield* e.FileSystem.FileSystem;
  const real = yield* OSPlatform;
  const homeDirectory = yield* fs.makeTempDirectoryScoped({
    directory: path.resolve(import.meta.dir, "../../../node_modules"), prefix: "organization wrappers ",
  });
  const paths = jiveHomePaths(homeDirectory);
  const publicKeyFile = path.join(paths.sshDirectory, "acme.pub");
  const file = path.join(homeDirectory, "release.tar");
  yield* fs.makeDirectory(paths.sshDirectory, { recursive: true });
  yield* fs.writeFileString(publicKeyFile, key.publicKey + "\n");
  yield* fs.writeFileString(file, "release\n");
  const socketPath = path.join(paths.jiveHome, "a-fixture", "s");
  const executable = path.join(homeDirectory, "bin", "jive");
  const state = {
    current: { ...key }, generation: key.generation, socketPath,
    reads: 0, closed: 0, gitCommands: 0, grants: new Set<OrganizationUse["_tag"]>(),
  };
  const uses: OrganizationUse[] = [];
  const children: SpawnProcessInput[] = [];
  const platform = OSPlatformImpl.mockLayer({
    *getHomeDirectory() { return homeDirectory; },
    *getCurrentDirectory() { return homeDirectory; },
    *getExecutablePath() { return executable; },
    *spawnProcess(input) {
      if (input.command === "git") {
        state.gitCommands++;
        expect(input.cwd).toBe(homeDirectory);
        expect(input.args).not.toContain("--global");
        expect(input.args).not.toContain("--system");
        return yield* real.spawnProcess({
          ...input, env: {
            HOME: homeDirectory, PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: path.dirname(homeDirectory),
          },
        });
      }
      children.push(input);
      return { exitCode: 7, stdout: "", stderr: "" };
    },
  });
  const config = yield* e.Effect.gen(function* () {
    return new OrganizationConfig(yield* OSPlatform, { directory: homeDirectory });
  }).pipe(e.Effect.provide(platform));
  const agent: OrganizationAgent = {
    *currentKey(organization) {
      state.reads++;
      if (organization !== state.current.organization) return yield* e.Effect.fail("Refused" as const);
      return { _tag: "OrganizationAgentKey", ...state.current };
    },
    *open({ generation, use }) {
      uses.push(use);
      if (generation !== state.generation || !state.grants.has(use._tag)) return yield* e.Effect.fail("Refused" as const);
      // Only the independent authority can attest to the Git payload. The caller can set any namespace.
      if (use._tag === "GitSign" && use.digest !== commitDigest) return yield* e.Effect.fail("Refused" as const);
      yield* e.Effect.addFinalizer(() => e.Effect.sync(() => { state.closed++; }));
      return { _tag: "OrganizationAgentOpened", socketPath: state.socketPath };
    },
  };
  const inherited = { JIVE_SSH_ORG: "acme", SSH_AUTH_SOCK: paths.agentSocket };
  const run = (route: WrapperRoute, maybeAgent = e.Option.some(agent)) =>
    runOrganizationWrapper({ route, homeDirectory, inherited, maybeAgent }).pipe(e.Effect.provide(platform));
  const ssh = (args: string[], organization = "acme") =>
    transportRoute({ ...sshInvocation(args), homeDirectory, inherited: { JIVE_SSH_ORG: organization } });
  const sign = (args: string[], organization = "acme") =>
    signingRoute({ ...sshKeygenInvocation(args), homeDirectory, inherited: { JIVE_SSH_ORG: organization } });
  const selection = { accountId: key.accountId, organization: key.organization, organizationId: key.organizationId, publicKeyFile };
  const bind = function* () {
    yield* config.run(["init", "--template=", "."]);
    yield* config.run(["remote", "add", "origin", "https://github.com/team/site"]);
    yield* config.bind({
      sshProgram: installedCommandPath(executable, SSH_COMMAND_NAME),
      binding: { ...selection, ...git, repository, transport: { url } },
    });
  };
  return { fs, paths, file, homeDirectory, selection, state, children, uses, config, bind, run, ssh, sign };
}

test("a config probe needs no credentials and a missing integration never invokes the account agent", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, state, children, ssh, run, sign, selection, file } = yield* fixture();
    yield* fs.remove(selection.publicKeyFile);
    expect(yield* run(ssh(["-G", "-F", "/dev/null", "example.test"]))).toEqual(e.Option.some(7));
    expect(children[0]?.args).toContain("-G");
    expect(children[0]?.args).toContain("IdentityFile=none");
    expect(children[0]?.args).toContain(selection.publicKeyFile);
    expect(yield* run(ssh(["alex@example.test"]), e.Option.none())).toEqual(e.Option.some(255));
    expect(yield* run(sign(["-Y", "sign", "-n", "file", file]), e.Option.none())).toEqual(e.Option.some(255));
    expect(state.reads).toBe(0);
    expect(state.gitCommands).toBe(0);
    expect(children).toHaveLength(1);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("direct SSH and standalone file signing require independent live grants and never read Git config", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { state, children, uses, run, ssh, sign, selection, file, homeDirectory } = yield* fixture();
    const login = ssh(["-NL", "9000:localhost:80", "alex@example.test", "-p", "2222"]);
    const release = sign(["-Y", "sign", "-n", "file", file]);
    state.grants.add("GitTransport").add("GitSign");
    expect(yield* run(login)).toEqual(e.Option.some(255));
    expect(yield* run(release)).toEqual(e.Option.some(255));
    expect(children).toEqual([]);
    state.grants.add("Ssh").add("SignFile");
    expect(yield* run(login)).toEqual(e.Option.some(7));
    expect(yield* run(release)).toEqual(e.Option.some(7));
    expect(uses.slice(-2)).toEqual([
      { ...selection, _tag: "Ssh", user: "alex", host: "example.test", port: 2222 },
      { ...selection, _tag: "SignFile", namespace: "file", digest },
    ]);
    expect(children[0]?.args).toContain("IdentityFile=none");
    expect(children[0]?.env?.["HOME"]).toBe(homeDirectory);
    expect(children[0]?.args).toContain("UserKnownHostsFile=${HOME}/.ssh/known_hosts");
    expect(children[0]?.args).toContain("StrictHostKeyChecking=yes");
    expect(children[0]?.args).toContain("HostKeyAlgorithms=ssh-ed25519");
    expect(children[0]?.args).toContain("UpdateHostKeys=no");
    expect(children[0]?.args).toContain("9000:localhost:80");
    expect(children[1]?.args).toEqual(["-Y", "sign", "-U", "-n", "file", "-f", selection.publicKeyFile, "-O", "hashalg=sha512", "--", file]);
    expect(yield* run(sign(["-q", "-Ysign", "-nfile", "-Ohashalg=sha256", file]))).toEqual(e.Option.some(7));
    expect(uses.at(-1)).toMatchObject({ _tag: "SignFile", digest: createHash("sha256").update("release\n").digest("hex") });
    expect(children[2]?.args).toContain("hashalg=sha256");
    expect(children[2]?.args).toContain("-q");
    for (const child of children) expect(child.env?.["SSH_AUTH_SOCK"]).toBe(state.socketPath);
    state.grants.clear();
    expect(yield* run(login)).toEqual(e.Option.some(255));
    expect(yield* run(release)).toEqual(e.Option.some(255));
    expect(children).toHaveLength(3);
    expect(state.closed).toBe(3);
    expect(state.gitCommands).toBe(0);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("stdin signs the same binary bytes authorized by the scoped agent and leaves stdout to ssh-keygen", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, paths, state, children, uses, run, sign, selection } = yield* fixture();
    state.grants.add("SignFile");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const original = yield* fs.readDirectory(paths.jiveHome);
    const binary = Buffer.concat([Buffer.from([0, 255, 192, 128, 13, 10]), Buffer.alloc(150_000, 0x81), Buffer.from([0])]);
    const namespace = "release@example.test";
    for (const { hash, args, bytes } of [
      { hash: "sha512", args: [], bytes: binary },
      { hash: "sha256", args: ["-f", selection.publicKeyFile, "-Ohashalg=sha256", "-"], bytes: binary },
      { hash: "sha512", args: ["-"], bytes: Buffer.alloc(0) },
    ]) {
      const digest = createHash(hash).update(bytes).digest("hex");
      const stdin = bytes.length === 0 ? e.Stream.empty : e.Stream.make(bytes.subarray(0, 4), bytes.subarray(4));
      const replayed: Array<e.Stream.Stream<Uint8Array, e.PlatformError.PlatformError>> = [];
      const route = sign(["-q", "-Ysign", "-n", namespace, ...args], hash === "sha256" ? "other" : "acme");
      const code = yield* e.pipe(
        run(route),
        e.Effect.provide(e.Stdio.layerTest({ stdin })),
        e.Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
          ...spawner,
          exitCode: command => e.Effect.gen(function* () {
            if (command._tag !== "StandardCommand") return yield* e.Effect.die("Expected a direct ssh-keygen child");
            const { options } = command;
            expect(command.command).toBe("/usr/bin/ssh-keygen");
            expect(command.args).toEqual(["-q", "-Y", "sign", "-U", "-n", namespace, "-f", selection.publicKeyFile,
              "-O", "hashalg=" + hash, "--", "-"]);
            expect(options.env?.["SSH_AUTH_SOCK"]).toBe(state.socketPath);
            expect(options.stdout).toBe("inherit");
            expect(options.stderr).toBe("inherit");
            expect(uses.at(-1)).toEqual({ ...selection, _tag: "SignFile", namespace, digest });
            expect(yield* fs.readDirectory(paths.jiveHome)).toEqual(original);
            const input = options.stdin;
            if (!input || typeof input === "string" || "stream" in input) return yield* e.Effect.die("Expected a byte stream");
            replayed.push(input);
            let offset = 0;
            yield* e.Stream.runForEach(input, chunk => e.Effect.sync(() => {
              expect(chunk.length).toBeLessThanOrEqual(64 * 1024);
              expect(bytes.subarray(offset, offset + chunk.length).equals(chunk)).toBe(true);
              offset += chunk.length;
            }));
            expect(offset).toBe(bytes.length);
            return ChildProcessSpawner.ExitCode(7);
          }),
        }),
      );
      expect(code).toEqual(e.Option.some(7));
      expect(replayed).toHaveLength(1);
      expect(e.Result.isFailure(yield* e.Effect.result(e.Stream.runDrain(replayed[0]!)))).toBe(true);
      expect(yield* fs.readDirectory(paths.jiveHome)).toEqual(original);
    }
    expect(state.gitCommands).toBe(0);
    expect(state.closed).toBe(3);
    expect(children).toEqual([]);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("incomplete stdin and a login change before authorization fail closed without leaving a copy", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, paths, state, uses, children, run, sign } = yield* fixture();
    state.grants.add("SignFile");
    const original = yield* fs.readDirectory(paths.jiveHome);
    const route = sign(["-Ysign", "-nfile", "-"]);
    const failed = e.Stream.concat(e.Stream.make(Buffer.from("prefix")), e.Stream.fail(
      e.PlatformError.badArgument({ module: "Stdio", method: "stdin" }),
    ));
    expect(yield* run(route).pipe(e.Effect.provide(e.Stdio.layerTest({ stdin: failed })))).toEqual(e.Option.some(255));
    expect(uses).toEqual([]);
    const changed = e.Stream.fromEffect(e.Effect.sync(() => {
      state.generation++;
      return Buffer.from("release\n");
    }));
    expect(yield* run(route).pipe(e.Effect.provide(e.Stdio.layerTest({ stdin: changed })))).toEqual(e.Option.some(255));
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ _tag: "SignFile", namespace: "file", digest });
    expect(children).toEqual([]);
    expect(state.closed).toBe(0);
    expect(yield* fs.readDirectory(paths.jiveHome)).toEqual(original);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("a failed ssh-keygen launch closes the agent and keeps stdin and diagnostics private", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, paths, state, children, run, sign } = yield* fixture();
    state.grants.add("SignFile");
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const original = yield* fs.readDirectory(paths.jiveHome);
    const messages: string[] = [];
    const marker = "private fixture bytes";
    const stdin = e.Stream.fromEffect(e.Effect.gen(function* () {
      expect(yield* fs.readDirectory(paths.jiveHome)).toEqual(original);
      return Buffer.from(marker);
    }));
    const result = yield* e.pipe(
      run(sign(["-Ysign", "-nfile"])),
      e.Effect.provide(e.Stdio.layerTest({ stdin })),
      e.Effect.provide(e.Logger.layer([e.Logger.make(({ message }) => { messages.push(String(message)); })])),
      e.Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
        ...spawner,
        exitCode: () => e.Effect.fail(e.PlatformError.badArgument({
          module: "ChildProcess", method: "spawn", description: marker,
        })),
      }),
    );
    expect(result).toEqual(e.Option.some(255));
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toContain(marker);
    expect(state.closed).toBe(1);
    expect(children).toEqual([]);
    expect(yield* fs.readDirectory(paths.jiveHome)).toEqual(original);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("an owner file grant cannot authorize a Git signature on stdin", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { state, uses, children, run, sign, bind, selection } = yield* fixture();
    state.grants.add("SignFile");
    const route = sign(["-Ysign", "-ngit", "-f", selection.publicKeyFile, "-"], "other");
    const stdin = e.Stdio.layerTest({ stdin: e.Stream.make(Buffer.from(commitData)) });
    expect(yield* run(route).pipe(e.Effect.provide(stdin))).toEqual(e.Option.some(255));
    expect(uses).toEqual([]);
    yield* bind();
    expect(yield* run(route).pipe(e.Effect.provide(stdin))).toEqual(e.Option.some(255));
    expect(uses).toEqual([{ ...selection, ...git, _tag: "GitSign", url, digest: commitDigest }]);
    expect(children).toEqual([]);
    expect(state.closed).toBe(0);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))), 30_000);

test("a renamed organization, unknown name, login change, stale key or substituted file cannot select an identity", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, state, children, uses, run, ssh, selection, paths } = yield* fixture();
    const file = selection.publicKeyFile;
    const login = ssh(["alex@example.test"]);
    state.grants.add("Ssh");
    expect(yield* run(ssh(["alex@example.test"], "unknown"))).toEqual(e.Option.some(255));
    state.current.organization = "renamed";
    expect(yield* run(login)).toEqual(e.Option.some(255));
    state.current.organization = key.organization;
    state.generation++;
    expect(yield* run(login)).toEqual(e.Option.some(255));
    state.generation = key.generation;
    state.socketPath = paths.agentSocket;
    expect(yield* run(login)).toEqual(e.Option.some(255));
    expect(uses).toHaveLength(2);
    yield* fs.writeFileString(file, publicKey(2) + "\n");
    expect(yield* run(login)).toEqual(e.Option.some(255));
    yield* fs.writeFileString(file, key.publicKey + "\n");
    const other = path.join(paths.sshDirectory, "other.pub");
    yield* fs.link(file, other);
    expect(yield* run(login)).toEqual(e.Option.some(255));
    yield* fs.remove(file);
    yield* fs.symlink(other, file);
    expect(yield* run(login)).toEqual(e.Option.some(255));
    yield* fs.remove(file);
    yield* fs.rename(other, path.join(paths.sshDirectory, "ACME.pub"));
    expect(yield* run(login)).toEqual(e.Option.some(255));
    // On a case-sensitive filesystem both spellings now exist. On a folding filesystem only the wrong one does.
    yield* fs.writeFileString(file, key.publicKey + "\n");
    expect(yield* run(login)).toEqual(e.Option.some(255));
    const moved = paths.sshDirectory + "-moved";
    yield* fs.rename(paths.sshDirectory, moved);
    yield* fs.rename(path.join(moved, "ACME.pub"), path.join(moved, "acme.pub"));
    yield* fs.symlink(moved, paths.sshDirectory);
    expect(yield* run(login)).toEqual(e.Option.some(255));
    expect(uses).toHaveLength(2);
    expect(children).toEqual([]);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("a key changed during authorization closes the scoped agent before starting OpenSSH", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, state, children, run, ssh, selection } = yield* fixture();
    const agent: OrganizationAgent = {
      *currentKey() { return { _tag: "OrganizationAgentKey", ...key }; },
      *open() {
        yield* e.Effect.addFinalizer(() => e.Effect.sync(() => { state.closed++; }));
        yield* e.Effect.orDie(fs.writeFileString(selection.publicKeyFile, publicKey(2) + "\n"));
        return { _tag: "OrganizationAgentOpened", socketPath: state.socketPath };
      },
    };
    expect(yield* run(ssh(["alex@example.test"]), e.Option.some(agent))).toEqual(e.Option.some(255));
    expect(children).toEqual([]);
    expect(state.closed).toBe(1);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))));

test("one repo-local key overrides the shell for Git, with current author, account, repository and operation checked separately", () =>
  e.Effect.runPromise(e.Effect.gen(function* () {
    const { fs, state, uses, children, run, bind, config, ssh, sign, selection, file, homeDirectory, paths } = yield* fixture();
    yield* bind();
    const input = path.join(homeDirectory, "commit");
    yield* fs.writeFileString(input, commitData);
    const local = (name: string) => config.run(["config", "--local", "--get", name]);
    const selected = (yield* local("user.signingKey")).trim();
    expect(selected).toBe(selection.publicKeyFile);
    expect((yield* local("core.sshCommand"))).toContain(selected);
    expect((yield* local("gpg.ssh.program")).trim()).toBe(path.join(homeDirectory, "bin", "jive-ssh-sign"));
    const fetch = ssh(["-i", selected, "-o", "IdentitiesOnly=yes", "git@github.com", "git-upload-pack 'team/site.git'"], "dance");
    const commit = sign(["-Y", "sign", "-n", "git", "-f", selected, input], "dance");
    state.grants.add("GitTransport").add("GitSign");
    expect(yield* run(fetch)).toEqual(e.Option.some(7));
    expect(yield* run(commit)).toEqual(e.Option.some(7));
    expect(uses).toEqual([
      { ...selection, ...git, _tag: "GitTransport", url, operation: "fetch" },
      { ...selection, ...git, _tag: "GitSign", url, digest: commitDigest },
    ]);
    expect(yield* run(sign(["-Y", "sign", "-n", "git", "-f", selected, file]))).toEqual(e.Option.some(255));
    expect(uses.at(-1)).toMatchObject({ _tag: "GitSign", digest });
    expect(yield* run(ssh(["-i", selected, "git@github.com", "git-upload-pack 'team/other.git'"]))).toEqual(e.Option.some(255));
    expect(yield* run(sign(["-Y", "sign", "-n", "git", "-f", paths.accountPublicKeyFile, file]))).toEqual(e.Option.some(255));
    state.current.accountId = "member-2";
    expect(yield* run(fetch)).toEqual(e.Option.some(255));
    state.current = { ...key, organizationId: "org-99" };
    expect(yield* run(commit)).toEqual(e.Option.some(255));
    state.current = { ...key };
    yield* config.run(["config", "--local", "remote.origin.url", "git@github.com:team/other.git"]);
    expect(yield* run(fetch)).toEqual(e.Option.some(255));
    expect(uses).toHaveLength(3);
    expect(children).toHaveLength(2);
    expect(state.closed).toBe(2);
  }).pipe(e.Effect.scoped, e.Effect.provide(layer))), 30_000);
