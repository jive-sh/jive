import { afterAll, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { encodeTemplate, JiveAccount, type AbstractCreate } from "jive-abstract-abstraction";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import { jiveHomePaths } from "@/jive-home";
import { AbstractCreateCodeImpl } from "@/modules/abstract-create-code/impl";
import { AbstractsImpl } from "@/modules/abstracts/impl";
import { AbstractSource } from "@/modules/abstracts/interface";
import { BunImpl } from "@/modules/bun/impl";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { FirstCommitImpl } from "@/modules/first-commit/impl";
import type { FirstCommitOutcome, FirstCommitSelection, IFirstCommit } from "@/modules/first-commit/interface";
import { creationMarker } from "@/modules/git/first-commit";
import { GitImpl } from "@/modules/git/impl";
import { LoadOutcome } from "@/modules/git/interface";
import { InitialRepositoryImpl } from "@/modules/initial-repository/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { OrgConnectorFailed } from "@/modules/org-connectors/interface";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { OrganizationsImpl } from "@/modules/organizations/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { jive } from "@/program";
import { badPreconditions } from "@/test-refusal";

const cache = path.join(import.meta.dir, "..", "node_modules", ".cache");
mkdirSync(cache, { recursive: true });
const scratch = mkdtempSync(path.join(cache, "create-repository-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const repo = new RepoIdentifier("Acme", "Website");
const packageName = "@studio/app";
const settings = ["private", "--branch", "release/v1"];
const repository = ["--repository=Acme/Website"];
const template = ["widget", "--packageName", packageName, "--branch", "template-value", ...repository];
const optIn = ["--create-repository", ...settings];
const create = ["pkg", "create", ...optIn, ...template];
const retry = ["pkg", "create", "--retry-repository", ...settings, packageName, ...repository];
const resume = "jive pkg create --retry-repository private --branch release/v1 @studio/app --repository Acme/Website";
const replacements = { sample: "packageName", example: "branch" };
const templateFiles = encodeTemplate({ files: [{ path: "package.json", contents: '{"name":"sample","description":"example"}' }], replacements }).files;
const identity = { name: "Example", email: "author@example.test" };

function fixture(ci = false) {
  const workspaceRoot = mkdtempSync(path.join(scratch, "workspace-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const relativePath = "packages/@studio/app";
  const absolutePath = path.join(workspaceRoot, relativePath);
  const manifest = path.join(absolutePath, "package.json");
  const events: string[] = [];
  const selections: FirstCommitSelection[] = [];
  let generation = "";
  let maybeSaved = e.Option.none<FirstCommitSelection>();
  const submodule = { location: { absolutePath, relativePath }, packageName, outcome: LoadOutcome.Adopted() };
  const state: {
    hook: "ok" | "failed" | "managed" | "write";
    load: IFirstCommit["loadCreatedPackage"];
    installFails: boolean;
  } = {
    hook: "ok",
    *load() {
      return { status: "loaded", submodule } as const;
    },
    installFails: false,
  };
  const code: AbstractCreate = {
    inputs: {},
    *afterTemplate({ inputs }) {
      expect(inputs).toEqual({ packageName, branch: "template-value" });
      events.push("hook");
      if (state.hook === "write") writeFileSync(path.join(absolutePath, "README.md"), "from the hook\n", { flag: "wx" });
      if (state.hook === "failed") return yield* e.Effect.fail("Hook stopped");
      if (state.hook === "managed") yield* (yield* JiveAccount).createOrganization({ name: "studio", hosting: "managed" });
    },
  };
  const shared = e.Layer.mergeAll(
    ToolStateImpl.mockLayer({
      *assertInWorkspace() {
        return { workspaceRoot };
      },
      *findWorkspaceRoot(directory) {
        return e.Option.some(directory);
      },
    }),
    AbstractsImpl.mockLayer({
      *getWorkspaceBuild({ name }) {
        events.push("source");
        return e.Option.some({
          name,
          version: "1.0.0",
          templateFiles,
          replacements,
          hasEntrypoint: true,
          source: AbstractSource.Workspace({ directory: workspaceRoot }),
        });
      },
    }),
    AbstractCreateCodeImpl.mockLayer({
      *load() {
        return e.Option.some(code);
      },
    }),
    OrganizationsImpl.mockLayer({
      *create() {
        events.push("organization");
        return { url: "https://studio.example.test" };
      },
    }),
    DaemonClientImpl.mockLayer({
      *chooseOrganizationRepository(input) {
        expect(input).toEqual({ name: "studio", repository: { owner: "Acme", name: "Website" } });
        events.push("onboard");
        return { status: "satisfied" } as const;
      },
      *resolveGitHostOrganization() {
        return "studio";
      },
      *completions() {
        return {
          organizations: [],
          index: {
            format: 1,
            packages: [
              {
                kind: "abstraction",
                name: "jive-abstract-widget",
                version: "1.0.0",
                inputs: [{ name: "branch", input: { _tag: "Choice", options: ["template-value"] } }],
              },
            ],
          },
        };
      },
    }),
  );
  const mocks = e.Layer.mergeAll(
    shared,
    OrganizationKeyImpl.mockLayer({
      *ensureOrganization(organization) {
        return { organization, publicKey: "fake", publicKeyFile: "fake.pub" };
      },
    }),
    GitImpl.mockLayer({
      *localIdentity() {
        return e.Option.some(identity);
      },
      *recordCreatedPackage({ generation: next, ...input }) {
        generation = next;
        maybeSaved = e.Option.none();
        expect(input).toEqual({ workspaceRoot, packageName, repo });
        expect(readFileSync(manifest, "utf8")).toContain(packageName);
        events.push("record");
      },
      *repositorySetup({ workspaceRoot: root, selection, maybeGeneration }) {
        expect(root).toBe(workspaceRoot);
        if (e.Option.isSome(maybeGeneration)) {
          expect(maybeGeneration.value).toBe(generation);
          expect(e.Option.getOrThrow(e.Array.last(events))).toBe("hook");
          maybeSaved = e.Option.some(selection);
        }
        if (
          !existsSync(path.join(absolutePath, creationMarker(generation))) ||
          !e.Option.exists(
            maybeSaved,
            (saved) =>
              saved.repo.equals(selection.repo) &&
              saved.packageName === selection.packageName &&
              saved.branch === selection.branch &&
              saved.visibility === selection.visibility,
          )
        ) {
          return yield* BadPreconditionsError.withoutFix("could not match");
        }
        return generation;
      },
      *localOrgs() {
        return [repo.org];
      },
      *loadAsSubmodule() {
        events.push("normal load");
        return submodule;
      },
      *useHttpsSubmoduleUrls() {
        events.push("urls");
        return 0;
      },
      *repositoriesUnder(root) {
        return root === workspaceRoot ? [workspaceRoot, absolutePath] : [absolutePath];
      },
      *gitHostOrganization() {
        return e.Option.some(repo.org);
      },
      *checkOutSubmodulesOverHttps() {
        return { rewritten: 0, checkedOut: 0 };
      },
      *configureRepository({ repository, settings }) {
        expect(repository).toBe(absolutePath);
        expect(settings.gitIdentity).toEqual(identity);
        events.push("init");
      },
    }),
    BunImpl.mockLayer({
      *install(input) {
        expect(input).toEqual({ directory: absolutePath, packageName, workspaceRoot, repositories: [workspaceRoot, absolutePath] });
        events.push("install");
        if (state.installFails) return yield* new BadPreconditionsError({ cause: "Install stopped", fix: "Check access" });
      },
      *linkWorkspace({ scope }) {
        events.push(scope._tag);
        return [];
      },
    }),
    FirstCommitImpl.mockLayer({
      *loadCreatedPackage({ selection: input, identity }) {
        expect(identity).toBe(generation);
        selections.push(input);
        events.push("first commit");
        const answer = yield* state.load({ selection: input, identity });
        if (answer.status === "loaded") maybeSaved = e.Option.none();
        return answer;
      },
    }),
  );
  const run = async (args: ReadonlyArray<string>, services = mocks) => {
    const logs: string[] = [];
    const stdout: string[] = [];
    const exit = await e.Effect.runPromiseExit(
      e.pipe(
        Cli.run(jive, { version: "0.0.0-test" }),
        e.Effect.provide(
          e.Logger.layer([
            e.Logger.make(({ message }) => {
              logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
            }),
          ]),
        ),
        e.Effect.provide(services),
        e.Effect.provide(ModulesLayer),
        e.Effect.provide(
          OSPlatformImpl.mockLayer({
            *readEnv(name) {
              return ci && name === "GITHUB_ACTIONS" ? e.Option.some("true") : e.Option.none();
            },
            *getHomeDirectory() {
              return home;
            },
            *getCurrentDirectory() {
              return workspaceRoot;
            },
          }),
        ),
        e.Effect.provide(
          e.Stdio.layerTest({
            args: e.Effect.succeed(args),
            stdout: () =>
              e.Sink.forEach((chunk: string | Uint8Array) =>
                e.Effect.sync(() => {
                  stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
                }),
              ),
          }),
        ),
        e.Effect.provide(BunServices.layer),
      ),
    );
    return { exit, logs: logs.join("\n"), stdout: stdout.join(""), error: e.Exit.findErrorOption(exit) };
  };
  return { events, selections, state, run, manifest, absolutePath, relativePath, workspaceRoot, home, shared };
}

const postLoad = ["urls", "install", "Touching", "init", "Workspace"];

test("CI cannot create or retry a personal repository, even with a configured Git identity", async () => {
  const host = fixture(true);
  for (const args of [create, retry]) {
    const result = await host.run(args);
    expect(badPreconditions(result.error).cause).toContain("cannot run in a CI job");
  }
  expect(host.events).toEqual([]);
  expect(existsSync(host.absolutePath)).toBe(false);
});

test("uses the rendered name, preserves template inputs and finishes an adopted package exactly once", async () => {
  const host = fixture();
  const result = await host.run(create);
  expect(result.exit).toEqual(e.Exit.void);
  expect(host.events).toEqual(["source", "record", "hook", "first commit", ...postLoad]);
  expect(host.selections).toEqual([{ repo, packageName, branch: "release/v1", visibility: "private" }]);
  expect(result.logs).not.toMatch(/Create the GitHub repository|pkg load|retry-repository/);
  expect(badPreconditions((await host.run(retry)).error).cause).toContain("could not match");
  expect(host.selections).toHaveLength(1);
});

test("the old form, its alias and an ordinary load never start repository setup", async () => {
  for (const command of [["create"], ["pkg", "create"]]) {
    const host = fixture();
    const result = await host.run([...command, ...template]);
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.logs).toContain("Create the GitHub repository Acme/Website");
    expect(badPreconditions((await host.run(retry)).error).cause).toContain("could not match");
    expect((await host.run(["pkg", "load", repo.org, repo.repo])).exit).toEqual(e.Exit.void);
    expect(host.events).toEqual(["source", "record", "hook", "normal load", ...postLoad]);
  }
});

test("a managed organization requested by another hook is refused before creating it", async () => {
  const host = fixture();
  host.state.hook = "managed";
  expect(badPreconditions((await host.run(create)).error).cause).toContain("infrastructure repository");
  expect(host.events).toEqual(["source", "record", "hook"]);
  expect(badPreconditions((await host.run(retry)).error).cause).toContain("could not match");
  expect(host.selections).toEqual([]);
});

test("organization onboarding stays on its existing path", async () => {
  const host = fixture();
  host.state.hook = "managed";
  const result = await host.run(["pkg", "create", "organization", ...template.slice(1)]);
  expect(result.exit).toEqual(e.Exit.void);
  expect(host.events).toEqual(["source", "record", "hook", "organization", "onboard"]);
  expect(badPreconditions((await host.run(retry)).error).cause).toContain("could not match");
  expect(host.selections).toEqual([]);
});

test.each([
  { name: "organization", words: [...optIn, "organization", "--hosting", "managed", ...repository] },
  { name: "unspecified visibility", words: ["--create-repository", "--branch", "main", ...template] },
  { name: "unsupported visibility", words: ["--create-repository", "internal", "--branch", "main", ...template] },
  { name: "unspecified branch", words: ["--create-repository", "private", ...template] },
  { name: "invalid branch", words: ["--create-repository", "public", "--branch", "bad..ref", ...template] },
  { name: "missing repository", words: [...optIn, ...template.slice(0, -1)] },
  { name: "invalid owner", words: [...optIn, "widget", "--repository=../app"] },
  { name: "duplicate repository", words: [...optIn, ...template, ...repository] },
  { name: "both modes", words: [...optIn, ...template, "--retry-repository", packageName] },
  { name: "retry with kind", words: [...retry.slice(2), "widget"] },
  { name: "retry with inputs", words: [...retry.slice(2), "--title", "again"] },
  { name: "path for retry", words: ["--retry-repository", ...settings, "../app", ...repository] },
])("rejects $name before selecting a template or changing anything", async ({ words }) => {
  const host = fixture();
  const result = await host.run(["pkg", "create", ...words]);
  expect(e.Option.getOrThrow(result.error)).toBeInstanceOf(BadArgumentError);
  expect(host.events).toEqual([]);
});

test("a failed hook cannot be retried as a successful package or run again over the existing folder", async () => {
  const host = fixture();
  host.state.hook = "failed";
  expect(badPreconditions((await host.run(create)).error).fix).toContain("Repository setup has not started");
  expect(badPreconditions((await host.run(retry)).error).cause).toContain("could not match");
  expect(badPreconditions((await host.run(create)).error).cause).toContain("already exists");
  expect(host.events).toEqual(["source", "record", "hook", "source"]);
});

test("interruption retains the exact operation and user edits without replaying the template or hook", async () => {
  const host = fixture();
  const original = host.state.load;
  host.state.load = function* () {
    return yield* e.Effect.interrupt;
  };
  const interrupted = await host.run(create);
  expect(e.Exit.hasInterrupts(interrupted.exit)).toBe(true);
  expect(interrupted.logs).toContain(resume);
  writeFileSync(host.manifest, "edited");
  host.state.load = original;
  for (const { from, to } of [
    { from: "private", to: "public" },
    { from: "release/v1", to: "main" },
    { from: "--repository=Acme/Website", to: "--repository=Acme/Other" },
  ]) {
    const words = retry.map((word) => (word === from ? to : word));
    expect(badPreconditions((await host.run(words)).error).cause).toContain("could not match");
  }
  expect((await host.run(retry)).exit).toEqual(e.Exit.void);
  expect(host.events).toEqual(["source", "record", "hook", "first commit", "first commit", ...postLoad]);
  const firstSelection = e.Option.getOrThrow(e.Array.head(host.selections));
  expect(host.selections).toEqual([firstSelection, firstSelection]);
  expect(readFileSync(host.manifest, "utf8")).toBe("edited");
});

test("only the repository branch is quoted in the retry command and template inputs stay private", async () => {
  const host = fixture();
  host.state.load = function* () {
    return { status: "inProgress", retryAfterSeconds: 1 } as const;
  };
  const result = await host.run(create.map((word) => (word === "release/v1" ? "user/$topic" : word)));
  const { fix } = badPreconditions(result.error);
  expect(fix).toContain("--branch 'user/$topic'");
  expect(fix).not.toContain("template-value");
});

test("a replacement folder cannot borrow permission to retry", async () => {
  const host = fixture();
  host.state.load = function* () {
    return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
  };
  const failed = await host.run(create);
  expect(e.Option.getOrThrow(failed.error)).toBeInstanceOf(NotLoggedInError);
  expect(failed.logs).toContain(resume);
  renameSync(host.absolutePath, host.absolutePath + "-old");
  mkdirSync(host.absolutePath);
  expect(badPreconditions((await host.run(retry)).error).cause).toContain("could not match");
  expect(host.selections).toHaveLength(1);
});

test("a lost creation response requires a GitHub check before retrying", async () => {
  const host = fixture();
  host.state.load = function* () {
    return { status: "unconfirmedCreation" } as const;
  };
  const result = await host.run(create);
  const error = badPreconditions(result.error);
  expect(error.fix).toContain("Check Acme/Website on GitHub");
  expect(error.fix).toContain("Jive cannot attach it by name");
  expect(error.fix).toContain(`Only if it does not exist, run ${resume}`);
  expect(result.logs).not.toContain(resume);
  expect(host.events).toEqual(["source", "record", "hook", "first commit"]);
});

test("a refusal gives a safe retry, with no untrusted server text or ordinary load fallback", async () => {
  const host = fixture();
  host.state.load = function* () {
    return yield* new OrgConnectorFailed({ reason: "secret", maybeFix: e.Option.some("secret") });
  };
  const result = await host.run(create);
  const error = badPreconditions(result.error);
  expect(result.logs).toContain(resume);
  expect([result.logs, error.cause, error.fix].join(" ")).not.toMatch(/secret|pkg load/);
  expect(host.events).toEqual(["source", "record", "hook", "first commit"]);
});

test.each([
  { name: "pending", answer: { status: "inProgress", retryAfterSeconds: 3 }, message: "Wait 3 seconds" },
  { name: "missing", answer: { status: "missing" }, message: "Check access" },
  {
    name: "unprotected",
    answer: {
      status: "incompleteProtection",
      protected: false,
      requireSignedCommits: false,
      reason: "secret",
      repository: {
        id: "Acme/Website",
        organization: "Acme",
        name: "Website",
        immutableId: "42",
        ownerImmutableId: "43",
        defaultBranch: "release/v1",
        visibility: "private",
        url: "https://github.com/Acme/Website",
        initialDefaultBranch: "release/v1",
      },
    },
    message: "branch rules",
  },
] satisfies Array<{ name: string; answer: FirstCommitOutcome; message: string }>)("stops on $name and gives the same retry", async ({ answer, message }) => {
  const host = fixture();
  host.state.load = function* () {
    return answer;
  };
  const error = badPreconditions((await host.run(create)).error);
  expect(error.fix).toContain(message);
  expect(error.fix).toContain(resume);
  expect(error.cause).not.toContain("secret");
  expect(host.events).toEqual(["source", "record", "hook", "first commit"]);
});

test("after adoption an installation failure directs the user to ordinary load", async () => {
  const host = fixture();
  host.state.installFails = true;
  const result = await host.run(create);
  expect(badPreconditions(result.error).cause).toBe("Install stopped");
  expect(result.logs).toContain("jive pkg load Acme Website");
  expect(result.logs).not.toContain("--retry-repository");
  expect(host.events).toEqual(["source", "record", "hook", "first commit", "urls", "install"]);
});

test("Tab separates the repository settings from the template's branch choices", async () => {
  const host = fixture();
  const tab = async (...words: string[]) => (await host.run(["--compgen", "pkg", "create", ...words])).stdout.trim().split("\n");
  expect(await tab("--")).toEqual(["--create-repository", "--retry-repository"]);
  expect(await tab("--create-repository", "")).toEqual(["public", "private"]);
  expect(await tab("--retry-repository", "private", "")).toEqual(["--branch"]);
  expect(await tab(...optIn, "")).toEqual(["widget"]);
  expect(await tab(...optIn, "widget", "--branch", "=", "temp")).toEqual(["template-value"]);
  expect(await tab("--retry-repository", ...settings, packageName, "")).toEqual(["--repository"]);
  expect(host.events).toEqual([]);
});

test("pkg create reconciles a lost push reply before registering the same signed, empty root on explicit retry", () => reconcileLostPush(false), 30_000);
test("protected adoption links an unpublished workspace pin before installing on retry", () => reconcileLostPush(true), 30_000);

async function reconcileLostPush(withWorkspacePin: boolean) {
  const { shared, run, state, events, home, workspaceRoot, relativePath, absolutePath, manifest } = fixture();
  state.hook = "write";
  const readme = path.join(absolutePath, "README.md");
  const sibling = path.join(workspaceRoot, "core");
  const dependency = "@studio/core";
  const version = "0.0.0-unpublished.41";
  const organization = "studio";
  const organizationUuid = "00000000-0000-4000-8000-000000000001";
  const user = { sessionToken: "fake-person", expiresAt: 12345 };
  const branch = "release/v1";
  const ref = `refs/heads/${branch}`;
  const url = "https://github.com/Acme/Website";
  const ids = { immutableId: "125", ownerImmutableId: "426" };
  const selection = { repo, organization, organizationUuid, defaultBranch: branch, visibility: "private" } as const;
  const resource = { ...ids, id: "Acme/Website", organization: repo.org, name: repo.repo, url, defaultBranch: branch, visibility: "private" } as const;
  const remote = path.join(home, "website.git");
  const key = path.join(home, "signer");
  const publicKeyFile = path.join(jiveHomePaths(home).organizationPublicKeyDirectory, `${organization}.pub`);
  const allowed = path.join(home, "allowed_signers");
  const env = {
    PATH: e.Option.getOrThrow(e.Option.fromUndefinedOr(process.env["PATH"])),
    HOME: home,
    TMPDIR: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, "empty.gitconfig"),
    GIT_CEILING_DIRECTORIES: realpathSync(scratch),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    SSH_AUTH_SOCK: path.join(home, "no-agent"),
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "", { flag: "wx" });
  const local = (cwd: string, args: ReadonlyArray<string>) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  };
  const git = (...args: string[]) => {
    const result = local(workspaceRoot, args);
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", identity.name);
  git("config", "user.email", identity.email);
  git("init", "--bare", "-q", "-b", branch, remote);
  const other = path.join(workspaceRoot, "other");
  writeFileSync(other, "staged");
  git("add", "--", "other");
  writeFileSync(other, "unstaged");
  const index = git("ls-files", "--stage");
  const generated = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", organization, "-f", key], { cwd: home, env, stdin: "ignore" });
  expect(generated.exitCode).toBe(0);
  const publicKey = readFileSync(key + ".pub", "utf8").trim();
  mkdirSync(path.dirname(publicKeyFile), { recursive: true });
  writeFileSync(publicKeyFile, publicKey + "\n");
  writeFileSync(allowed, `${organization} ${publicKey}\n`);
  const pin = () => git("for-each-ref", "--format=%(objectname)", "refs/jive/first-commits");
  const unregistered = () => {
    expect(git("ls-files", "--stage")).toBe(index);
    expect(git("config", "--local", "--list")).not.toContain("submodule.");
    expect(existsSync(path.join(workspaceRoot, ".gitmodules"))).toBe(false);
    expect(existsSync(path.join(absolutePath, ".git"))).toBe(false);
  };
  const platform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return workspaceRoot;
    },
    *getHomeDirectory() {
      return home;
    },
    *getExecutablePath() {
      return "/fixture/bin/jive";
    },
    *spawnProcess({ command, args, maybeCwd }) {
      const cwd = e.Option.getOrThrow(maybeCwd);
      if (command === "bun") {
        expect(cwd).toBe(absolutePath);
        if (withWorkspacePin) {
          expect(args).toEqual(["add", "--no-save", `${dependency}@link:./../../../core`]);
          expect(realpathSync(path.join(cwd, "node_modules", dependency))).toBe(realpathSync(sibling));
        } else {
          expect(args).toEqual(["install"]);
        }
        events.push("install");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      expect(command).toBe("git");
      const relative = path.relative(realpathSync(workspaceRoot), realpathSync(cwd));
      expect(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)).toBe(false);
      if (args.includes("commit-tree")) {
        expect(args).toEqual(
          expect.arrayContaining(["-S", "gpg.format=ssh", "gpg.ssh.program=/fixture/bin/jive-ssh-sign", `user.signingKey=${publicKeyFile}`]),
        );
        events.push("sign");
        // Only the disposable key may sign. Git still builds the commit from the command's tree and message.
        return local(cwd, ["-c", "gpg.format=ssh", "-c", `user.signingKey=${key}`, ...args.slice(args.indexOf("commit-tree"))]);
      }
      if (args.includes("push")) {
        expect(events).not.toContain("push");
        const refspec = `${pin()}:${ref}`;
        expect(args).toContain("core.sshCommand=/fixture/bin/jive org studio ssh");
        expect(args.slice(-2)).toEqual([url, refspec]);
        git("push", remote, refspec);
        events.push("push");
        return { exitCode: 1, stdout: "", stderr: "lost acknowledgement" };
      }
      if (args.includes("clone")) {
        expect(events).toContain("verified");
        const destination = e.Option.getOrThrow(e.Array.last(args));
        expect(args.slice(-2)).toEqual([url, destination]);
        expect(path.dirname(path.dirname(destination))).toBe(path.join(realpathSync(workspaceRoot), ".git"));
        events.push("clone");
        git("clone", "-q", remote, destination);
        git("-C", destination, "remote", "set-url", "origin", url);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const operation = e.Option.getOrThrow(e.Array.findFirst(args, (word) => !word.startsWith("--")));
      expect([
        "config",
        "check-ref-format",
        "rev-parse",
        "rev-list",
        "ls-files",
        "ls-tree",
        "cat-file",
        "hash-object",
        "for-each-ref",
        "symbolic-ref",
        "update-ref",
        "update-index",
        "submodule",
      ]).toContain(operation);
      if (operation === "update-index" && args.some((word) => word.startsWith("160000,"))) {
        expect(events).toContain("verified");
        events.push("register");
      }
      return local(cwd, args);
    },
  });
  const services = e.pipe(
    FirstCommitImpl.Layer,
    e.Layer.provideMerge(GitImpl.Layer),
    e.Layer.provideMerge(BunImpl.Layer),
    e.Layer.provideMerge(shared),
    e.Layer.provideMerge(CommandEchoImpl.mockLayer({ *show() {} })),
    e.Layer.provideMerge(
      SessionImpl.mockLayer({
        *currentPipeline() {
          return e.Option.none();
        },
        *currentUser() {
          return e.Option.some(user);
        },
      }),
    ),
    e.Layer.provideMerge(
      JiveServerImpl.mockLayer({
        *listOrganizations() {
          return [organization];
        },
        *organizationIdentity() {
          return e.Option.some({ uuid: organizationUuid, domain: `${organizationUuid}.org.jive.sh` });
        },
      }),
    ),
    e.Layer.provideMerge(
      OrganizationKeyImpl.mockLayer({
        *ensureOrganization(name) {
          expect(name).toBe(organization);
          return { organization, publicKey, publicKeyFile };
        },
      }),
    ),
    e.Layer.provideMerge(
      InitialRepositoryImpl.mockLayer({
        *prepareInitialRepository(input, session) {
          expect(session).toEqual(user);
          unregistered();
          const commit = pin();
          if (commit === "") expect(input).toEqual({ ...selection, _tag: "New" });
          else if (!events.includes("push")) expect(input).toEqual({ ...selection, ...ids, _tag: "Pinned" });
          else expect(input).toEqual({ ...selection, ...ids, _tag: "Committed", commit });
          const tip = git("-C", remote, "for-each-ref", "--format=%(objectname)", ref);
          if (tip === "") {
            events.push(input._tag);
            return { status: "awaitingInitialCommit", repository: { ...resource, initialDefaultBranch: "main" } } as const;
          }
          expect(tip).toBe(commit);
          git("-C", remote, "-c", `gpg.ssh.allowedSignersFile=${allowed}`, "verify-commit", tip);
          events.push("verified");
          return { status: "ready", resource: { ...resource, protected: true, requireSignedCommits: true }, commit: tip } as const;
        },
      }),
    ),
    e.Layer.provide(platform),
    e.Layer.provide(BunServices.layer),
  );
  const first = await run(create, services);
  expect(badPreconditions(first.error).cause).toContain("lost acknowledgement");
  expect(first.logs).toContain(resume);
  const beforeRetry = ["source", "hook", "New", "sign", "Pinned", "push"];
  expect(events).toEqual(beforeRetry);
  unregistered();
  const root = git("-C", remote, "rev-parse", "--verify", ref);
  expect(pin()).toBe(root);
  expect(git("-C", remote, "rev-list", "--parents", "--all")).toBe(root);
  expect(git("-C", remote, "ls-tree", "-r", root)).toBe("");
  const markers = () => readdirSync(absolutePath).filter((name) => name.startsWith(".jive-creation-"));
  expect(markers()).toHaveLength(1);
  expect(readFileSync(readme, "utf8")).toBe("from the hook\n");
  const rendered = readFileSync(manifest, "utf8");
  expect(rendered).toContain(packageName);
  if (withWorkspacePin) {
    git("init", "-q", "-b", "main", sibling);
    writeFileSync(path.join(sibling, "package.json"), JSON.stringify({ name: dependency, version, main: "index.js" }));
    writeFileSync(path.join(sibling, "index.js"), "module.exports = 41;");
  }
  const edited = withWorkspacePin
    ? JSON.stringify({ name: packageName, description: "edited after push", dependencies: { [dependency]: version } })
    : rendered.replace("template-value", "edited after push");
  expect(edited).not.toBe(rendered);
  writeFileSync(manifest, edited);

  expect((await run(retry, services)).exit).toEqual(e.Exit.void);
  expect(events).toEqual([...beforeRetry, "verified", "clone", "register", "install"]);
  expect(git("ls-files", "--stage", "--", relativePath)).toBe(`160000 ${root} 0\t${relativePath}`);
  expect(git("config", "--blob", ":.gitmodules", "--get", `submodule.${relativePath}.url`)).toBe(url);
  expect(git("-C", absolutePath, "rev-parse", "HEAD")).toBe(root);
  expect(git("-C", absolutePath, "symbolic-ref", "HEAD")).toBe(ref);
  const setting = (name: string) => git("-C", absolutePath, "config", "--local", "--get", name);
  expect(setting("user.signingKey")).toBe(publicKeyFile);
  expect(setting("gpg.format")).toBe("ssh");
  expect(setting("gpg.ssh.program")).toBe("/fixture/bin/jive-ssh-sign");
  expect(setting("commit.gpgSign")).toBe("true");
  expect(setting("core.sshCommand")).toBe("/fixture/bin/jive org studio ssh");
  expect(git("-C", absolutePath, "ls-files")).toBe("");
  expect(readFileSync(manifest, "utf8")).toBe(edited);
  expect(markers()).toEqual([]);
  expect(readFileSync(readme, "utf8")).toBe("from the hook\n");
  expect(git("show", ":other")).toBe("staged");
  expect(readFileSync(other, "utf8")).toBe("unstaged");
  expect(pin()).toBe("");
}
