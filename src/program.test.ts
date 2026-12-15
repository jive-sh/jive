import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError, UsageError } from "@/errors";
import { AccountKeyImpl } from "@/modules/account-key/impl";
import type { AccountKey } from "@/modules/account-key/interface";
import { formatShellCommand, shellQuote } from "@/modules/command-echo/shell-command";
import type { GitIdentity } from "@/modules/git/identity";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { RepositoryInventory } from "@/modules/organizations/resolve-repositories";
import type { AuthorizedRepository } from "@/modules/git/organization-access";
import { OrganizationGitProvider } from "@/modules/git/organization-provider";
import { GitHubImpl } from "@/modules/github/impl";
import { GitHubUnanswered } from "@/modules/github/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import type { NamedPipeline } from "@/modules/jive-server/interface";
import { ProvisioningImpl } from "@/modules/provisioning/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { commandsForGit, jive } from "@/program";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import { repositoryId, type GitConnectionSelection, type RepositoryConnection } from "@/modules/organizations/resolve-repositories";
import { RepositoryAccessRevoked, type OrganizationGit } from "@/modules/git/organization-access";
import { jiveHomePaths } from "@/jive-home";

/**
 * Runs `jive load`, `on` and `unload` against a scratch workspace. Nothing reaches GitHub: a git config the test
 * owns (GIT_CONFIG_GLOBAL) rewrites https://github.com/ and git@github.com: to a directory of local bare repos, GitHub's
 * API is a fake knowing only the acme account, and sign-in is a fake user. HOME, which every tool jive starts reads, is a scratch directory too, and so is BUN_INSTALL, where `bun link`
 * registers packages.
 */

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jive-program-test-")));
const remotes = path.join(scratch, "remotes");
const workspace = path.join(scratch, "workspace");
const bunHome = path.join(scratch, "bun-home");
const home = path.join(scratch, "home");
const organizationConfig = path.join(scratch, "organization.gitconfig");
const recordingSsh = path.join(scratch, "organization ssh");
const sshLog = path.join(scratch, "ssh.log");
const organizationFile = (organization: string) => path.join(home, ".jive", "ssh", organization + ".pub");
const credentialsFor = (organization: string) => ({
  accountId: "person-27", organizationId: organization === "studio" ? "org-17" : "org-32",
  publicKey: "ssh-ed25519 " + Buffer.concat([
    Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, organization === "studio" ? 17 : 32),
  ]).toString("base64"),
});
const originalDirectory = process.cwd();
const originalEnv = { ...process.env };
/** The workspace root's package.json; nothing in it says it is the workspace, which is the git repository itself. */
const rootManifest = `${JSON.stringify({ private: true })}\n`;

function sh(command: ReadonlyArray<string>, cwd: string): string {
  // Bun.spawnSync without env passes the environment the test started with, not the scratch git config.
  const result = Bun.spawnSync([...command], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

beforeAll(() => {
  mkdirSync(remotes, { recursive: true });
  mkdirSync(home);
  mkdirSync(jiveHomePaths(home).sshDirectory, { recursive: true });
  for (const name of ["studio", "dance"]) writeFileSync(organizationFile(name), credentialsFor(name).publicKey + "\n");
  writeFileSync(organizationConfig, "[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n");
  // Exercise Git's SSH invocation. Only this executable translates the requested repository to a local upload-pack.
  writeFileSync(recordingSsh, [
    "#!/bin/sh",
    "set -eu",
    'if [ -n "${GIT_DIR:-}" ]; then',
    `  git config --local --get remote.origin.url >> ${shellQuote(sshLog)}`,
    '  unset GIT_DIR GIT_WORK_TREE',
    'fi',
    `printf '%s\\n' "$*" >> ${shellQuote(sshLog)}`,
    '[ "$1" = -i ] && [ "$3" = -o ] && [ "$4" = IdentitiesOnly=yes ] || exit 90',
    "shift 4",
    'if [ "$1" = -o ] && [ "$2" = SendEnv=GIT_PROTOCOL ]; then shift 2; fi',
    '[ "$#" = 2 ] && [ "$1" = git@github.com ] || exit 91',
    'case "$2" in',
    ...["widget", "gadget", "inner", "server-repo", "decomp-project-image"].map((name) =>
      `  "git-upload-pack 'acme/${name}.git'") exec git upload-pack ${shellQuote(path.join(remotes, "acme", name + ".git"))} ;;`),
    "  *) exit 92 ;;",
    "esac",
  ].join("\n") + "\n", { mode: 0o700 });
  const gitConfig = path.join(scratch, "gitconfig");
  writeFileSync(gitConfig, [
    // The acme repos only: longer than jive's own https://github.com/ rewrite to SSH, so git takes this one.
    `[url "file://${remotes}/acme/"]`, `\tinsteadOf = https://github.com/acme/`, `\tinsteadOf = git@github.com:acme/`,
    `[protocol "file"]`, `\tallow = always`,
    `[user]`, `\tname = Jive Test`, `\temail = test@example.com`,
    `[init]`, `\tdefaultBranch = main`,
    `[commit]`, `\tgpgSign = false`,
  ].join("\n"));
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", BUN_INSTALL: bunHome, HOME: home });

  // The repo `jive load acme widget` clones: no dependencies, so `bun install` stays offline, and a postinstall
  // script that marks the directory `bun install` ran in.
  const widgetSource = path.join(scratch, "widget-source");
  mkdirSync(widgetSource);
  writeFileSync(path.join(widgetSource, "package.json"), JSON.stringify({ name: "@acme/widget", version: "0.0.0", scripts: { postinstall: "pwd > installed-here.txt" } }));
  mkdirSync(path.join(remotes, "acme"));
  // A submodule of the widget, so `load` has a nested one to fetch. Its https URL resolves to a local bare repo too.
  const gadgetSource = path.join(scratch, "gadget-source");
  mkdirSync(gadgetSource);
  writeFileSync(path.join(gadgetSource, "gadget.txt"), "gadget\n");
  sh(["git", "init", "-q"], gadgetSource);
  sh(["git", "add", "."], gadgetSource);
  sh(["git", "commit", "-qm", "gadget"], gadgetSource);
  sh(["git", "clone", "-q", "--bare", gadgetSource, path.join(remotes, "acme", "gadget.git")], scratch);
  sh(["git", "init", "-q"], widgetSource);
  sh(["git", "submodule", "add", "-q", "https://github.com/acme/gadget.git", "gadget"], widgetSource);
  sh(["git", "add", "."], widgetSource);
  sh(["git", "commit", "-qm", "widget"], widgetSource);
  sh(["git", "clone", "-q", "--bare", widgetSource, path.join(remotes, "acme", "widget.git")], scratch);

  mkdirSync(workspace);
  writeFileSync(path.join(workspace, "package.json"), rootManifest);
  writeFileSync(path.join(workspace, "README.md"), "workspace\n");
  sh(["git", "init", "-q"], workspace);
  setWorkspaceIdentity(workspace);
  sh(["git", "add", "."], workspace);
  sh(["git", "commit", "-qm", "workspace"], workspace);

  // Proof, before anything writes, that a clone of the GitHub URL jive uses resolves to the local bare repo.
  expect(sh(["git", "ls-remote", "--get-url", "https://github.com/acme/widget.git"], workspace))
    .toBe(`file://${remotes}/acme/widget.git`);
  process.chdir(workspace);
});

afterAll(() => {
  process.chdir(originalDirectory);
  for (const name of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "BUN_INSTALL", "HOME"]) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
  rmSync(scratch, { recursive: true, force: true });
});

/** The persona every workspace these tests make commits as, unlike the global config's "Jive Test", so a copy shows. */
const persona = { name: "Zoë Ångström", email: "zoe@example.com" };
function setWorkspaceIdentity(root: string) {
  sh(["git", "config", "--local", "user.name", persona.name], root);
  sh(["git", "config", "--local", "user.email", persona.email], root);
}

const fakeAccountKey = (): AccountKey => {
  const publicKeyFile = jiveHomePaths(home).accountPublicKeyFile;
  mkdirSync(path.dirname(publicKeyFile), { recursive: true });
  const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl jive-test@jive.sh";
  writeFileSync(publicKeyFile, `${publicKey}\n`);
  return { publicKey, publicKeyFile };
};

/** The host as jive sees it, with its home in the scratch directory: Bun reads HOME once, at startup. */
const scratchHost = e.Layer.effect(OSPlatform, e.Effect.gen(function* () {
  const real = yield* OSPlatform;
  return Object.assign(Object.create(real), { *getHomeDirectory() { return home; } });
})).pipe(e.Layer.provide(OSPlatformImpl.Layer));

interface Outcome {
  readonly stdout: string;
  /** What jive wrote to stderr itself (not the commands it ran), its command echoes among it. */
  readonly stderr: string;
  /** Every line jive logged, in order. */
  readonly logs: ReadonlyArray<string>;
  readonly exit: e.Exit.Exit<void, unknown>;
}

/** GitHub's API as these tests see it: only acme has an account, and the name "unanswered" gets no answer. */
const fakeGitHub = GitHubImpl.mockLayer({
  *accountExists(name: string) {
    if (name === "unanswered") return yield* new GitHubUnanswered({ reason: "no answer within 5s" });
    return name === "acme";
  },
});

/** Runs jive in this process on `args`, the way the entrypoint does, with sign-in replaced by the fake user. */
const runJive = (args: ReadonlyArray<string>): Promise<Outcome> => runJiveWithPrompt({ args, prompt: e.Layer.empty });

test("the installed CLI has no named resource commands without an organization directory", async () => {
  const completion = await runJive(["--compgen", "org", "acme", "res"]);
  expect(completion.exit).toEqual(e.Exit.void);
  expect(completion.stdout).toBe("");
  const command = await runJive(["org", "acme", "resource", "git-host.site", "get"]);
  expect(command.stderr).toContain("Unknown command 'resource'");
});

const unloadCommands = [{ command: "unload", prefix: [] }, { command: "pkg unload", prefix: ["pkg"] }];

/** Clones use the fixture's file rewrite. Unload must see Git's actual GitHub destination and never contact it. */
async function unload({ root, prefix, repo = "widget" }: {
  readonly root: string;
  readonly prefix: ReadonlyArray<string>;
  readonly repo?: string;
}): Promise<Outcome> {
  const previous = process.cwd();
  const global = process.env["GIT_CONFIG_GLOBAL"]!;
  const protocol = process.env["GIT_ALLOW_PROTOCOL"];
  process.chdir(root);
  try {
    Object.assign(process.env, { GIT_CONFIG_GLOBAL: organizationConfig, GIT_ALLOW_PROTOCOL: "file" });
    return await runJive([...prefix, "unload", "acme", repo]);
  } finally {
    process.chdir(previous);
    process.env["GIT_CONFIG_GLOBAL"] = global;
    if (protocol === undefined) delete process.env["GIT_ALLOW_PROTOCOL"];
    else process.env["GIT_ALLOW_PROTOCOL"] = protocol;
  }
}

// The older command fixtures isolate checkout behavior with scripted replies. The provider scenarios
// below exercise real discovery, revision checks and per-use authorization through the same entrypoint.
interface FixtureReplies {
  readonly _tag: "Organization";
  readonly sshProgram: string;
  checkoutDependencies(roots: ReadonlyArray<GitHubRepositoryName>): e.Effect.Effect<ReadonlyArray<GitHubRepositoryName>, BadPreconditionsError>;
  inventory(input: {
    readonly repositories: ReadonlyArray<GitHubRepositoryName>;
    readonly directory: MemberOrganizations;
  }): e.Effect.Effect<RepositoryInventory, BadPreconditionsError>;
  authorize(selection: GitConnectionSelection): e.Effect.Effect<AuthorizedRepository, BadPreconditionsError | RepositoryAccessRevoked>;
}

function fixtureAuthority(replies: FixtureReplies): OrganizationGit {
  return {
    _tag: replies._tag, sshProgram: replies.sshProgram,
    *prepare({ repositories, directory }) {
      const nested = yield* replies.checkoutDependencies(repositories);
      const batch = [...new Map([...repositories, ...nested].map(repo => [repositoryId(repo), repo])).values()];
      const inventory = yield* replies.inventory({ repositories: batch, directory });
      return {
        accountId: credentialsFor("studio").accountId, repositories: batch, inventory,
        *authorize(selection: GitConnectionSelection) { return yield* replies.authorize(selection); },
        *current() {}, *verify() {}, includes: () => true,
      };
    },
  };
}

/** `runJive`, with `prompt` answering every question jive asks in place of the terminal. */
async function runJiveWithPrompt({ args, prompt, profileIdentity, organizationGit }: {
  readonly args: ReadonlyArray<string>;
  readonly prompt: e.Layer.Layer<never> | ReturnType<typeof TerminalPromptImpl.mockLayer>;
  readonly profileIdentity?: GitIdentity | undefined;
  readonly organizationGit?: { readonly authority: OrganizationGit; readonly memberships: MemberOrganizations | DaemonRefused };
}): Promise<Outcome> {
  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const logs: Array<string> = [];
  const exit = await e.Effect.runPromise(e.pipe(
    Cli.run(organizationGit ? commandsForGit(organizationGit.authority) : jive, { version: "0.0.0-test" }),
    e.Effect.provide(e.Logger.layer([e.Logger.make(({ message }) => {
      logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
    })])),
    e.Effect.provide(prompt),
    e.Effect.provide(fakeGitHub),
    e.Effect.provide(SessionImpl.mockLayer({
      *signInAsPipeline() { return { sessionToken: "fixture_pipeline_session", expiresAt: Date.now() + 60_000 }; },
      *signIn() { return { sessionToken: "fixture_person_session", expiresAt: Date.now() + 60_000 }; },
      *checkWithServer(session) {
        if (session.sessionToken !== "fixture_person_session") throw new Error("A pipeline was treated as a person");
        return e.Option.some({ username: "fixture-user", session });
      },
    })),
    e.Effect.provide(organizationGit ? DaemonClientImpl.mockLayer({
      *memberOrganizations() {
        if (organizationGit.memberships instanceof DaemonRefused) return yield* organizationGit.memberships;
        return organizationGit.memberships;
      },
    }) : e.Layer.empty),
    // No test signs in to Jive: the account key is a fake, so nothing opens a sign-in page in the browser.
    e.Effect.provide(AccountKeyImpl.mockLayer({
      *workspaceIdentity() {
        if (organizationGit) throw new Error("An organization checkout requested the personal Git identity");
        return e.Option.fromUndefinedOr(profileIdentity);
      },
      *ensure() {
        if (organizationGit) throw new Error("An organization checkout requested a personal key");
        return fakeAccountKey();
      },
      *forWorkspace() {
        if (organizationGit) throw new Error("An organization checkout requested a personal key");
        return { key: fakeAccountKey(), gitIdentity: e.Option.fromUndefinedOr(profileIdentity) };
      },
    })),
    e.Effect.provide(ProvisioningImpl.mockLayer({ *ensure(input: { kind: string; instance: unknown; maybePipeline: e.Option.Option<NamedPipeline> }) { provisioned.push(input); return { instanceId: "fake-instance", outputs: input.kind === "convex-deployment" ? { url: "https://happy-otter-123.convex.cloud", deployKey: "prod:happy-otter-123|key" } : {} }; } })),
    e.Effect.provide(ModulesLayer),
    e.Effect.provide(scratchHost),
    e.Effect.provide(e.Stdio.layerTest({
      args: e.Effect.succeed(args),
      stdout: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => {
        stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      })),
      stderr: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => {
        stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      })),
    })),
    e.Effect.provide(BunServices.layer),
    e.Effect.exit,
  ));
  return { stdout: stdout.join(""), stderr: stderr.join(""), logs, exit };
}

const provisioned: Array<{ kind: string; instance: unknown; maybePipeline: e.Option.Option<NamedPipeline> }> = [];

const errorOf = (exit: e.Exit.Exit<void, unknown>) => e.Option.getOrUndefined(e.Exit.findErrorOption(exit));
const widget = () => path.join(workspace, "packages", "@acme", "widget");
const gitConfigIn = (directory: string, key: string) => sh(["git", "config", "--local", "--get", key], directory);

describe("jive in a workspace", () => {
  test("load clones the repo as a submodule, configures it to sign and push through jive, and installs it", async () => {
    const { exit, logs, stderr } = await runJive(["load", "acme", "widget"]);
    expect(exit).toEqual(e.Exit.void);
    // bun install runs in the widget, so its echo names that folder, as the command that does the same from here.
    expect(stderr.split("\n")).toContain(`bun install --cwd ${widget()}`);
    expect(logs).toContain(`Loading acme/widget into ${widget()}, in the workspace at ${workspace}`);

    expect(JSON.parse(readFileSync(path.join(widget(), "package.json"), "utf8")).name).toBe("@acme/widget");
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).toContain("url = https://github.com/acme/widget\n");
    expect(gitConfigIn(widget(), "url.git@github.com:.insteadOf")).toBe("https://github.com/");
    expect(gitConfigIn(widget(), "gpg.format")).toBe("ssh");
    expect(gitConfigIn(widget(), "commit.gpgSign")).toBe("true");
    expect(gitConfigIn(widget(), "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
    expect(gitConfigIn(widget(), "gpg.ssh.program")).toEndWith("/jive-ssh-sign");
    expect(gitConfigIn(widget(), "core.sshCommand")).toBe(shellQuote(path.join(path.dirname(process.execPath), "jive-ssh")));
    expect(gitConfigIn(widget(), "ssh.variant")).toBe("ssh");
    expect(gitConfigIn(widget(), "user.name")).toBe(persona.name);
    expect(gitConfigIn(widget(), "user.email")).toBe(persona.email);
    // The widget's own submodule is fetched and configured too; .gitmodules records only https URLs.
    expect(readFileSync(path.join(widget(), "gadget", "gadget.txt"), "utf8")).toBe("gadget\n");
    expect(gitConfigIn(path.join(widget(), "gadget"), "gpg.ssh.program")).toEndWith("/jive-ssh-sign");
    expect(gitConfigIn(path.join(widget(), "gadget"), "core.sshCommand")).toEndWith("/jive-ssh");
    expect(gitConfigIn(path.join(widget(), "gadget"), "user.email")).toBe(persona.email);
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).not.toContain("git@");
    expect(readFileSync(path.join(widget(), "installed-here.txt"), "utf8").trim()).toBe(widget());
    // Nothing registers in bun's global folder, where a registration would shadow a global install of the same name.
    expect(existsSync(path.join(bunHome, "install", "global", "node_modules", "@acme", "widget"))).toBe(false);
  }, 30_000);

  test("Tab lists the workspace's orgs, then the repos loaded under one", async () => {
    expect((await runJive(["--compgen", "on", ""])).stdout).toBe("acme\n");
    expect((await runJive(["--compgen", "unload", "acme", ""])).stdout).toBe("widget\n");
  });

  test("on runs the command in the repo's directory and passes its exit code on", async () => {
    expect((await runJive(["on", "acme", "widget", "--", "sh", "-c", "pwd > ran-here.txt"])).exit).toEqual(e.Exit.void);
    expect(readFileSync(path.join(widget(), "ran-here.txt"), "utf8").trim()).toBe(widget());

    const failing = errorOf((await runJive(["on", "acme", "widget", "--", "sh", "-c", "exit 3"])).exit);
    expect(failing instanceof Cli.CliError && failing.exitCode).toBe(3);
  });

  test("on refuses a command that is not installed, and a repo that is not loaded", async () => {
    const missing = errorOf((await runJive(["on", "acme", "widget", "--", "no-such-command-anywhere"])).exit);
    expect(missing).toBeInstanceOf(BadPreconditionsError);
    expect(missing instanceof BadPreconditionsError && missing.cause).toBe("Command `no-such-command-anywhere` is required but was not found");

    const notLoaded = errorOf((await runJive(["on", "acme", "gadget", "--", "ls"])).exit);
    expect(notLoaded).toEqual(new BadArgumentError({ argument: "repo", reason: `There is no repo "@acme/gadget" in this workspace` }));
  });

  test("unload removes the submodule, its entry and its git directory", async () => {
    expect(gitConfigIn(workspace, "submodule.packages/@acme/widget.url")).toBe("https://github.com/acme/widget");
    expect((await unload({ root: workspace, prefix: [] })).exit).toEqual(e.Exit.void);
    expect(existsSync(widget())).toBe(false);
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).not.toContain("acme/widget");
    expect(readFileSync(path.join(workspace, ".git", "config"), "utf8")).not.toContain('[submodule "packages/@acme/widget"]');
    expect(sh(["git", "ls-files", "--", "packages/@acme/widget"], workspace)).toBe("");
    expect(existsSync(path.join(workspace, ".git", "modules", "packages", "@acme", "widget"))).toBe(false);
  });

  test("pkg on and unload use the existing workspace, including command flags after --", async () => {
    expect((await runJive(["load", "acme", "widget"])).exit).toEqual(e.Exit.void);
    expect((await runJive(["--compgen", "pkg", "unload", "acme", ""])).stdout).toBe("widget\n");
    const failed = errorOf((await runJive(["pkg", "on", "acme", "widget", "sh", "--", "-c", "pwd > ran-here.txt && exit 7"])).exit);
    expect(failed instanceof Cli.CliError && failed.exitCode).toBe(7);
    expect(readFileSync(path.join(widget(), "ran-here.txt"), "utf8").trim()).toBe(widget());
    const link = path.join(workspace, "node_modules", "@acme", "widget");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(widget(), link, "dir");
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ name: "@acme/root", private: true }));
    const index = sh(["git", "ls-files", "--stage"], workspace);
    for (const args of [
      ["pkg", "unload", "acme", "widget", "extra"],
      ["pkg", "unload", "acme", "widget", "--", "extra"],
      ["pkg", "unload", "acme", "widget", "--", "--force"],
      ["unload", "acme", "widget", "--", "--force"],
    ]) {
      expect(errorOf((await runJive(args)).exit)).toBeInstanceOf(UsageError);
      expect(realpathSync(link)).toBe(widget());
      expect(sh(["git", "ls-files", "--stage"], workspace)).toBe(index);
      expect(readFileSync(path.join(widget(), "ran-here.txt"), "utf8").trim()).toBe(widget());
    }
    // A renamed entry must never let unload remove the directory containing all scoped submodules.
    const gitmodules = path.join(workspace, ".gitmodules");
    const original = readFileSync(gitmodules, "utf8");
    writeFileSync(gitmodules, original.replace('[submodule "packages/@acme/widget"]', '[submodule "packages"]'));
    expect(errorOf((await runJive(["pkg", "unload", "acme", "widget"])).exit)).toMatchObject({
      cause: expect.stringContaining("does not match its Git directory"),
    });
    expect(realpathSync(link)).toBe(widget());
    expect(sh(["git", "ls-files", "--stage"], workspace)).toBe(index);
    writeFileSync(gitmodules, original);
    sh(["git", "remote", "set-url", "origin", "git@github.com:acme/widget.git"], widget());
    expect((await unload({ root: workspace, prefix: ["pkg"] })).exit).toEqual(e.Exit.void);
    expect(existsSync(link)).toBe(false);
    writeFileSync(path.join(workspace, "package.json"), rootManifest);
    expect(existsSync(widget())).toBe(false);
  }, 30_000);

  test("user login keeps interactive and pipeline sign-in separate, including the old deploy spelling", async () => {
    for (const args of [["login", "--cicd"], ["user", "login", "--cicd"]]) {
      const job = await runJive(args);
      expect(job.exit).toEqual(e.Exit.void);
      expect(job.logs).toHaveLength(1);
      expect(job.logs[0]).toStartWith("Signed in to Jive until ");
      expect(job.stdout + job.stderr + job.logs.join("")).not.toContain("fixture_pipeline_session");
    }
    const person = await runJive(["user", "login"]);
    expect(person.exit).toEqual(e.Exit.void);
    expect(person.logs[0]).toContain("Signed in to Jive as fixture-user");
    expect(person.logs[1]).toContain("public key");
    expect(person.stdout + person.stderr + person.logs.join("")).not.toContain("fixture_person_session");
  });

  test("provision sends the kind and the instance --instance gives, the one package.json declares, or { name }", async () => {
    provisioned.length = 0;
    expect((await runJive(["provision", "connector-package-registry", "@acme/widget", "--instance", '{"packageName":"@acme/widget"}'])).exit).toEqual(e.Exit.void);
    writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ jive: { resources: { "connector-package-registry": { "@acme/gadget": { packageName: "@acme/gadget" } } } } }));
    expect((await runJive(["provision", "connector-package-registry", "@acme/gadget"])).exit).toEqual(e.Exit.void);
    expect((await runJive(["provision", "convex-deployment", "acme-app"])).exit).toEqual(e.Exit.void);
    writeFileSync(path.join(workspace, "package.json"), rootManifest);
    expect(provisioned).toEqual([
      { kind: "connector-package-registry", instance: { packageName: "@acme/widget" }, maybePipeline: e.Option.none() },
      { kind: "connector-package-registry", instance: { packageName: "@acme/gadget" }, maybePipeline: e.Option.none() },
      { kind: "convex-deployment", instance: { name: "acme-app" }, maybePipeline: e.Option.none() },
    ]);
  });

  test("provision sends the pipeline --repository and --environment name, and refuses a malformed or half-given one", async () => {
    provisioned.length = 0;
    expect((await runJive(["provision", "convex-deployment", "acme", "--repository", "acme/widget"])).exit).toEqual(e.Exit.void);
    expect((await runJive(["provision", "connector-package-registry", "@acme/widget", "--repository", "acme/widget", "--environment", "latest", "--instance", "{}"])).exit).toEqual(e.Exit.void);
    expect(provisioned.map(({ maybePipeline }) => maybePipeline)).toEqual([
      e.Option.some({ repository: { owner: "acme", name: "widget" }, maybeEnvironment: e.Option.none() }),
      e.Option.some({ repository: { owner: "acme", name: "widget" }, maybeEnvironment: e.Option.some("latest") }),
    ]);
    for (const flags of [["--repository", "widget"], ["--repository", "acme/widget/x"], ["--repository", "/widget"], ["--environment", "latest"]]) {
      expect(errorOf((await runJive(["provision", "convex-deployment", "acme", ...flags])).exit)).toBeInstanceOf(BadArgumentError);
    }
    expect(provisioned).toHaveLength(2);
  });

  test("npm-passkey refuses a --repository that is not <owner>/<name> before asking jive-daemon anything", async () => {
    for (const repository of ["widget", "acme/widget/x", "/widget", "acme/"]) {
      expect(errorOf((await runJive(["npm-passkey", "--repository", repository])).exit)).toEqual(new BadArgumentError({ argument: "--repository", reason: "is <owner>/<name>, e.g. acme/widget" }));
    }
  });

  test("provision prints only the outputs, as one JSON object, on stdout", async () => {
    const convexDeployment = await runJive(["provision", "convex-deployment", "acme-app"]);
    expect(convexDeployment.exit).toEqual(e.Exit.void);
    expect(JSON.parse(convexDeployment.stdout)).toEqual({ url: "https://happy-otter-123.convex.cloud", deployKey: "prod:happy-otter-123|key" });
    const npmPackage = await runJive(["provision", "connector-package-registry", "@acme/widget", "--instance", '{"packageName":"@acme/widget"}']);
    expect(npmPackage.stdout).toBe("{}\n");
  });

  test("outside a workspace, a command says so", async () => {
    process.chdir(scratch);
    try {
      const error = errorOf((await runJive(["unload", "acme", "widget"])).exit);
      expect(error).toBeInstanceOf(BadPreconditionsError);
      expect(error).toEqual(new BadPreconditionsError({
        cause: `${scratch} is in no git repository, and a jive workspace is the nearest git repository from where it runs`,
        fix: "Run this inside the repository, or `jive init` to make this folder one",
      }));
    } finally {
      process.chdir(workspace);
    }
  });
});


describe("organization Git settings across CLI versions", () => {
  const studio: RepositoryConnection = {
    organization: "studio", connectionId: "github:studio", label: "studio", immutableId: "101", ownerImmutableId: "51",
    repository: { owner: "acme", name: "widget" }, gitIdentity: { name: "Studio Author", email: "author@studio.example" },
  };
  const dance: RepositoryConnection = {
    organization: "dance", connectionId: "github:dance", label: "dance", immutableId: "102", ownerImmutableId: "51",
    repository: { owner: "acme", name: "gadget" }, gitIdentity: { name: "Éva Dancer", email: "eva@dance.example" },
  };
  const load = ["load", "acme", "widget"];
  const rewrite = "url.git@github.com:.insteadOf";
  const createRepository = () => {
    const directory = mkdtempSync(path.join(scratch, "git-settings-"));
    sh(["git", "init", "-q"], directory);
    setWorkspaceIdentity(directory);
    writeFileSync(path.join(directory, "README.md"), "workspace\n");
    sh(["git", "add", "README.md"], directory);
    sh(["git", "commit", "-qm", "base"], directory);
    return directory;
  };

  async function runOrganization({ directory, args = ["init"], connections = [studio, dance], environment = {} }: {
    readonly directory: string;
    readonly args?: ReadonlyArray<string>;
    readonly connections?: ReadonlyArray<RepositoryConnection>;
    readonly environment?: Readonly<Record<string, string>>;
  }) {
    const memberships = connections.map(({ organization, repository }) => ({ name: organization, codeRepositories: [repository] }));
    const authority: FixtureReplies = {
      _tag: "Organization", sshProgram: recordingSsh,
      checkoutDependencies: (roots) => e.Effect.succeed(roots.some(repo => repo.name === "widget") ? [dance.repository] : []),
      inventory: () => e.Effect.succeed({ owners: memberships, connections }),
      authorize: (selection) => {
        const match = connections.find(connection => connection.organization === selection.organization &&
          connection.connectionId === selection.connectionId && repositoryId(connection.repository) === repositoryId(selection.repository));
        if (!match) return e.Effect.fail(BadPreconditionsError.withoutFix("Unexpected Git connection"));
        return e.Effect.succeed({
          ...match,
          ...credentialsFor(match.organization),
          transport: { url: `git@github.com:acme/${match.repository.name}.git` },
        });
      },
    };
    const previous = { ...process.env };
    const overrides = { GIT_CONFIG_GLOBAL: organizationConfig, GIT_ALLOW_PROTOCOL: "ssh", ...environment };
    writeFileSync(sshLog, "");
    process.chdir(directory);
    try {
      Object.assign(process.env, overrides);
      return await runJiveWithPrompt({ args, prompt: e.Layer.empty, organizationGit: { authority: fixtureAuthority(authority), memberships } });
    } finally {
      process.chdir(workspace);
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  }

  test("one legacy load after membership removal clears account credentials written over two organization bindings", async () => {
    const directory = createRepository();
    expect((await runOrganization({ directory, args: ["pkg", ...load] })).exit).toEqual(e.Exit.void);
    const checkout = path.join(directory, "packages", "@acme", "widget");
    const nested = path.join(checkout, "gadget");
    const repositories = [{ root: checkout, connection: studio }, { root: nested, connection: dance }];
    for (const { root, connection } of repositories) {
      const { name, email } = connection.gitIdentity;
      for (const variable of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
        expect(sh(["git", "var", variable], root)).toStartWith(`${name} <${email}> `);
      }
      expect(gitConfigIn(root, "core.sshCommand")).toContain(organizationFile(connection.organization));
    }
    process.chdir(checkout);
    try {
      expect((await runJiveWithPrompt({ args: ["init"], prompt: e.Layer.empty, profileIdentity: persona })).exit).toEqual(e.Exit.void);
    } finally {
      process.chdir(workspace);
    }
    for (const { root, connection } of repositories) {
      expect(gitConfigIn(root, "jive.signingkey")).toBe(organizationFile(connection.organization));
      expect(gitConfigIn(root, "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
      expect(gitConfigIn(root, "core.sshCommand")).toContain("jive-ssh");
      expect(gitConfigIn(root, rewrite)).toBe("https://github.com/");
      sh(["git", "config", "--add", rewrite, "https://mirror.example/"], root);
    }
    sh(["git", "config", "user.signingKey", "/manual/sign.pub"], nested);
    sh(["git", "config", "gpg.ssh.program", "/manual/signer"], nested);
    const installed = path.join(checkout, "installed-here.txt");
    writeFileSync(installed, "unchanged");
    const result = await runOrganization({ directory, args: load, connections: [] });
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.logs.join("\n")).toContain("acme/widget");
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(readFileSync(installed, "utf8")).toBe("unchanged");
    for (const { root } of repositories) {
      const config = sh(["git", "config", "--local", "--list"], root);
      expect(config).not.toMatch(/^(?:jive\.|core\.sshcommand=|ssh\.variant=|commit\.gpgsign=|gpg\.format=)/im);
      expect(config).not.toContain("account.pub");
      expect(sh(["git", "config", "--local", "--get-all", rewrite], root)).toBe("https://mirror.example/");
      expect(gitConfigIn(root, "user.email")).toBe(persona.email);
    }
    expect(sh(["git", "config", "--local", "--list"], checkout)).not.toMatch(/^(?:user\.signingkey|gpg\.ssh\.program)=/im);
    expect(gitConfigIn(checkout, "remote.origin.url")).toBe("https://github.com/acme/widget");
    expect(gitConfigIn(nested, "user.signingKey")).toBe("/manual/sign.pub");
    expect(gitConfigIn(nested, "gpg.ssh.program")).toBe("/manual/signer");
  }, 30_000);

  test("a marked organization SSH command cannot claim a replacement signing key or origin", async () => {
    const directory = createRepository();
    sh(["git", "remote", "add", "origin", "https://github.com/acme/gadget"], directory);
    sh(["git", "config", "ssh.variant", "ssh"], directory);
    expect((await runOrganization({ directory })).exit).toEqual(e.Exit.void);
    sh(["git", "config", "user.signingKey", "/manual/key.pub"], directory);
    sh(["git", "config", "remote.origin.url", "ssh://git@github.com/acme/gadget.git"], directory);
    expect((await runOrganization({ directory, connections: [] })).exit).toEqual(e.Exit.void);
    expect(gitConfigIn(directory, "user.signingKey")).toBe("/manual/key.pub");
    expect(gitConfigIn(directory, "remote.origin.url")).toBe("ssh://git@github.com/acme/gadget.git");
    expect(gitConfigIn(directory, "ssh.variant")).toBe("ssh");
    expect(sh(["git", "config", "--local", "--list"], directory)).not.toMatch(/^(?:core\.sshcommand=|jive\.)/im);
  }, 30_000);

  test.each([{ scope: "workspace" }, { scope: "included" }, { scope: "nested" }])("an active $scope config hook stops adoption before staging or installing", async ({ scope }) => {
    const directory = createRepository();
    const checkout = path.join(directory, "packages", "@acme", "widget");
    sh(["git", "clone", "-q", "--recurse-submodules", "https://github.com/acme/widget.git", checkout], directory);
    const nested = path.join(checkout, "gadget");
    sh(["git", "config", "user.signingKey", jiveHomePaths(home).accountPublicKeyFile], nested);
    const marker = path.join(directory, "hook-ran");
    const target = scope === "nested" ? nested : directory;
    const file = path.join(directory, ".git", "extra.config");
    const options = scope === "included" ? ["-f", file] : ["--local"];
    sh(["git", "config", ...options, "hook.checkIndex.event", "post-index-change"], target);
    sh(["git", "config", ...options, "hook.checkIndex.command", `touch ${shellQuote(marker)}`], target);
    if (scope === "included") sh(["git", "config", "include.path", file], directory);
    expect(sh(["git", "config", "--get", "hook.checkIndex.event"], target)).toBe("post-index-change");
    const index = path.join(directory, ".git", "index");
    const before = readFileSync(index);
    const config = path.join(checkout, ".git", "config");
    const previous = readFileSync(config);
    const result = await runOrganization({ directory, args: ["pkg", ...load] });
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("configured Git hook") });
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(index)).toEqual(before);
    expect(readFileSync(config)).toEqual(previous);
    expect(gitConfigIn(nested, "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
    expect(existsSync(path.join(directory, ".gitmodules"))).toBe(false);
    expect(existsSync(path.join(checkout, "installed-here.txt"))).toBe(false);
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);

  test("init accepts matching identities and leaves disabled and cleared hook registrations intact", async () => {
    const directory = createRepository();
    sh(["git", "remote", "add", "origin", "https://github.com/acme/gadget"], directory);
    sh(["git", "config", "author.name", dance.gitIdentity.name], directory);
    sh(["git", "config", "committer.email", dance.gitIdentity.email], directory);
    sh(["git", "config", "hook.disabled.event", "post-index-change"], directory);
    sh(["git", "config", "hook.disabled.command", "exit 1"], directory);
    sh(["git", "config", "hook.disabled.enabled", "false"], directory);
    sh(["git", "config", "hook.cleared.event", "post-checkout"], directory);
    sh(["git", "config", "--add", "hook.cleared.event", ""], directory);
    const environment = { GIT_AUTHOR_EMAIL: dance.gitIdentity.email, GIT_COMMITTER_NAME: dance.gitIdentity.name };
    expect((await runOrganization({ directory, environment })).exit).toEqual(e.Exit.void);
    expect(gitConfigIn(directory, "author.name")).toBe(dance.gitIdentity.name);
    expect(gitConfigIn(directory, "committer.email")).toBe(dance.gitIdentity.email);
    expect(gitConfigIn(directory, "hook.disabled.enabled")).toBe("false");
    expect(gitConfigIn(directory, "hook.cleared.event")).toBe("");
    const local = path.join(directory, ".git", "config");
    const before = readFileSync(local);
    const retry = await runOrganization({ directory, environment: { GIT_COMMITTER_EMAIL: persona.email } });
    expect(errorOf(retry.exit)).toMatchObject({ cause: expect.stringContaining("GIT_COMMITTER_IDENT") });
    expect(readFileSync(local)).toEqual(before);
  }, 30_000);

  test.each([
    { scope: "local", key: "author.name", variable: "GIT_AUTHOR_IDENT" },
    { scope: "local", key: "committer.email", variable: "GIT_COMMITTER_IDENT" },
    { scope: "global", key: "author.email", variable: "GIT_AUTHOR_IDENT" },
    { scope: "global", key: "committer.name", variable: "GIT_COMMITTER_IDENT" },
    { scope: "environment", key: "GIT_AUTHOR_NAME", variable: "GIT_AUTHOR_IDENT" },
    { scope: "environment", key: "GIT_AUTHOR_EMAIL", variable: "GIT_AUTHOR_IDENT" },
    { scope: "environment", key: "GIT_COMMITTER_NAME", variable: "GIT_COMMITTER_IDENT" },
    { scope: "environment", key: "GIT_COMMITTER_EMAIL", variable: "GIT_COMMITTER_IDENT" },
  ])("init refuses a conflicting $scope $key before changing manual settings", async ({ scope, key, variable }) => {
    const directory = createRepository();
    sh(["git", "remote", "add", "origin", "https://github.com/acme/gadget"], directory);
    const local = path.join(directory, ".git", "config");
    const global = path.join(directory, ".git", "global.config");
    writeFileSync(global, readFileSync(organizationConfig));
    const value = key.toLowerCase().endsWith("email") ? "manual@example.com" : "Manual Author";
    const environment: Record<string, string> = { GIT_CONFIG_GLOBAL: global };
    if (scope === "environment") environment[key] = value;
    else sh(["git", "config", "-f", scope === "global" ? global : local, key, value], directory);
    const beforeLocal = readFileSync(local);
    const beforeGlobal = readFileSync(global);
    const result = await runOrganization({ directory, environment });
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining(variable) });
    expect(readFileSync(local)).toEqual(beforeLocal);
    expect(readFileSync(global)).toEqual(beforeGlobal);
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);
});

/**
 * `jive load` and `jive init` in monorepos shaped like the two jive serves: open-empires (its submodules at
 * `packages/<repo>`, whose package names are scoped) and chaine (at `packages/<package name>`, scoped and not), and in
 * repositories nested inside others. Each monorepo is a fresh git repository whose submodules come from the local bare
 * repos, as `git submodule add` records them. None has a package.json saying it is a workspace: the workspace is the
 * nearest git repository from where jive runs.
 */
describe("jive in the nearest git repository", () => {
  /** A repo on "GitHub" (a local bare repo) whose package.json names `packageName`. */
  function publish({ repo, packageName }: { readonly repo: string; readonly packageName: string }) {
    const source = path.join(scratch, "sources", repo);
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: packageName, version: "0.0.0" }));
    sh(["git", "init", "-q"], source);
    sh(["git", "add", "."], source);
    sh(["git", "commit", "-qm", repo], source);
    sh(["git", "clone", "-q", "--bare", source, path.join(remotes, "acme", `${repo}.git`)], scratch);
  }

  /** A monorepo with the given submodules committed, and `persona` as its root's git identity unless `identity` is "none". */
  function monorepo({ name, submodules, identity = "persona" }: {
    readonly name: string;
    readonly submodules: ReadonlyArray<{ readonly url: string; readonly path: string }>;
    readonly identity?: "persona" | "none";
  }): string {
    const root = path.join(scratch, "monorepos", name);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "README.md"), `${name}\n`);
    sh(["git", "init", "-q"], root);
    if (identity === "persona") setWorkspaceIdentity(root);
    for (const submodule of submodules) sh(["git", "submodule", "add", "-q", submodule.url, submodule.path], root);
    sh(["git", "add", "."], root);
    sh(["git", "commit", "-qm", name], root);
    return root;
  }
  const acme = (repo: string) => `https://github.com/acme/${repo}`;

  async function runJiveIn(
    directory: string,
    args: ReadonlyArray<string>,
    prompt: Parameters<typeof runJiveWithPrompt>[0]["prompt"] = e.Layer.empty,
    profileIdentity?: GitIdentity,
  ): Promise<Outcome> {
    process.chdir(directory);
    try {
      return await runJiveWithPrompt({ args, prompt, profileIdentity });
    } finally {
      process.chdir(workspace);
    }
  }

  const succeeded = (outcome: Outcome): Outcome => {
    if (e.Exit.isFailure(outcome.exit)) throw new Error(`jive failed: ${JSON.stringify(e.Cause.squash(outcome.exit.cause))}`);
    return outcome;
  };
  const loaded = async (directory: string, repo: string, prompt?: Parameters<typeof runJiveWithPrompt>[0]["prompt"]) =>
    succeeded(await runJiveIn(directory, ["load", "acme", repo], prompt));

  /** Whether every file `repository` tracks is as committed and nothing untracked appeared: `git status` shows nothing. */
  const status = (repository: string) => sh(["git", "status", "--porcelain", "--ignore-submodules=none"], repository);

  test.each([
    { change: "unstaged URL", repo: "gadget", cause: ".gitmodules does not match" },
    { change: "unrelated unstaged .gitmodules edit", repo: "widget", cause: ".gitmodules does not match" },
    { change: "different indexed URL", repo: "widget", cause: ".gitmodules does not match" },
    { change: "staged URL with a different checkout", repo: "gadget", cause: "different origin" },
    { change: "changed origin", repo: "widget", cause: "different origin" },
    { change: "missing origin", repo: "widget", cause: "different origin" },
    { change: "insteadOf", repo: "widget", cause: "different effective origin" },
    { change: "pushInsteadOf", repo: "widget", cause: "different effective origin" },
    { change: "locked index", repo: "widget", cause: "cannot remove the selected submodule" },
    { change: "locked .gitmodules", repo: "widget", cause: "Cannot safely update" },
  ])("both unload spellings preserve local work and links ($change)", async ({ change, repo, cause }) => {
    const relativePath = "packages/@acme/widget";
    const root = monorepo({ name: "unload " + change, submodules: [{ url: acme("widget"), path: relativePath }] });
    const checkout = path.join(root, relativePath);
    const link = path.join(root, "node_modules", "@acme", "widget");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(checkout, link, "dir");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@acme/root", private: true }));
    const localFile = path.join(checkout, "local.txt");
    writeFileSync(localFile, "untracked work");
    const manifest = path.join(checkout, "package.json");
    const edited = readFileSync(manifest, "utf8") + "\n";
    writeFileSync(manifest, edited);
    const gitmodules = path.join(root, ".gitmodules");
    const original = readFileSync(gitmodules, "utf8");
    if (change === "changed origin") {
      sh(["git", "remote", "set-url", "origin", acme("gadget")], checkout);
    } else if (change === "missing origin") {
      sh(["git", "remote", "remove", "origin"], checkout);
    } else if (change === "insteadOf" || change === "pushInsteadOf") {
      sh(["git", "config", `url.git@github.com:another-owner/.${change}`, "https://github.com/acme/"], checkout);
    } else if (change === "locked index") {
      writeFileSync(path.join(root, ".git", "index.lock"), "");
    } else if (change === "locked .gitmodules") {
      writeFileSync(gitmodules + ".lock", "");
    } else if (change === "unrelated unstaged .gitmodules edit") {
      writeFileSync(gitmodules, original + "# keep this comment unstaged\n");
    } else {
      sh(["git", "config", "-f", ".gitmodules", `submodule.${relativePath}.url`, acme("gadget")], root);
      if (change !== "unstaged URL") sh(["git", "add", ".gitmodules"], root);
      if (change === "different indexed URL") {
        sh(["git", "update-index", "--assume-unchanged", ".gitmodules"], root);
        writeFileSync(gitmodules, original);
      }
    }
    const working = readFileSync(gitmodules, "utf8");
    const index = sh(["git", "ls-files", "--stage"], root);
    const config = readFileSync(path.join(root, ".git", "config"), "utf8");
    const checkoutConfig = path.join(sh(["git", "rev-parse", "--absolute-git-dir"], checkout), "config");
    const settings = readFileSync(checkoutConfig, "utf8");
    for (const { prefix } of unloadCommands) {
      const result = await unload({ root, prefix, repo });
      expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining(cause) });
      expect(result.stderr).not.toContain("bun install");
      expect(realpathSync(link)).toBe(checkout);
      expect(readFileSync(localFile, "utf8")).toBe("untracked work");
      expect(readFileSync(manifest, "utf8")).toBe(edited);
      expect(readFileSync(gitmodules, "utf8")).toBe(working);
      expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
      expect(readFileSync(path.join(root, ".git", "config"), "utf8")).toBe(config);
      expect(readFileSync(checkoutConfig, "utf8")).toBe(settings);
    }
  }, 30_000);

  test.each([{ state: "checked out" }, { state: "deinitialized" }])("both unload spellings keep a $state nested submodule's linked worktree", async ({ state }) => {
    const root = monorepo({ name: "nested worktree " + state, submodules: [{ url: acme("widget"), path: "packages/@acme/widget" }] });
    const checkout = path.join(root, "packages", "@acme", "widget");
    const nested = path.join(checkout, "gadget");
    const linked = path.join(scratch, "linked " + state);
    sh(["git", "submodule", "update", "--init", "--", "gadget"], checkout);
    sh(["git", "worktree", "add", "--detach", linked], nested);
    writeFileSync(path.join(linked, "gadget.txt"), "unpushed\n");
    sh(["git", "commit", "-qam", "only in the linked worktree"], linked);
    const head = sh(["git", "rev-parse", "HEAD"], linked);
    writeFileSync(path.join(linked, "gadget.txt"), "staged\n");
    sh(["git", "add", "gadget.txt"], linked);
    if (state === "deinitialized") sh(["git", "submodule", "deinit", "-f", "--", "gadget"], checkout);
    const link = path.join(root, "node_modules", "@acme", "widget");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(checkout, link, "dir");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@acme/root", private: true }));
    const index = sh(["git", "ls-files", "--stage"], root);
    for (const { prefix } of unloadCommands) {
      const result = await unload({ root, prefix });
      expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("shared by other working trees") });
      expect(result.stderr).not.toContain("bun install");
      expect(realpathSync(link)).toBe(checkout);
      expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
      expect(sh(["git", "rev-parse", "HEAD"], linked)).toBe(head);
      expect(sh(["git", "show", "HEAD:gadget.txt"], linked)).toBe("unpushed");
      expect(sh(["git", "show", ":gadget.txt"], linked)).toBe("staged");
    }
  }, 30_000);

  test.each(unloadCommands)("$command restores the link to a checkout moved by a dependent's install script", async ({ command, prefix }) => {
    const root = monorepo({ name: command + "-moved", submodules: [{ url: acme("widget"), path: "packages/@acme/widget" }] });
    const checkout = path.join(root, "packages", "@acme", "widget");
    const link = path.join(root, "node_modules", "@acme", "widget");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(checkout, link, "dir");
    writeFileSync(path.join(checkout, "local.txt"), "untracked work");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({
      name: "@acme/root", private: true, scripts: { postinstall: "git mv packages/@acme/widget packages/@acme/moved" },
    }));
    const result = await unload({ root, prefix });
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("changed while unlinking") });
    expect(realpathSync(link)).toBe(path.join(root, "packages", "@acme", "moved"));
    expect(readFileSync(path.join(root, "packages", "@acme", "moved", "local.txt"), "utf8")).toBe("untracked work");
    expect(sh(["git", "ls-files", "--stage", "--", "packages/@acme/moved"], root)).toStartWith("160000 ");
  }, 30_000);

  test.each(unloadCommands)("$command preserves both embedded checkouts after a same-origin replacement", async ({ command, prefix }) => {
    const root = monorepo({ name: command + "-replaced", submodules: [] });
    const relativePath = "packages/@acme/widget";
    const checkout = path.join(root, relativePath);
    const replacement = path.join(scratch, command + "-replacement");
    sh(["git", "clone", "-q", acme("widget"), relativePath], root);
    sh(["git", "config", "-f", ".gitmodules", `submodule.${relativePath}.path`, relativePath], root);
    sh(["git", "config", "-f", ".gitmodules", `submodule.${relativePath}.url`, acme("widget")], root);
    sh(["git", "add", ".gitmodules", relativePath], root);
    const index = sh(["git", "ls-files", "--stage"], root);
    expect(index).toContain("160000 ");
    writeFileSync(path.join(checkout, "local.txt"), "original");
    sh(["git", "clone", "-q", acme("widget"), replacement], root);
    writeFileSync(path.join(replacement, "local.txt"), "replacement");
    sh(["git", "add", "local.txt"], replacement);
    sh(["git", "commit", "-qm", "independent work"], replacement);
    const head = sh(["git", "rev-parse", "HEAD"], replacement);
    const link = path.join(root, "node_modules", "@acme", "widget");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(checkout, link, "dir");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({
      name: "@acme/root", private: true,
      scripts: { postinstall: `mv ${relativePath} saved && mv ${shellQuote(replacement)} ${relativePath}` },
    }));
    const result = await unload({ root, prefix });
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("changed while unlinking") });
    expect(readFileSync(path.join(root, "saved", "local.txt"), "utf8")).toBe("original");
    expect(readFileSync(path.join(checkout, "local.txt"), "utf8")).toBe("replacement");
    expect(sh(["git", "rev-parse", "HEAD"], checkout)).toBe(head);
    expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
    expect(existsSync(link)).toBe(false);
  }, 30_000);

  test.each(unloadCommands)("$command restores both links after the second install fails and retries both installs", async ({ command, prefix }) => {
    const root = monorepo({ name: command + "-retry", submodules: [
      { url: acme("widget"), path: "packages/@acme/widget" },
      { url: acme("inner"), path: "packages/@acme/inner" },
    ] });
    const checkout = path.join(root, "packages", "@acme", "widget");
    const inner = path.join(root, "packages", "@acme", "inner");
    sh(["git", "config", "url.git@github.com:.insteadOf", "https://github.com/"], checkout);
    const build = path.join(checkout, "dist", "base");
    mkdirSync(build, { recursive: true });
    const dependents = [{ directory: root, target: checkout }, { directory: inner, target: build }].map(({ directory, target }) => {
      const link = path.join(directory, "node_modules", "@acme", "widget");
      const original = path.relative(path.dirname(link), target);
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(original, link, "dir");
      writeFileSync(path.join(directory, "package.json"), JSON.stringify({
        name: directory === root ? "@acme/root" : "@acme/inner", private: true,
        scripts: { postinstall: "echo attempt >> attempts" + (directory === inner ? " && test -f ready" : "") },
      }));
      return { directory, link, original, target };
    });
    const index = sh(["git", "ls-files", "--stage"], root);
    const result = await unload({ root, prefix });
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("bun install in @acme/inner exited") });
    expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
    for (const { directory, link, original, target } of dependents) {
      expect(readFileSync(path.join(directory, "attempts"), "utf8")).toBe("attempt\n");
      expect(readlinkSync(link)).toBe(original);
      expect(realpathSync(link)).toBe(target);
    }
    writeFileSync(path.join(inner, "ready"), "");
    expect((await unload({ root, prefix })).exit).toEqual(e.Exit.void);
    for (const { directory, link } of dependents) {
      expect(readFileSync(path.join(directory, "attempts"), "utf8")).toBe("attempt\nattempt\n");
      expect(existsSync(link)).toBe(false);
    }
    expect(existsSync(checkout)).toBe(false);
    expect(sh(["git", "ls-files", "--", "packages/@acme/widget"], root)).toBe("");
  }, 30_000);

  test.each(unloadCommands)("$command leaves a failed install's replacement untouched", async ({ command, prefix }) => {
    const root = monorepo({ name: command + "-occupied", submodules: [{ url: acme("widget"), path: "packages/@acme/widget" }] });
    const checkout = path.join(root, "packages", "@acme", "widget");
    const link = path.join(root, "node_modules", "@acme", "widget");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(checkout, link, "dir");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({
      name: "@acme/root", private: true,
      scripts: { postinstall: "mkdir -p node_modules/@acme/widget && echo keep > node_modules/@acme/widget/new.txt && exit 1" },
    }));
    const result = await unload({ root, prefix });
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("bun install in @acme/root exited") });
    expect(realpathSync(link)).toBe(link);
    expect(readFileSync(path.join(link, "new.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(path.join(checkout, ".git"))).toBe(true);
    expect(sh(["git", "ls-files", "--stage", "--", "packages/@acme/widget"], root)).toStartWith("160000 ");
  }, 30_000);

  /**
   * A prompt that records each question and answers it, as a person at a terminal would; or, with `terminal: false`,
   * one that fails every question as jive's real prompt does when its input is not a terminal.
   */
  function prompting({ terminal, identity = typed }: { readonly terminal: boolean; readonly identity?: { readonly name: string; readonly email: string } }) {
    const asked: Array<string> = [];
    const prompt = TerminalPromptImpl.mockLayer({
      *ask(question: string) {
        asked.push(question);
        if (!terminal) return yield* new NoTerminalToAsk();
        return question === "Name:" ? identity.name : identity.email;
      },
    });
    return { asked, prompt };
  }
  const typed = { name: "  Łukasz O'Brien-Müller ", email: " lukasz@example.com " };

  beforeAll(() => {
    publish({ repo: "aoe2-in-browser", packageName: "@acme/aoe2-in-browser" });
    publish({ repo: "open-empires-web", packageName: "@acme/open-empires-web" });
    publish({ repo: "decomp-project-image", packageName: "decomp-project-image" });
    publish({ repo: "jive", packageName: "@jive-sh/jive" });
    publish({ repo: "jive-abstract-library", packageName: "jive-abstract-library" });
    // A repo whose package name is not its repo name: its place follows the package name.
    publish({ repo: "server-repo", packageName: "@jive-sh/server" });
    publish({ repo: "inner", packageName: "@acme/inner" });
  });

  const named = (name: string) => ({ owner: "acme", name });
  const author = { name: "Studio Author", email: "author@studio.example" };
  const otherAuthor = { name: "Studio Maintainer", email: "maintainer@studio.example" };
  const observation = (name: string, connectionId = "github:author") => ({
    ownerImmutableId: "51",
    immutableId: String(101 + ["widget", "gadget", "inner", "server-repo", "site", "jive", "decomp-project-image"].indexOf(name.toLowerCase())),
    connectionId, label: connectionId,
  });
  const studioConnections = (name: string) => [
    { organization: "studio", repository: named(name), ...observation(name), gitIdentity: author },
    { organization: "studio", repository: named(name), ...observation(name, "github:maintainer"), gitIdentity: otherAuthor },
  ];
  const organizationFixture = (input: {
    readonly authority?: OrganizationGit;
    readonly directory: string;
    readonly args: ReadonlyArray<string>;
    readonly memberships: MemberOrganizations;
    readonly answer?: string;
    readonly dependencies?: ReadonlyArray<string>;
    readonly refuse?: string;
    readonly revokedBinding?: GitConnectionSelection;
    readonly connections?: ReadonlyArray<RepositoryConnection>;
    readonly unavailable?: "directory" | "dependencies" | "inventory" | "authorization";
    readonly wrongBinding?: "organization" | "url" | "repository" | "connection" | "identity" | "email" | "immutableId" | "ownerImmutableId";
    readonly profileIdentity?: GitIdentity;
    readonly environment?: Readonly<Record<string, string>>;
  }) => {
    const asked: Array<string> = [];
    const authorized: Array<string> = [];
    const selections: Array<GitConnectionSelection> = [];
    const connections = input.connections ?? input.memberships.flatMap(({ name: organization, codeRepositories }) =>
      codeRepositories.map(repository => ({ organization, repository, ...observation(repository.name), gitIdentity: author })));
    const authority: FixtureReplies = {
      _tag: "Organization",
      sshProgram: recordingSsh,
      checkoutDependencies: () => input.unavailable === "dependencies"
        ? e.Effect.fail(new BadPreconditionsError({ cause: "Dependencies unavailable", fix: "Retry later" }))
        : e.Effect.succeed((input.dependencies ?? []).map(named)),
      inventory: ({ directory }) => input.unavailable === "inventory"
        ? e.Effect.fail(new BadPreconditionsError({ cause: "Inventory unavailable", fix: "Retry later" }))
        : e.Effect.succeed({ owners: directory, connections }),
      authorize: (selection) => {
        const { organization, repository, connectionId } = selection;
        selections.push(selection);
        authorized.push(`${repository.name}:${organization}`);
        const offered = connections.find(connection => connection.organization === organization &&
          connection.connectionId === connectionId && repositoryId(connection.repository) === repositoryId(repository));
        if (!offered || input.unavailable === "authorization") {
          return e.Effect.fail(new BadPreconditionsError({ cause: "Authorization unavailable", fix: "Retry later" }));
        }
        const binding = {
          ...selection,
          label: offered.label,
          immutableId: input.wrongBinding === "immutableId" ? "999" : offered.immutableId,
          ownerImmutableId: input.wrongBinding === "ownerImmutableId" ? "999" : offered.ownerImmutableId,
          repository: input.wrongBinding === "repository" ? named("other") : repository,
          organization: input.wrongBinding === "organization" ? "Other" : organization,
          connectionId: input.wrongBinding === "connection" ? "github:another" : connectionId,
          gitIdentity: input.wrongBinding === "identity" ? otherAuthor :
            input.wrongBinding === "email" ? { ...author, email: "" } : offered.gitIdentity,
          ...credentialsFor(organization),
          transport: { url: input.wrongBinding === "url" ? "git@github.com:acme/other.git" : `git@github.com:${repository.owner}/${repository.name}.git` },
        };
        if (input.refuse === repository.name) {
          return e.Effect.fail(new RepositoryAccessRevoked({ binding: { ...binding, ...input.revokedBinding } }));
        }
        return e.Effect.succeed(binding);
      },
    };
    const prompt = TerminalPromptImpl.mockLayer({
      *ask(question: string) {
        asked.push(question);
        if (input.answer === undefined) return yield* new NoTerminalToAsk();
        return input.answer;
      },
    });
    const run = async () => {
      const environment = { GIT_CONFIG_GLOBAL: organizationConfig, GIT_ALLOW_PROTOCOL: "ssh", ...input.environment };
      const previous = { ...process.env };
      Object.assign(process.env, environment);
      writeFileSync(sshLog, "");
      process.chdir(input.directory);
      try {
        const memberships = input.unavailable === "directory" ? new DaemonRefused({ message: "private diagnostics" }) : input.memberships;
        return await runJiveWithPrompt({ args: input.args, prompt, profileIdentity: input.profileIdentity, organizationGit: { authority: input.authority ?? fixtureAuthority(authority), memberships } });
      } finally {
        process.chdir(workspace);
        for (const name of Object.keys(environment)) {
          if (previous[name] === undefined) delete process.env[name];
          else process.env[name] = previous[name];
        }
      }
    };
    return { run, asked, authorized, selections };
  };

  test.each([
    { command: "init", args: ["init"] },
    { command: "pkg load", args: ["pkg", "load", "acme", "widget"] },
    { command: "legacy load", args: ["load", "acme", "widget"] },
  ])("$command uses provider choices and explicit keys despite JIVE_SSH_ORG", async ({ command, args }) => {
    const init = command === "init";
    const directory = monorepo({ name: "provider-" + command, submodules: [], identity: "none" });
    if (init) sh(["git", "remote", "add", "origin", acme("site")], directory);
    const accountId = "provider-account";
    const organization = "provider-org";
    const publicKey = "ssh-ed25519 " + Buffer.concat([
      Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 29),
    ]).toString("base64");
    const ssh = jiveHomePaths(home).sshDirectory;
    mkdirSync(ssh, { recursive: true });
    const file = path.join(ssh, organization + ".pub");
    writeFileSync(file, publicKey + "\n");
    const widget = path.join(remotes, "acme", "widget.git");
    const head = sh(["git", "rev-parse", "HEAD"], widget);
    const gitlink = sh(["git", "rev-parse", "HEAD:gadget"], widget);
    const inspected: string[] = [];
    const rechecked: string[] = [];
    const authority = new OrganizationGitProvider({ sshProgram: recordingSsh, session: {
      accountId,
      *isCurrent() { return true; },
      *gitSetupMatches(targets) {
        return targets.map(target => {
          const index = ["acme/site", "acme/widget", "acme/gadget"].indexOf(target.id);
          expect(index).toBeGreaterThanOrEqual(0);
          return {
            ...target, status: "matched", complete: true,
            matches: ["forge:a", "forge:b"].map((connectionId, choice) => ({
              ...target, accountId, organization, organizationId: "provider-org-id", connectionId,
              immutableId: String(100 + index), ownerImmutableId: "51", observationId: String(index * 2 + choice + 1).repeat(64),
              url: "git@github.com:" + target.id + ".git",
            })),
          };
        });
      },
      *commitIdentity({ match }) {
        return { status: "found", gitIdentity: match.connectionId === "forge:a" ? author : otherAuthor };
      },
      *checkoutTree({ match, maybeCommit }) {
        expect(readFileSync(sshLog, "utf8")).toBe("");
        inspected.push(match.id);
        const top = match.id === "acme/widget";
        expect(maybeCommit).toEqual(top ? e.Option.none() : e.Option.some(gitlink));
        return {
          status: "complete", match, commit: top ? head : gitlink,
          gitlinks: top ? [{ host: match.host, id: "acme/gadget", commit: gitlink }] : [],
        };
      },
      *recheckGitSetupMatch(match) {
        rechecked.push(match.id + " " + match.connectionId);
        return { status: "authorized", match, signing: true, transport: true, publicKey };
      },
    } });
    const fixture = organizationFixture({
      directory, args, authority, answer: init ? "2" : "2 1", environment: { JIVE_SSH_ORG: "studio" },
      memberships: [{ name: organization, codeRepositories: [] }],
    });
    succeeded(await fixture.run());
    expect(fixture.asked).toHaveLength(1);
    expect(inspected).toEqual(init ? [] : ["acme/widget", "acme/widget", "acme/gadget", "acme/gadget"]);
    const root = init ? directory : path.join(directory, "packages", "@acme", "widget");
    expect(gitConfigIn(root, "user.name")).toBe(otherAuthor.name);
    expect(gitConfigIn(root, "user.signingKey")).toBe(file);
    expect(gitConfigIn(root, "core.sshCommand")).toContain(file);
    expect(rechecked.filter(item => item === (init ? "acme/site" : "acme/widget") + " forge:b").length).toBeGreaterThan(1);
    if (!init) {
      const nested = path.join(root, "gadget");
      expect(gitConfigIn(nested, "user.email")).toBe(author.email);
      expect(gitConfigIn(nested, "user.signingKey")).toBe(file);
      expect(rechecked).toContain("acme/gadget forge:a");
      expect(readFileSync(sshLog, "utf8")).toContain("-i " + file);
      expect(readFileSync(sshLog, "utf8")).not.toContain("studio.pub");
    }
  }, 30_000);

  const expectNoJiveSettings = (directory: string) => {
    const config = sh(["git", "config", "--local", "--list"], directory);
    expect(config).not.toMatch(/^(?:user\.signingkey|gpg\.ssh\.program|gpg\.format|commit\.gpgsign|core\.sshcommand|ssh\.variant|jive\..*)=/im);
    expect(config).not.toContain("url.git@github.com:.insteadof=https://github.com/");
  };

  test("an unmatched root needs no personal or local identity for a subsequent package load", async () => {
    const directory = monorepo({ name: "unowned-root", submodules: [], identity: "none" });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    const memberships = [{ name: "studio", codeRepositories: [named("inner")] }];
    const init = organizationFixture({ directory, args: ["init"], profileIdentity: persona, memberships });
    const result = succeeded(await init.run());
    expect(result.logs.filter(line => line.includes("Skipping Git setup and fetch for acme/site"))).toHaveLength(1);
    expect(init.asked).toEqual([]);
    expect(sh(["git", "config", "--local", "--list"], directory)).not.toMatch(/^user\.(name|email)=/m);
    expectNoJiveSettings(directory);
    succeeded(await organizationFixture({ directory, args: ["pkg", "load", "acme", "inner"], memberships }).run());
    const inner = path.join(directory, "packages", "@acme", "inner");
    expect(gitConfigIn(inner, "user.name")).toBe(author.name);
    expect(gitConfigIn(inner, "user.email")).toBe(author.email);
    expect(gitConfigIn(inner, "user.signingKey")).toBe(organizationFile("studio"));
    expect(sh(["git", "config", "--local", "--list"], directory)).not.toMatch(/^user\.(name|email)=/m);
    expectNoJiveSettings(directory);
  }, 30_000);

  test("migration removes account settings only, including just the Jive value of a multivalued rewrite", async () => {
    const directory = monorepo({ name: "unowned-account", submodules: [] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    succeeded(await runJiveIn(directory, ["init"]));
    expect(gitConfigIn(directory, "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
    sh(["git", "config", "--add", "url.git@github.com:.insteadOf", "https://mirror.example/"], directory);
    sh(["git", "config", "user.useConfigOnly", "true"], directory);
    const init = organizationFixture({ directory, args: ["init"], memberships: [] });
    succeeded(await init.run());
    succeeded(await init.run());
    expectNoJiveSettings(directory);
    expect(gitConfigIn(directory, "url.git@github.com:.insteadOf")).toBe("https://mirror.example/");
    expect(gitConfigIn(directory, "user.useConfigOnly")).toBe("true");
    expect(gitConfigIn(directory, "remote.origin.url")).toBe(acme("site"));
    expect(gitConfigIn(directory, "user.email")).toBe(persona.email);
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);

  test("unowned init leaves independent user signing, SSH and remote settings alone", async () => {
    const directory = monorepo({ name: "personal-config", submodules: [] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    const local = {
      "user.signingKey": "/keys/mine.pub", "core.sshCommand": "/bin/my-ssh", "gpg.ssh.program": "/bin/my-signer",
      "gpg.format": "ssh", "ssh.variant": "ssh", "commit.gpgSign": "true", "remote.origin.pushurl": acme("fork"),
    };
    for (const [key, value] of Object.entries(local)) sh(["git", "config", key, value], directory);
    succeeded(await organizationFixture({ directory, args: ["init"], memberships: [] }).run());
    for (const [key, value] of Object.entries(local)) expect(gitConfigIn(directory, key)).toBe(value);
  }, 30_000);

  test.each([{ reason: "membership" }, { reason: "grant" }])("repeated init disables a previous organization binding after losing the $reason", async ({ reason }) => {
    const directory = monorepo({ name: "lost-" + reason, submodules: [] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    const memberships = [{ name: "studio", codeRepositories: [named("site")] }];
    const init = organizationFixture({ directory, args: ["init"], memberships });
    succeeded(await init.run());
    succeeded(await init.run());
    expect(gitConfigIn(directory, "core.sshCommand")).toContain(organizationFile("studio"));
    const lost = await organizationFixture({
      directory, args: ["init"], ...(reason === "membership" ? { memberships: [] } : { memberships, refuse: "site" }),
    }).run();
    if (reason === "membership") succeeded(lost);
    else expect(errorOf(lost.exit)).toMatchObject({ cause: "Git access refused" });
    expectNoJiveSettings(directory);
    expect(gitConfigIn(directory, "remote.origin.url")).toBe(acme("site"));
    expect(gitConfigIn(directory, "user.email")).toBe(persona.email);
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);

  test("revocation preserves settings the user replaced since the previous init", async () => {
    const directory = monorepo({ name: "changed-after-init", submodules: [] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    succeeded(await organizationFixture({ directory, args: ["init"], memberships: [{ name: "studio", codeRepositories: [named("site")] }] }).run());
    sh(["git", "config", "user.signingKey", "/personal/key.pub"], directory);
    sh(["git", "config", "core.sshCommand", "/personal/ssh"], directory);
    succeeded(await organizationFixture({ directory, args: ["init"], memberships: [] }).run());
    expect(gitConfigIn(directory, "user.signingKey")).toBe("/personal/key.pub");
    expect(gitConfigIn(directory, "core.sshCommand")).toBe("/personal/ssh");
    expect(sh(["git", "config", "--local", "--list"], directory)).not.toContain("studio");
  }, 30_000);

  test.each([
    { key: "GIT_SSH_COMMAND" }, { key: "GIT_SSH" }, { key: "GIT_SSH_VARIANT" }, { key: "GIT_CONFIG_PARAMETERS" },
  ])("rejects $key before selecting keys, fetching or staging", async ({ key }) => {
    const directory = monorepo({ name: "override-" + key, submodules: [] });
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "inner"], memberships: [{ name: "studio", codeRepositories: [named("inner")] }],
      environment: { [key]: "private-override-value" },
    });
    const result = await fixture.run();
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining(key) });
    expect(JSON.stringify(result)).not.toContain("private-override-value");
    expect(fixture.authorized).toEqual([]);
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(status(directory)).toBe("");
  });

  test.each([
    { option: "insteadOf", pattern: "git@github.com:acme/" },
    { option: "pushInsteadOf", pattern: "git@github.com:" },
  ])("a fresh load refuses a selected URL redirected by $option", async ({ option, pattern }) => {
    const directory = monorepo({ name: "rewritten-" + option, submodules: [] });
    sh(["git", "config", "url.file:///unexpected/." + option, pattern], directory);
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "inner"], memberships: [{ name: "studio", codeRepositories: [named("inner")] }],
    });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: expect.stringContaining("URL rewrite") });
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(status(directory)).toBe("");
    expect(existsSync(path.join(directory, "packages"))).toBe(false);
  });

  test.each([
    { name: "fetch", key: "url.file:///elsewhere/.insteadOf", value: "https://github.com/acme/" },
    { name: "push", key: "url.file:///elsewhere/.pushInsteadOf", value: "https://github.com/acme/" },
    { name: "pushurl", key: "remote.origin.pushurl", value: "https://private-value@example.invalid/repo" },
    { name: "command", key: "core.sshCommand", value: "/bin/some-other-ssh" },
    { name: "variant", key: "ssh.variant", value: "plink" },
    { name: "remote", key: "branch.main.remote", value: "elsewhere" },
  ])("a conflicting $name setting stops adoption before changing the index or running scripts", async ({ name, key, value }) => {
    const directory = monorepo({ name: "adopt-" + name, submodules: [] });
    const checkout = path.join(directory, "packages", "@acme", "widget");
    sh(["git", "clone", "-q", acme("widget"), checkout], directory);
    sh(["git", "config", key, value], checkout);
    const before = readFileSync(path.join(checkout, ".git", "config"), "utf8");
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], memberships: [{ name: "studio", codeRepositories: [named("widget"), named("gadget")] }],
    });
    const result = await fixture.run();
    expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining("Conflicting Git") });
    expect(JSON.stringify(result)).not.toContain("private-value");
    expect(sh(["git", "diff", "--cached", "--name-only"], directory)).toBe("");
    expect(readFileSync(path.join(checkout, ".git", "config"), "utf8")).toBe(before);
    expect(existsSync(path.join(checkout, "installed-here.txt"))).toBe(false);
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);

  test("a retained submodule with a missing commit must match the gitlink repository before any fetch", async () => {
    const directory = monorepo({ name: "cached-origin", submodules: [{ path: "inner", url: acme("inner") }] });
    const cached = path.join(directory, ".git", "modules", "inner");
    const remote = path.join(remotes, "acme", "inner.git");
    sh(["git", "submodule", "deinit", "-f", "--all"], directory);
    const target = sh(["git", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "only at origin"], remote);
    sh(["git", "update-ref", "refs/heads/target", target], remote);
    sh(["git", "update-index", "--cacheinfo", "160000," + target + ",inner"], directory);
    const config = path.join(cached, "config");
    sh(["git", "config", "-f", config, "remote.origin.url", acme("server-repo")], directory);
    const fixture = organizationFixture({
      directory, args: ["init"], memberships: [{ name: "studio", codeRepositories: [named("inner")] }],
    });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: expect.stringContaining("different origin") });
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(existsSync(path.join(directory, "inner", ".git"))).toBe(false);
    expect(sh(["git", "config", "-f", config, "remote.origin.url"], directory)).toBe(acme("server-repo"));
    sh(["git", "config", "-f", config, "remote.origin.url", acme("inner")], directory);
    succeeded(await fixture.run());
    const calls = readFileSync(sshLog, "utf8");
    expect(calls).toContain(organizationFile("studio"));
    expect(calls.split("\n")).toContain("git@github.com:acme/inner.git");
    expect(gitConfigIn(path.join(directory, "inner"), "core.sshCommand")).not.toContain("GIT_DIR=");
    expect(calls).toContain("git@github.com git-upload-pack 'acme/inner.git'");
    expect(calls).not.toContain("server-repo");
    expect(sh(["git", "rev-parse", "HEAD"], path.join(directory, "inner"))).toBe(target);
    expect(gitConfigIn(path.join(directory, "inner"), "remote.origin.url")).toBe("git@github.com:acme/inner.git");
  }, 30_000);

  test("a retained commit missing a blob cannot fetch it from a secondary promisor remote", async () => {
    const directory = monorepo({ name: "cached-promisor", submodules: [{ path: "inner", url: acme("inner") }] });
    const inner = path.join(directory, "inner");
    const config = path.join(directory, ".git", "modules", "inner", "config");
    const memberships = [{ name: "studio", codeRepositories: [named("inner")] }];
    succeeded(await organizationFixture({
      directory, args: ["init"], memberships: [{ name: "dance", codeRepositories: [named("inner")] }],
    }).run());
    expect(gitConfigIn(inner, "core.sshCommand")).toContain(organizationFile("dance"));
    const blob = sh(["git", "rev-parse", "HEAD:package.json"], path.join(remotes, "acme", "server-repo.git"));
    sh(["git", "update-index", "--add", "--cacheinfo", "100644," + blob + ",promised.json"], inner);
    const tree = sh(["git", "write-tree", "--missing-ok"], inner);
    const target = sh(["git", "-c", "commit.gpgSign=false", "commit-tree", tree, "-p", "HEAD", "-m", "missing blob"], inner);
    sh(["git", "read-tree", "HEAD"], inner);
    sh(["git", "update-index", "--cacheinfo", "160000," + target + ",inner"], directory);
    sh(["git", "remote", "add", "cache", "git@github.com:acme/server-repo.git"], inner);
    sh(["git", "config", "remote.cache.promisor", "true"], inner);
    expect(sh(["git", "--no-lazy-fetch", "rev-list", "--objects", "--missing=print", target], inner).split("\n")).toContain("?" + blob);
    sh(["git", "--no-lazy-fetch", "submodule", "deinit", "-f", "--all"], directory);
    const before = readFileSync(config, "utf8");
    const fixture = organizationFixture({ directory, args: ["init"], memberships });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: expect.stringContaining("promisor") });
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(readFileSync(config, "utf8")).toBe(before);
    expect(existsSync(path.join(inner, ".git"))).toBe(false);
    const skipped = succeeded(await organizationFixture({ directory, args: ["init"], memberships: [] }).run());
    expect(skipped.logs.filter(line => line.includes("Skipping Git setup and fetch for acme/inner"))).toHaveLength(1);
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(existsSync(path.join(inner, ".git"))).toBe(false);
  }, 30_000);

  test("a failed fresh nested fetch leaves no checkout and a repeat load installs the indexed commit", async () => {
    const directory = monorepo({ name: "nested-retry", submodules: [] });
    const checkout = path.join(directory, "packages", "@acme", "widget");
    sh(["git", "clone", "-q", acme("widget"), checkout], directory);
    const target = sh(["git", "rev-parse", ":gadget"], checkout);
    const gadget = path.join(checkout, "gadget");
    const installed = path.join(checkout, "installed-here.txt");
    const input = {
      directory, args: ["pkg", "load", "acme", "widget"],
      memberships: [{ name: "studio", codeRepositories: [named("widget"), named("gadget")] }],
    };
    const failed = await organizationFixture({ ...input, environment: { GIT_ALLOW_PROTOCOL: "none" } }).run();
    expect(errorOf(failed.exit)).toBeInstanceOf(BadPreconditionsError);
    expect(failed.stderr).toContain("fetch --no-recurse-submodules origin " + target);
    const gitDirectory = sh(["git", "rev-parse", "--absolute-git-dir"], checkout);
    const staging = () => [...new Bun.Glob("jive-checkout-*").scanSync({ cwd: gitDirectory, onlyFiles: false })];
    expect(staging()).toEqual([]);
    expect(existsSync(path.join(gadget, ".git"))).toBe(false);
    expect(existsSync(installed)).toBe(false);
    const retry = organizationFixture(input);
    succeeded(await retry.run());
    expect(staging()).toEqual([]);
    expect(retry.authorized.sort()).toEqual(["gadget:studio", "widget:studio"]);
    expect(readFileSync(sshLog, "utf8")).toContain("git@github.com git-upload-pack 'acme/gadget.git'");
    expect(sh(["git", "rev-parse", "HEAD"], gadget)).toBe(target);
    expect(readFileSync(path.join(gadget, "gadget.txt"), "utf8")).toBe("gadget\n");
    expect(gitConfigIn(gadget, "user.signingKey")).toBe(organizationFile("studio"));
    expect(existsSync(installed)).toBe(true);
  }, 30_000);

  test("adoption includes local nested checkouts and missing links in one prompt and installs only after binding them", async () => {
    const directory = monorepo({ name: "adopt-batch", submodules: [] });
    const checkout = path.join(directory, "packages", "@acme", "widget");
    sh(["git", "clone", "-q", acme("widget"), checkout], directory);
    const local = path.join(checkout, "vendor", "inner");
    sh(["git", "clone", "-q", acme("inner"), local], checkout);
    setWorkspaceIdentity(checkout);
    succeeded(await runJiveIn(checkout, ["init"]));
    expect(gitConfigIn(checkout, "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
    const hook = path.join(directory, ".git", "hooks", "post-index-change");
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\ntouch ran-early\n", { mode: 0o700 });
    const record = [
      "git config --local user.signingkey", "git config --local core.sshcommand", "git remote get-url --push origin",
      "git config --local user.name", "git config --local user.email",
      "git -C gadget config --local user.signingkey", "git -C vendor/inner config --local user.signingkey",
    ].map(command => command + " >> observed.txt").join(" && ");
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({
      name: "@acme/widget", version: "0.0.0", scripts: { postinstall: record },
    }));
    const memberships = ["dance", "studio"].map(name => ({ name, codeRepositories: ["widget", "gadget", "inner"].map(named) }));
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], memberships, answer: "2 1 1",
    });
    succeeded(await fixture.run());
    expect(fixture.asked).toHaveLength(1);
    for (const name of ["widget", "inner", "gadget"]) expect(fixture.asked[0]).toContain("acme/" + name);
    expect(existsSync(path.join(directory, "ran-early"))).toBe(false);
    const observed = readFileSync(path.join(checkout, "observed.txt"), "utf8").trim().split("\n");
    expect(observed).toEqual([
      organizationFile("studio"), expect.stringContaining(organizationFile("studio")),
      "git@github.com:acme/widget.git", author.name, author.email,
      organizationFile("dance"), organizationFile("dance"),
    ]);
    expect(sh(["git", "config", "--local", "--list"], checkout)).not.toContain("account.pub");
    expect(sh(["git", "diff", "--cached", "--name-only"], directory).split("\n")).toEqual([".gitmodules", "packages/@acme/widget"]);
  }, 30_000);

  test("adoption selects an ignored checkout in the same prompt and replaces its account keys before install", async () => {
    const directory = monorepo({ name: "adopt-ignored", submodules: [] });
    const checkout = path.join(directory, "packages", "@acme", "widget");
    const inner = path.join(checkout, "vendor", "inner");
    sh(["git", "clone", "-q", acme("widget"), checkout], directory);
    sh(["git", "clone", "-q", acme("inner"), inner], checkout);
    setWorkspaceIdentity(inner);
    succeeded(await runJiveIn(inner, ["init"]));
    expect(gitConfigIn(inner, "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
    writeFileSync(path.join(checkout, ".gitignore"), "/vendor/\n");
    expect(sh(["git", "check-ignore", "vendor/inner"], checkout)).toBe("vendor/inner");
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({
      name: "@acme/widget", version: "0.0.0", scripts: {
        postinstall: "git -C vendor/inner config --local user.signingkey > observed.txt && git -C vendor/inner config --local core.sshcommand >> observed.txt",
      },
    }));
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], answer: "2 1",
      memberships: [
        { name: "dance", codeRepositories: [named("widget"), named("inner")] },
        { name: "studio", codeRepositories: [named("widget"), named("inner"), named("gadget")] },
      ],
    });
    succeeded(await fixture.run());
    expect(fixture.asked).toHaveLength(1);
    expect(fixture.asked[0]).toContain("acme/widget");
    expect(fixture.asked[0]).toContain("acme/inner");
    expect(gitConfigIn(checkout, "user.signingKey")).toBe(organizationFile("studio"));
    expect(readFileSync(path.join(checkout, "observed.txt"), "utf8").trim().split("\n")).toEqual([
      organizationFile("dance"), expect.stringContaining(organizationFile("dance")),
    ]);
  }, 30_000);

  test("a local nested grant refusal stops adoption before changing any checkout or running install", async () => {
    const directory = monorepo({ name: "adopt-nested-refusal", submodules: [] });
    const checkout = path.join(directory, "packages", "@acme", "widget");
    sh(["git", "clone", "-q", acme("widget"), checkout], directory);
    sh(["git", "clone", "-q", acme("inner"), path.join(checkout, "vendor", "inner")], checkout);
    mkdirSync(path.join(checkout, ".git", "info"), { recursive: true });
    writeFileSync(path.join(checkout, ".git", "info", "exclude"), "/vendor/\n");
    expect(sh(["git", "check-ignore", "vendor/inner"], checkout)).toBe("vendor/inner");
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], refuse: "inner",
      memberships: [{ name: "studio", codeRepositories: ["widget", "gadget", "inner"].map(named) }],
    });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: "Git access refused" });
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(sh(["git", "diff", "--cached", "--name-only"], directory)).toBe("");
    expect(existsSync(path.join(checkout, "installed-here.txt"))).toBe(false);
    expect(gitConfigIn(checkout, "remote.origin.url")).toBe(acme("widget"));
    expectNoJiveSettings(checkout);
  }, 30_000);

  test("legacy load rechecks an existing organization checkout and never restores the account after membership removal", async () => {
    const directory = monorepo({ name: "legacy-organization", submodules: [] });
    const args = ["load", "acme", "widget"];
    const memberships = [{ name: "studio", codeRepositories: [named("widget"), named("gadget")] }];
    succeeded(await organizationFixture({ directory, args: ["pkg", ...args], memberships, dependencies: ["gadget"] }).run());
    const checkout = path.join(directory, "packages", "@acme", "widget");
    const marker = path.join(checkout, "installed-here.txt");
    const again = organizationFixture({ directory, args, memberships });
    succeeded(await again.run());
    expect(again.authorized.sort()).toEqual(["gadget:studio", "widget:studio"]);
    expect(gitConfigIn(checkout, "user.signingKey")).toBe(organizationFile("studio"));
    expect(gitConfigIn(path.join(checkout, "gadget"), "core.sshCommand")).toContain(organizationFile("studio"));
    writeFileSync(marker, "unchanged");
    const lost = organizationFixture({ directory, args, memberships: [] });
    succeeded(await lost.run());
    expect(lost.authorized).toEqual([]);
    expectNoJiveSettings(checkout);
    expectNoJiveSettings(path.join(checkout, "gadget"));
    expect(readFileSync(marker, "utf8")).toBe("unchanged");
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);

  test("init chooses two different authors within one organization in a single prompt and rechecks both on repeat", async () => {
    const globalBefore = readFileSync(organizationConfig);
    const directory = monorepo({ name: "connection-init", submodules: [{ path: "inner", url: acme("inner") }] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    const inner = path.join(directory, "inner");
    const input = {
      directory, args: ["init"], profileIdentity: persona,
      environment: { JIVE_SSH_ORG: "dance" },
      memberships: [{ name: "studio", codeRepositories: [named("site"), named("inner")] }],
      connections: [...studioConnections("site"), ...studioConnections("inner")],
    };
    for (const { answer, rootAuthor, innerAuthor } of [
      { answer: "1 2", rootAuthor: author, innerAuthor: otherAuthor },
      { answer: "2 1", rootAuthor: otherAuthor, innerAuthor: author },
    ]) {
      const init = organizationFixture({ ...input, answer });
      succeeded(await init.run());
      expect(init.asked).toHaveLength(1);
      expect(readFileSync(organizationConfig)).toEqual(globalBefore);
      for (const name of ["site", "inner"]) {
        const row = init.asked[0]!.split("\n").find(line => line.startsWith("  acme/" + name));
        expect(row).toContain("1. studio / github:author (Studio Author <author@studio.example>)");
        expect(row).toContain("2. studio / github:maintainer (Studio Maintainer <maintainer@studio.example>)");
      }
      for (const [index, { checkout, expected }] of [{ checkout: directory, expected: rootAuthor }, { checkout: inner, expected: innerAuthor }].entries()) {
        expect(gitConfigIn(checkout, "user.name")).toBe(expected.name);
        expect(gitConfigIn(checkout, "user.email")).toBe(expected.email);
        expect(gitConfigIn(checkout, "user.signingKey")).toBe(organizationFile("studio"));
        expect(gitConfigIn(checkout, "core.sshCommand")).toContain(organizationFile("studio"));
        expect(JSON.parse(gitConfigIn(checkout, "jive.gitbinding"))).toEqual({
          accountId: "person-27", organizationId: "org-17", organization: "studio",
          connectionId: expected === author ? "github:author" : "github:maintainer",
          immutableId: observation(index === 0 ? "site" : "inner").immutableId, ownerImmutableId: "51",
          url: index === 0 ? "git@github.com:acme/site.git" : "git@github.com:acme/inner.git",
        });
        expect(init.selections[index]?.connectionId).toBe(expected === author ? "github:author" : "github:maintainer");
      }
    }
    sh(["git", "config", "--local", "user.name", "Manual"], directory);
    succeeded(await organizationFixture({ directory, args: ["init"], memberships: [] }).run());
    expect(gitConfigIn(directory, "user.name")).toBe("Manual");
    expect(gitConfigIn(directory, "user.email")).toBe(persona.email);
    expect(sh(["git", "config", "--local", "--list"], inner)).not.toMatch(/^user\.(name|email)=/m);
    expectNoJiveSettings(inner);
  }, 30_000);

  test("pkg load selects a connection per repository without a root identity or a CI connection change", async () => {
    const directory = monorepo({ name: "connection-load", submodules: [], identity: "none" });
    const rootConfig = path.join(directory, ".git", "config");
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], answer: "2 1", dependencies: ["gadget"],
      memberships: [{ name: "studio", codeRepositories: [named("widget"), named("gadget")] }],
      connections: [...studioConnections("widget"), ...studioConnections("gadget")],
    });
    succeeded(await fixture.run());
    expect(fixture.asked).toHaveLength(1);
    expect(fixture.selections).toEqual([
      { repository: named("widget"), organization: "studio", ...observation("widget", "github:maintainer") },
      { repository: named("gadget"), organization: "studio", ...observation("gadget") },
    ]);
    const widget = path.join(directory, "packages", "@acme", "widget");
    for (const { checkout, expected } of [{ checkout: widget, expected: otherAuthor }, { checkout: path.join(widget, "gadget"), expected: author }]) {
      expect(gitConfigIn(checkout, "user.name")).toBe(expected.name);
      expect(gitConfigIn(checkout, "user.email")).toBe(expected.email);
      expect(gitConfigIn(checkout, "core.sshCommand")).toContain(organizationFile("studio"));
    }
    expect(readFileSync(rootConfig, "utf8")).not.toContain("@studio.example");
    expect(readFileSync(path.join(directory, ".gitmodules"), "utf8")).not.toContain("github:maintainer");
  }, 30_000);

  test("indeterminate reads preserve both Git configs byte for byte, then a confirmed revocation disables only its repository", async () => {
    const directory = monorepo({ name: "access-outage", submodules: [{ path: "inner", url: acme("inner") }] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    const inner = path.join(directory, "inner");
    const input = { directory, args: ["init"], memberships: [{ name: "studio", codeRepositories: [named("site"), named("inner")] }] };
    succeeded(await organizationFixture(input).run());
    for (const checkout of [directory, inner]) {
      expect(gitConfigIn(checkout, "user.email")).toBe(author.email);
      expect(gitConfigIn(checkout, "user.signingKey")).toBe(organizationFile("studio"));
      expect(gitConfigIn(checkout, "core.sshCommand")).toContain(organizationFile("studio"));
    }
    const configs = () => ({
      root: readFileSync(path.join(directory, ".git", "config")),
      inner: readFileSync(path.join(directory, ".git", "modules", "inner", "config")),
    });
    const before = configs();
    const candidate = studioConnections("inner")[0]!;
    for (const failure of [
      { unavailable: "directory", message: "organization memberships" },
      { unavailable: "dependencies", message: "Dependencies unavailable" },
      { unavailable: "inventory", message: "Inventory unavailable" },
      { unavailable: "authorization", message: "Authorization unavailable" },
      { unavailable: "authorization", connections: [candidate], message: "Authorization unavailable" },
      { wrongBinding: "immutableId", message: "do not match" },
      { refuse: "inner", connections: [studioConnections("site")[0]!, studioConnections("inner")[1]!], message: "Git access refused" },
      { refuse: "inner", revokedBinding: studioConnections("site")[0]!, message: "revocation does not match" },
      { refuse: "inner", revokedBinding: studioConnections("inner")[1]!, message: "revocation does not match" },
      { refuse: "inner", revokedBinding: { ...candidate, immutableId: "999" }, message: "revocation does not match" },
      // The first row has no options. The second cannot be trusted, so neither row may change.
      { connections: [candidate, { ...candidate, label: "contradiction" }], message: "do not match" },
      { connections: [candidate, { ...candidate, organization: "Other" }], message: "do not match" },
    ] as const) {
      const retry = organizationFixture({ ...input, ...failure });
      const result = await retry.run();
      expect(errorOf(result.exit)).toMatchObject({ cause: expect.stringContaining(failure.message) });
      expect(result.logs.join("\n")).not.toContain("Skipping Git");
      expect(JSON.stringify(result)).not.toContain("private diagnostics");
      expect(retry.asked).toEqual([]);
      expect(configs()).toEqual(before);
      expect(readFileSync(sshLog, "utf8")).toBe("");
    }
    const revoked = organizationFixture({ ...input, refuse: "inner" });
    expect(errorOf((await revoked.run()).exit)).toMatchObject({ cause: "Git access refused" });
    expect(revoked.authorized).toEqual(["site:studio", "inner:studio"]);
    expect(configs().root).toEqual(before.root);
    expectNoJiveSettings(inner);
    expect(gitConfigIn(inner, "remote.origin.url")).toBe(acme("inner"));
    expect(sh(["git", "config", "--local", "--list"], inner)).not.toMatch(/^user\.(name|email)=/m);
    expect(readFileSync(sshLog, "utf8")).toBe("");
  }, 30_000);

  test("init warns once for a registered gitlink with no eligible connection and checks out only its eligible sibling", async () => {
    const directory = monorepo({ name: "access-no-eligible", submodules: [
      { path: "demo", url: acme("jive") }, { path: "docs", url: acme("inner") },
    ] });
    const memberships = [{ name: "studio", codeRepositories: [named("jive"), named("inner")] }];
    succeeded(await organizationFixture({ directory, args: ["init"], memberships }).run());
    const config = path.join(directory, ".git", "modules", "demo", "config");
    expect(gitConfigIn(path.join(directory, "demo"), "user.email")).toBe(author.email);
    const before = readFileSync(config);
    sh(["git", "config", "-f", ".gitmodules", "submodule.demo.url", "git@github.com:acme/jive.git"], directory);
    const gitmodules = readFileSync(path.join(directory, ".gitmodules"));
    const installed = path.join(directory, "demo", "node_modules", "@acme", "inner");
    mkdirSync(installed, { recursive: true });
    writeFileSync(path.join(installed, "installed.txt"), "keep");
    writeFileSync(path.join(directory, "demo", "package.json"), JSON.stringify({
      name: "@jive-sh/jive", version: "0.0.0", dependencies: { "@acme/inner": "*" },
    }));
    writeFileSync(path.join(directory, "docs", "package.json"), JSON.stringify({ name: "@acme/inner", version: "0.0.0", main: "index.js" }));
    const skip = { directory, args: ["init"], memberships, connections: [studioConnections("inner")[0]!] };
    const existing = organizationFixture(skip);
    succeeded(await existing.run());
    expect(existing.authorized).toEqual(["inner:studio"]);
    expect(readFileSync(config)).toEqual(before);
    expect(readFileSync(path.join(directory, ".gitmodules"))).toEqual(gitmodules);
    expect(readFileSync(path.join(installed, "installed.txt"), "utf8")).toBe("keep");
    sh(["git", "submodule", "deinit", "-f", "--all"], directory);
    const retained = readFileSync(config);
    const fixture = organizationFixture(skip);
    const result = succeeded(await fixture.run());
    expect(result.logs.filter(line => line.includes("Skipping Git setup and fetch for acme/jive"))).toHaveLength(1);
    expect(result.logs.join("\n")).not.toContain("owns acme/jive");
    expect(fixture.asked).toEqual([]);
    expect(fixture.authorized).toEqual(["inner:studio"]);
    expect(existsSync(path.join(directory, "demo", ".git"))).toBe(false);
    expect(readFileSync(config)).toEqual(retained);
    expect(readFileSync(path.join(directory, ".gitmodules"))).toEqual(gitmodules);
    expect(readFileSync(sshLog, "utf8")).not.toContain("acme/jive.git");
    expect(gitConfigIn(path.join(directory, "docs"), "user.email")).toBe(author.email);
  }, 30_000);

  test("an ineligible pkg load never prompts for dependencies, authorizes, fetches, stages or installs", async () => {
    const directory = monorepo({ name: "skip-ineligible-load", submodules: [] });
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], dependencies: ["gadget"],
      memberships: [{ name: "studio", codeRepositories: [named("widget"), named("gadget")] }],
      connections: studioConnections("gadget"),
    });
    const outcome = succeeded(await fixture.run());
    expect(outcome.logs.filter(line => line.includes("Skipping Git setup and fetch for acme/widget"))).toHaveLength(1);
    expect(outcome.stderr).not.toContain("bun install");
    expect(fixture.asked).toEqual([]);
    expect(fixture.authorized).toEqual([]);
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(status(directory)).toBe("");
    expect(existsSync(path.join(directory, "packages"))).toBe(false);
  }, 30_000);

  test("init selects the root automatically, warns for an unowned repository and asks once for both ambiguous repositories", async () => {
    const root = monorepo({ name: "mixed-organizations", submodules: [
      { path: "api", url: acme("inner") }, { path: "demo", url: acme("jive") }, { path: "docs", url: acme("server-repo") },
    ] });
    sh(["git", "remote", "add", "origin", "ssh://git@github.com/acme/site.git"], root);
    const fixture = organizationFixture({
      directory: root, args: ["init"], answer: "2 1",
      memberships: [
        { name: "studio", codeRepositories: [named("server-repo"), named("inner")] },
        { name: "dance", codeRepositories: [named("inner"), named("server-repo"), named("site"), { owner: "ACME", name: "SITE" }] },
        { name: "dance", codeRepositories: [named("site")] },
      ],
    });
    const result = succeeded(await fixture.run());
    expect(fixture.asked).toHaveLength(1);
    expect(fixture.asked[0]).toContain("acme/inner    1. dance / github:author");
    expect(fixture.asked[0]).toContain("acme/server-repo    1. dance / github:author");
    expect(fixture.asked[0]).toContain("2. studio / github:author");
    expect(fixture.asked[0]).not.toContain("acme/site");
    expect(fixture.asked[0]).not.toContain("acme/jive");
    expect(result.logs.filter((line) => line.includes("Skipping Git setup and fetch for acme/jive"))).toHaveLength(1);
    expect(fixture.authorized.sort()).toEqual(["inner:studio", "server-repo:dance", "site:dance"]);
    for (const { directory, name, organization } of [
      { directory: root, name: "site", organization: "dance" },
      { directory: path.join(root, "api"), name: "inner", organization: "studio" },
      { directory: path.join(root, "docs"), name: "server-repo", organization: "dance" },
    ]) {
      expect(gitConfigIn(directory, "user.signingKey")).toBe(organizationFile(organization));
      expect(gitConfigIn(directory, "core.sshCommand")).toContain(organizationFile(organization));
      expect(gitConfigIn(directory, "remote.origin.url")).toBe(`git@github.com:acme/${name}.git`);
    }
    const demo = path.join(root, "demo");
    expect(gitConfigIn(demo, "remote.origin.url")).toBe(acme("jive"));
    expect(sh(["git", "config", "--local", "--list"], demo)).not.toMatch(/signingkey|sshcommand/i);
  }, 30_000);

  test("init skips a missing unowned gitlink without preventing another checkout or borrowing the root's key", async () => {
    const directory = monorepo({ name: "unowned-gitlink", submodules: [
      { path: "demo", url: acme("jive") }, { path: "docs", url: acme("inner") },
    ] });
    sh(["git", "remote", "add", "origin", acme("site")], directory);
    sh(["git", "submodule", "deinit", "-f", "--all"], directory);
    const fixture = organizationFixture({
      directory, args: ["init"], memberships: [
        { name: "dance", codeRepositories: [named("site")] },
        { name: "studio", codeRepositories: [named("inner")] },
      ],
    });
    const outcome = succeeded(await fixture.run());
    expect(fixture.asked).toEqual([]);
    expect(outcome.logs.filter((line) => line.includes("Skipping Git setup and fetch for acme/jive"))).toHaveLength(1);
    expect(existsSync(path.join(directory, "demo", ".git"))).toBe(false);
    expect(gitConfigIn(path.join(directory, "docs"), "user.signingKey")).toBe(organizationFile("studio"));
  }, 30_000);

  test("pkg load authorizes only the new repository and its nested dependency, without prompting for one match", async () => {
    const root = monorepo({ name: "organization-load", submodules: [] });
    sh(["git", "remote", "add", "origin", acme("site")], root);
    const fixture = organizationFixture({
      directory: root, args: ["pkg", "load", "acme", "widget"], dependencies: ["gadget"],
      memberships: [
        { name: "studio", codeRepositories: [named("widget"), named("widget")] },
        { name: "dance", codeRepositories: [named("gadget"), named("site")] },
      ],
    });
    succeeded(await fixture.run());
    expect(fixture.asked).toEqual([]);
    expect(fixture.authorized).toEqual(["widget:studio", "gadget:dance"]);
    const added = path.join(root, "packages", "@acme", "widget");
    expect(gitConfigIn(added, "user.signingKey")).toBe(organizationFile("studio"));
    expect(gitConfigIn(path.join(added, "gadget"), "user.signingKey")).toBe(organizationFile("dance"));
    expect(gitConfigIn(root, "remote.origin.url")).toBe(acme("site"));
    const calls = readFileSync(sshLog, "utf8").trim().split("\n");
    for (const { name, organization } of [{ name: "widget", organization: "studio" }, { name: "gadget", organization: "dance" }]) {
      const requests = calls.filter(line => line.endsWith(`git@github.com git-upload-pack 'acme/${name}.git'`));
      expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) expect(request).toStartWith(`-i ${organizationFile(organization)} -o IdentitiesOnly=yes `);
    }
  }, 30_000);

  test("pkg load never stages or fetches with a personal key when no organization owns the requested repository", async () => {
    const root = monorepo({ name: "unowned-load", submodules: [] });
    const fixture = organizationFixture({
      directory: root, args: ["pkg", "load", "acme", "widget"], memberships: [{ name: "acme", codeRepositories: [named("another")] }],
    });
    const outcome = succeeded(await fixture.run());
    expect(outcome.logs.join("\n")).toContain("Skipping Git setup and fetch for acme/widget");
    expect(fixture.asked).toEqual([]);
    expect(fixture.authorized).toEqual([]);
    expect(status(root)).toBe("");
    expect(existsSync(path.join(root, "packages"))).toBe(false);
  });

  test("pkg load asks once for new and nested repositories and applies each selected binding separately", async () => {
    const directory = monorepo({ name: "ambiguous-load", submodules: [] });
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], dependencies: ["gadget", "widget"], answer: "2 1",
      memberships: ["dance", "studio"].map((name) => ({ name, codeRepositories: [named("widget"), named("gadget")] })),
    });
    const result = succeeded(await fixture.run());
    expect(fixture.asked).toHaveLength(1);
    expect(fixture.asked[0]).toContain("acme/widget");
    expect(fixture.asked[0]).toContain("acme/gadget");
    expect(fixture.authorized).toEqual(["widget:studio", "gadget:dance"]);
    expect(result.stderr).toContain(organizationFile("studio"));
    expect(result.stderr).toContain(organizationFile("dance"));
    expect(result.stderr).not.toContain("account.pub");
  }, 30_000);

  test.each((["organization", "url", "repository", "connection", "identity", "email", "immutableId", "ownerImmutableId"] as const).map(wrongBinding =>
    ({ wrongBinding })))("rejects a mismatched $wrongBinding before staging or fetching", async ({ wrongBinding }) => {
    const directory = monorepo({ name: `wrong-binding-${wrongBinding}`, submodules: [] });
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "widget"], wrongBinding,
      memberships: [{ name: "studio", codeRepositories: [named("widget")] }],
    });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: expect.stringContaining("do not match") });
    expect(readFileSync(sshLog, "utf8")).toBe("");
    expect(status(directory)).toBe("");
    expect(existsSync(path.join(directory, "packages"))).toBe(false);
  });

  test("pkg load refuses to adopt an unrelated origin even when another remote names the requested repository", async () => {
    const directory = monorepo({ name: "other-origin", submodules: [] });
    const checkout = path.join(directory, "packages", "decomp-project-image");
    sh(["git", "clone", "-q", acme("decomp-project-image"), checkout], directory);
    sh(["git", "remote", "rename", "origin", "upstream"], checkout);
    sh(["git", "remote", "add", "origin", acme("inner")], checkout);
    const fixture = organizationFixture({
      directory, args: ["pkg", "load", "acme", "decomp-project-image"],
      memberships: [{ name: "studio", codeRepositories: [named("decomp-project-image")] }],
    });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: expect.stringContaining("different origin") });
    expect(gitConfigIn(checkout, "remote.origin.url")).toBe(acme("inner"));
    expect(sh(["git", "diff", "--cached", "--name-only"], directory)).toBe("");
  });

  test("a denied organization grant stops pkg load before staging or fetching", async () => {
    const root = monorepo({ name: "denied-load", submodules: [] });
    const fixture = organizationFixture({
      directory: root, args: ["pkg", "load", "acme", "widget"], dependencies: ["gadget"], refuse: "gadget",
      memberships: [{ name: "studio", codeRepositories: [named("widget"), named("gadget")] }],
    });
    expect(errorOf((await fixture.run()).exit)).toMatchObject({ cause: "Git access refused" });
    expect(status(root)).toBe("");
    expect(existsSync(path.join(root, "packages"))).toBe(false);
  });

  test("load from inside a submodule lands in that submodule's packages/, and from the outer repository in the outer one's, naming the folder and the workspace", async () => {
    const outer = monorepo({ name: "nested", submodules: [{ url: acme("inner"), path: "packages/@acme/inner" }] });
    const inner = path.join(outer, "packages", "@acme", "inner");
    setWorkspaceIdentity(inner);
    const below = path.join(outer, "docs");
    mkdirSync(below);

    const fromInner = await loaded(inner, "decomp-project-image");
    expect(fromInner.logs).toContain(`Loading acme/decomp-project-image into ${inner}/packages/decomp-project-image, in the workspace at ${inner}`);
    expect(JSON.parse(readFileSync(path.join(inner, "packages", "decomp-project-image", "package.json"), "utf8")).name).toBe("decomp-project-image");
    expect(sh(["git", "ls-files", "--stage", "--", "packages/decomp-project-image"], inner)).toStartWith("160000 ");
    expect(sh(["git", "config", "-f", ".gitmodules", "submodule.packages/decomp-project-image.url"], inner)).toBe(acme("decomp-project-image"));
    // The outer repository gains nothing of it: its .gitmodules and index are as committed, apart from the submodule's new commit state.
    expect(readFileSync(path.join(outer, ".gitmodules"), "utf8")).not.toContain("decomp-project-image");
    expect(existsSync(path.join(outer, "packages", "decomp-project-image"))).toBe(false);

    const fromOuter = await loaded(below, "jive-abstract-library");
    expect(fromOuter.logs).toContain(`Loading acme/jive-abstract-library into ${outer}/packages/jive-abstract-library, in the workspace at ${outer}`);
    expect(sh(["git", "ls-files", "--stage", "--", "packages/jive-abstract-library"], outer)).toStartWith("160000 ");
    expect(existsSync(path.join(inner, "packages", "jive-abstract-library"))).toBe(false);
    // Both loaded repos were set up by jive init, run in them as the load's last step.
    for (const repository of [path.join(inner, "packages", "decomp-project-image"), path.join(outer, "packages", "jive-abstract-library")]) {
      expect(gitConfigIn(repository, "gpg.format")).toBe("ssh");
      expect(gitConfigIn(repository, "core.sshCommand")).toEndWith("/jive-ssh");
      expect(gitConfigIn(repository, "user.email")).toBe(persona.email);
    }
    expect(fromInner.logs).toContain(`Setting up the workspace at ${inner}/packages/decomp-project-image`);
    expect(fromOuter.logs).toContain(`Setting up the workspace at ${outer}/packages/jive-abstract-library`);

    // Tab answers from the same repository: the inner one lists its own loaded org.
    expect((await runJiveIn(inner, ["--compgen", "on", ""])).stdout).toBe("acme\n");
    expect((await runJiveIn(inner, ["--compgen", "on", "acme", ""])).stdout).toBe("decomp-project-image\n");
    expect((await runJiveIn(below, ["--compgen", "on", "acme", ""])).stdout).toBe("inner\njive-abstract-library\n");
    // `on` and `unload` find the repo in the nearest repository too.
    expect((await runJiveIn(inner, ["on", "acme", "decomp-project-image", "--", "sh", "-c", "pwd > ran-here.txt"])).exit).toEqual(e.Exit.void);
    expect(readFileSync(path.join(inner, "packages", "decomp-project-image", "ran-here.txt"), "utf8").trim()).toBe(path.join(inner, "packages", "decomp-project-image"));
    expect((await unload({ root: inner, prefix: [], repo: "decomp-project-image" })).exit).toEqual(e.Exit.void);
    expect(existsSync(path.join(inner, "packages", "decomp-project-image"))).toBe(false);
    expect(existsSync(path.join(outer, "packages", "jive-abstract-library"))).toBe(true);
  }, 60_000);

  test("load in no repository clones into ./<repo>, its echoed git clone showing where, and runs jive init there", async () => {
    const folder = path.join(scratch, "no-repository");
    mkdirSync(folder);
    const { asked, prompt } = prompting({ terminal: true });
    const { logs, stderr } = await loaded(folder, "decomp-project-image", prompt);
    const clone = path.join(folder, "decomp-project-image");
    // The first thing jive prints is the clone itself, as the shell command that does it from this folder.
    expect(stderr).toStartWith(`${formatShellCommand({
      program: "git",
      optionLines: [["-c", `core.sshCommand=${gitConfigIn(clone, "core.sshCommand")}`], ["-c", "ssh.variant=ssh"], ["-c", "url.git@github.com:.insteadOf=https://github.com/"]],
      arguments: ["clone", acme("decomp-project-image"), clone],
    })}\n`);
    expect(logs.join("\n")).not.toContain("Not in a workspace");
    expect(logs.join("\n") + stderr).not.toContain("Running");
    expect(sh(["git", "rev-parse", "--show-toplevel"], clone)).toBe(clone);
    expect(gitConfigIn(clone, "remote.origin.url")).toBe(acme("decomp-project-image"));
    expect(existsSync(path.join(folder, ".git"))).toBe(false);
    // jive init in the clone: it has no git identity of its own yet, so init asks for one as it does in any such repository.
    expect(asked).toEqual(["Name:", "Email:"]);
    expect(logs).toContain(`Setting up the workspace at ${clone}`);
    expect(gitConfigIn(clone, "user.name")).toBe("Łukasz O'Brien-Müller");
    expect(gitConfigIn(clone, "gpg.format")).toBe("ssh");
    expect(gitConfigIn(clone, "core.sshCommand")).toEndWith("/jive-ssh");
    expect(gitConfigIn(clone, "url.git@github.com:.insteadOf")).toBe("https://github.com/");
    expect(status(clone)).toBe("");
  }, 30_000);

  test("init in an existing repository with no package.json moves its .gitmodules to https, changes no other file, and sets the git config it sets", async () => {
    // A submodule .gitmodules names over SSH, as a repository cloned with `gh` has it: init fetches it as it is.
    const root = monorepo({ name: "untouched", submodules: [] });
    sh(["git", "-c", "protocol.file.allow=always", "submodule", "add", "-q", "git@github.com:acme/aoe2-in-browser", "packages/aoe2-in-browser"], root);
    sh(["git", "commit", "-qm", "submodule"], root);
    sh(["git", "submodule", "deinit", "-q", "--all"], root);
    const gitmodules = readFileSync(path.join(root, ".gitmodules"), "utf8");
    const { asked, prompt } = prompting({ terminal: false });

    expect(gitmodules).toContain("url = git@github.com:acme/aoe2-in-browser\n");
    const { logs } = succeeded(await runJiveIn(root, ["init"], prompt));
    expect(asked).toEqual([]);
    expect(logs).toContain(`Setting up the workspace at ${root}`);
    expect(logs).toContain(`1 submodule URL moved to https; 1 submodule checked out; 2 repositories commit as ${persona.name} <${persona.email}>, sign with your Jive account key and fetch and push over SSH through jive's agent`);
    // .gitmodules is the one file that changes, in the working tree only: its URL now https.
    expect(status(root)).toBe("M .gitmodules");
    expect(readFileSync(path.join(root, ".gitmodules"), "utf8")).toBe(gitmodules.replace("git@github.com:acme/aoe2-in-browser", "https://github.com/acme/aoe2-in-browser"));
    expect(sh(["git", "show", ":.gitmodules"], root)).toBe(gitmodules.trim());
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
    expect(readFileSync(path.join(root, "packages", "aoe2-in-browser", "package.json"), "utf8")).toContain("@acme/aoe2-in-browser");
    for (const repository of [root, path.join(root, "packages", "aoe2-in-browser")]) {
      expect(gitConfigIn(repository, "user.name")).toBe(persona.name);
      expect(gitConfigIn(repository, "user.email")).toBe(persona.email);
      expect(gitConfigIn(repository, "gpg.format")).toBe("ssh");
      expect(gitConfigIn(repository, "user.signingKey")).toBe(jiveHomePaths(home).accountPublicKeyFile);
      expect(gitConfigIn(repository, "commit.gpgSign")).toBe("true");
      expect(gitConfigIn(repository, "gpg.ssh.program")).toEndWith("/jive-ssh-sign");
      expect(gitConfigIn(repository, "core.sshCommand")).toEndWith("/jive-ssh");
      expect(gitConfigIn(repository, "ssh.variant")).toBe("ssh");
      expect(gitConfigIn(repository, "url.git@github.com:.insteadOf")).toBe("https://github.com/");
    }
  }, 30_000);

  test("init in a repository with no .gitmodules makes none, changing no file", async () => {
    const root = monorepo({ name: "no-gitmodules", submodules: [] });
    const { logs } = succeeded(await runJiveIn(root, ["init"]));
    expect(logs).toContain(`0 submodule URLs moved to https; 0 submodules checked out; 1 repository commits as ${persona.name} <${persona.email}>, signs with your Jive account key and fetch and push over SSH through jive's agent`);
    expect(existsSync(path.join(root, ".gitmodules"))).toBe(false);
    expect(status(root)).toBe("");
  }, 30_000);

  test("load moves the workspace's other .gitmodules URLs and the loaded repo's own to https, staging neither", async () => {
    // A repo on "GitHub" whose own .gitmodules names its submodule over SSH.
    const source = path.join(scratch, "sources", "ssh-submodules");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "package.json"), JSON.stringify({ name: "@acme/ssh-submodules", version: "0.0.0" }));
    sh(["git", "init", "-q"], source);
    sh(["git", "submodule", "add", "-q", "git@github.com:acme/aoe2-in-browser", "vendor/aoe2"], source);
    sh(["git", "add", "."], source);
    sh(["git", "commit", "-qm", "ssh-submodules"], source);
    sh(["git", "clone", "-q", "--bare", source, path.join(remotes, "acme", "ssh-submodules.git")], scratch);

    const root = monorepo({ name: "load-to-https", submodules: [{ url: "git@github.com:acme/open-empires-web", path: "packages/open-empires-web" }] });
    const { logs } = await loaded(root, "ssh-submodules");
    expect(logs).toContain(`Moved 1 other submodule URL in ${root}/.gitmodules to https`);
    const workingTree = readFileSync(path.join(root, ".gitmodules"), "utf8");
    expect(workingTree).toContain("url = https://github.com/acme/open-empires-web\n");
    expect(workingTree).not.toContain("git@");
    // The index has the old URL as committed, plus only the new entry.
    expect(sh(["git", "show", ":.gitmodules"], root)).toContain("url = git@github.com:acme/open-empires-web");
    expect(sh(["git", "diff", "--cached", "--name-only"], root).split("\n")).toEqual([".gitmodules", "packages/@acme/ssh-submodules"]);
    // jive init, run in the loaded repo, moved its own .gitmodules to https and checked out its submodule.
    const loadedRepo = path.join(root, "packages", "@acme", "ssh-submodules");
    expect(readFileSync(path.join(loadedRepo, ".gitmodules"), "utf8")).toContain("url = https://github.com/acme/aoe2-in-browser\n");
    expect(readFileSync(path.join(loadedRepo, "vendor", "aoe2", "package.json"), "utf8")).toContain("@acme/aoe2-in-browser");
  }, 30_000);

  test("init below a repository's root, or inside one of its submodules, sets up that nearest repository and asks nothing, with or without a terminal", async () => {
    for (const terminal of [true, false]) {
      const outer = monorepo({ name: `below-${terminal}`, submodules: [{ url: acme("inner"), path: "packages/@acme/inner" }] });
      const inner = path.join(outer, "packages", "@acme", "inner");
      setWorkspaceIdentity(inner);
      const below = path.join(outer, "docs");
      mkdirSync(below);
      const { asked, prompt } = prompting({ terminal });
      expect(succeeded(await runJiveIn(below, ["init"], prompt)).logs).toContain(`Setting up the workspace at ${outer}`);
      expect(existsSync(path.join(below, ".git"))).toBe(false);
      expect(gitConfigIn(outer, "gpg.format")).toBe("ssh");
      const insideInner = path.join(inner, "notes");
      mkdirSync(insideInner);
      expect(succeeded(await runJiveIn(insideInner, ["init"], prompt)).logs).toContain(`Setting up the workspace at ${inner}`);
      expect(existsSync(path.join(insideInner, ".git"))).toBe(false);
      expect(asked).toEqual([]);
      expect(status(outer)).toBe("");
    }
  }, 60_000);

  test("load in a repository asks nothing, with or without a terminal", async () => {
    for (const terminal of [true, false]) {
      const root = monorepo({ name: `load-asks-nothing-${terminal}`, submodules: [] });
      const { asked, prompt } = prompting({ terminal });
      await loaded(root, "server-repo", prompt);
      expect(asked).toEqual([]);
      expect(gitConfigIn(path.join(root, "packages", "@jive-sh", "server"), "commit.gpgSign")).toBe("true");
    }
  }, 60_000);

  test("load with words other than an org and one repo is refused with load's help, saying when GitHub has no such org", async () => {
    const root = monorepo({ name: "wrong-words", submodules: [] });
    const refusal = async (args: ReadonlyArray<string>) => errorOf((await runJiveIn(root, args)).exit);
    expect(await refusal(["load", "ozyman42/workspace"])).toEqual(new UsageError({ command: ["load"], problems: ["No access to an org named ozyman42/workspace"] }));
    expect(await refusal(["load", "no-such-org"])).toEqual(new UsageError({ command: ["load"], problems: ["No access to an org named no-such-org"] }));
    expect(await refusal(["load", "acme"])).toEqual(new UsageError({ command: ["load"], problems: [] }));
    expect(await refusal(["load", "acme", "decomp-project-image", "extra"])).toEqual(new UsageError({ command: ["load"], problems: [] }));
    // GitHub not answering is no proof the org is out of reach, so only the help is shown.
    expect(await refusal(["load", "unanswered"])).toEqual(new UsageError({ command: ["load"], problems: [] }));
    expect(existsSync(path.join(root, "packages"))).toBe(false);
  }, 30_000);

  test("in a monorepo shaped like open-empires, load puts the repo at packages/<package name>", async () => {
    const root = monorepo({ name: "open-empires", submodules: [
      { url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" },
      { url: acme("open-empires-web"), path: "packages/open-empires-web" },
    ] });
    await loaded(root, "decomp-project-image");
    expect(existsSync(path.join(root, "packages", "decomp-project-image", "package.json"))).toBe(true);
    expect(sh(["git", "config", "-f", ".gitmodules", "submodule.packages/decomp-project-image.url"], root)).toBe(acme("decomp-project-image"));
    expect(sh(["git", "ls-files", "--stage", "--", "packages/decomp-project-image"], root)).toStartWith("160000 ");
    expect(gitConfigIn(path.join(root, "packages", "decomp-project-image"), "gpg.format")).toBe("ssh");
    expect(gitConfigIn(path.join(root, "packages", "decomp-project-image"), "core.sshCommand")).toEndWith("/jive-ssh");
  }, 30_000);

  test("in a monorepo shaped like chaine, load puts a scoped package at packages/@scope/name, by its package name", async () => {
    const root = monorepo({ name: "chaine", submodules: [
      { url: acme("jive"), path: "packages/@jive-sh/jive" },
      { url: acme("jive-abstract-library"), path: "packages/jive-abstract-library" },
    ] });
    await loaded(root, "server-repo");
    expect(JSON.parse(readFileSync(path.join(root, "packages", "@jive-sh", "server", "package.json"), "utf8")).name).toBe("@jive-sh/server");
    expect(sh(["git", "config", "-f", ".gitmodules", "submodule.packages/@jive-sh/server.url"], root)).toBe(acme("server-repo"));
    // The clone that told jive the package name is gone from the git directory.
    expect(existsSync(path.join(root, ".git", "jive-load"))).toBe(false);
    // Running it again changes nothing and says it is loaded.
    const again = await loaded(root, "server-repo");
    expect(again.logs).toContain("acme/server-repo is already the submodule there");
    expect(sh(["git", "config", "-f", ".gitmodules", "--get-all", "submodule.packages/@jive-sh/server.path"], root)).toBe("packages/@jive-sh/server");
  }, 30_000);

  test("load stages only its own .gitmodules entry and gitlink, leaving others' uncommitted .gitmodules edits unstaged", async () => {
    const root = monorepo({ name: "busy", submodules: [{ url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" }] });
    // Another agent's edit, not staged: a URL rewritten in the working tree's .gitmodules.
    sh(["git", "config", "-f", ".gitmodules", "submodule.packages/aoe2-in-browser.url", "https://github.com/acme/edited-by-someone-else"], root);
    await loaded(root, "decomp-project-image");

    // The other agent's edit is still only in the working tree.
    expect(sh(["git", "show", ":.gitmodules"], root)).not.toContain("edited-by-someone-else");
    expect(sh(["git", "diff", "--", ".gitmodules"], root)).toContain("+\turl = https://github.com/acme/edited-by-someone-else");
    // The index gained exactly the new entry and its gitlink.
    expect(sh(["git", "diff", "--cached", "--name-only"], root).split("\n")).toEqual([".gitmodules", "packages/decomp-project-image"]);
    expect(sh(["git", "diff", "--cached", "--", ".gitmodules"], root).split("\n").filter(line => /^[+-][^+-]/.test(line))).toEqual([
      `+[submodule "packages/decomp-project-image"]`,
      "+\tpath = packages/decomp-project-image",
      "+\turl = https://github.com/acme/decomp-project-image",
    ]);
  }, 30_000);

  test("load adopts a checkout already at packages/<package name>, keeping its uncommitted work", async () => {
    const root = monorepo({ name: "adopting", submodules: [{ url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" }] });
    const checkout = path.join(root, "packages", "decomp-project-image");
    sh(["git", "clone", "-q", acme("decomp-project-image"), checkout], root);
    // Its remote as `gh repo clone` leaves it, over SSH; jive recognises the repo either way.
    sh(["git", "remote", "set-url", "origin", "git@github.com:acme/decomp-project-image"], checkout);
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "decomp-project-image", version: "0.0.1" }));
    writeFileSync(path.join(checkout, "work-in-progress.txt"), "not committed\n");
    const head = sh(["git", "rev-parse", "HEAD"], checkout);

    await loaded(root, "decomp-project-image");

    expect(readFileSync(path.join(checkout, "work-in-progress.txt"), "utf8")).toBe("not committed\n");
    expect(JSON.parse(readFileSync(path.join(checkout, "package.json"), "utf8")).version).toBe("0.0.1");
    expect(sh(["git", "ls-files", "--stage", "--", "packages/decomp-project-image"], root)).toStartWith(`160000 ${head} `);
    // Its git directory moved under the monorepo's, as for every submodule `git submodule add` clones.
    expect(readFileSync(path.join(checkout, ".git"), "utf8").trim()).toBe("gitdir: ../../.git/modules/packages/decomp-project-image");
    expect(gitConfigIn(checkout, "remote.origin.url")).toBe("git@github.com:acme/decomp-project-image");
    expect(gitConfigIn(checkout, "commit.gpgSign")).toBe("true");
  }, 30_000);

  test("init applies the account Git identity on first use and refreshes it without changing other repositories or history", async () => {
    const root = monorepo({ name: "profile-identity", submodules: [{ url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" }] });
    const submodule = path.join(root, "packages", "aoe2-in-browser");
    const unrelated = path.join(root, "unrelated");
    mkdirSync(unrelated);
    sh(["git", "init", "-q"], unrelated);
    sh(["git", "config", "--local", "user.name", "Independent Author"], unrelated);
    const managed = path.join(root, "previously-configured");
    mkdirSync(managed);
    sh(["git", "init", "-q"], managed);
    sh(["git", "config", "--local", "gpg.ssh.program", "/older/jive/bin/jive-ssh-sign"], managed);
    sh(["git", "config", "--local", "--add", "user.name", "A second old name"], root);
    const unrelatedConfig = readFileSync(path.join(unrelated, ".git", "config"), "utf8");
    const globalConfigPath = process.env["GIT_CONFIG_GLOBAL"]!;
    const globalConfig = readFileSync(globalConfigPath, "utf8");
    const head = sh(["git", "rev-parse", "HEAD"], root);
    const submoduleHead = sh(["git", "rev-parse", "HEAD"], submodule);
    const { asked, prompt } = prompting({ terminal: false });

    for (const identity of [
      { name: "Zoë Profile", email: "zoe+first@example.com" },
      { name: "-Updated Profile", email: "zoe+updated@example.com" },
    ]) {
      const { logs } = succeeded(await runJiveIn(root, ["init"], prompt, identity));
      expect(logs.filter(line => line.includes("the Git identity from your Jive Account Profile"))).toHaveLength(1);
      for (const repository of [root, submodule, managed]) {
        expect(gitConfigIn(repository, "user.name")).toBe(identity.name);
        expect(gitConfigIn(repository, "user.email")).toBe(identity.email);
      }
    }

    expect(asked).toEqual([]);
    expect(sh(["git", "config", "--local", "--get-all", "user.name"], root)).toBe("-Updated Profile");
    expect(sh(["git", "rev-parse", "HEAD"], root)).toBe(head);
    expect(sh(["git", "rev-parse", "HEAD"], submodule)).toBe(submoduleHead);
    expect(readFileSync(path.join(unrelated, ".git", "config"), "utf8")).toBe(unrelatedConfig);
    expect(readFileSync(globalConfigPath, "utf8")).toBe(globalConfig);
  }, 30_000);

  test("init with the account Git identity creates a workspace without a terminal or local identity", async () => {
    const root = path.join(scratch, "monorepos", "profile-new");
    mkdirSync(root, { recursive: true });
    const identity = { name: "Git Profile", email: "profile@example.com" };
    const { asked, prompt } = prompting({ terminal: false });
    succeeded(await runJiveIn(root, ["init"], prompt, identity));
    expect(asked).toEqual([]);
    expect(gitConfigIn(root, "user.name")).toBe(identity.name);
    expect(gitConfigIn(root, "user.email")).toBe(identity.email);
  }, 30_000);

  test("init in a folder in no repository makes it a repository on main, asks for its git identity and configures it, writing no file", async () => {
    const folder = path.join(scratch, "monorepos", "fresh");
    mkdirSync(folder, { recursive: true });
    const { asked, prompt } = prompting({ terminal: true });
    succeeded(await runJiveIn(folder, ["init"], prompt));
    expect(asked).toEqual(["Name:", "Email:"]);
    expect(gitConfigIn(folder, "user.name")).toBe("Łukasz O'Brien-Müller");
    expect(gitConfigIn(folder, "user.email")).toBe("lukasz@example.com");
    expect(sh(["git", "rev-parse", "--show-toplevel"], folder)).toBe(folder);
    expect(sh(["git", "symbolic-ref", "HEAD"], folder)).toBe("refs/heads/main");
    expect(status(folder)).toBe("");
    expect(gitConfigIn(folder, "gpg.format")).toBe("ssh");
    expect(gitConfigIn(folder, "core.sshCommand")).toEndWith("/jive-ssh");
  }, 30_000);

  test("init in a repository with no git identity asks for one and writes it into the root and every submodule", async () => {
    const root = monorepo({ name: "no-identity", submodules: [{ url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" }], identity: "none" });
    const { asked, prompt } = prompting({ terminal: true });
    succeeded(await runJiveIn(root, ["init"], prompt));
    expect(asked).toEqual(["Name:", "Email:"]);
    for (const repository of [root, path.join(root, "packages", "aoe2-in-browser")]) {
      expect(gitConfigIn(repository, "user.name")).toBe("Łukasz O'Brien-Müller");
      expect(gitConfigIn(repository, "user.email")).toBe("lukasz@example.com");
      expect(gitConfigIn(repository, "gpg.format")).toBe("ssh");
    }
  }, 30_000);

  test("init with no git identity and no terminal to ask fails before changing anything, saying to run jive init in a terminal", async () => {
    const root = monorepo({ name: "no-identity-no-terminal", submodules: [], identity: "none" });
    const { exit } = await runJiveIn(root, ["init"], prompting({ terminal: false }).prompt);
    expect(errorOf(exit)).toEqual(new BadPreconditionsError({
      cause: `${root} has no git identity: its own git config sets no user.name and user.email, and there is no terminal to ask for one`,
      fix: `Run \`jive init\` in ${root} in a terminal: it asks for the name and email this workspace's commits carry`,
    }));
    expect(Bun.spawnSync(["git", "config", "--local", "--get", "gpg.format"], { cwd: root, env: process.env }).exitCode).toBe(1);
  }, 30_000);

  test("init refuses a name or email git couldn't put in a commit, changing nothing", async () => {
    const root = monorepo({ name: "bad-identity", submodules: [], identity: "none" });
    const { exit } = await runJiveIn(root, ["init"], prompting({ terminal: true, identity: { name: "Zoë", email: "not an email" } }).prompt);
    expect(errorOf(exit)).toEqual(new BadArgumentError({ argument: "git identity", reason: "a git email has an @ and holds no spaces, <, > or line break" }));
    expect(Bun.spawnSync(["git", "config", "--local", "--get", "user.name"], { cwd: root, env: process.env }).exitCode).toBe(1);
  }, 30_000);

  test("load refuses in a workspace whose root has no git identity, saying to run jive init", async () => {
    const root = monorepo({ name: "load-no-identity", submodules: [], identity: "none" });
    const { exit } = await runJiveIn(root, ["load", "acme", "decomp-project-image"]);
    expect(errorOf(exit)).toEqual(new BadPreconditionsError({
      cause: `${root} has no git identity: its own git config sets no user.name and user.email`,
      fix: `Run \`jive init\` in ${root} in a terminal: it asks for the name and email this workspace's commits carry`,
    }));
    expect(existsSync(path.join(root, "packages", "decomp-project-image"))).toBe(false);
  }, 30_000);

  test("load refuses a checkout of the repo that isn't at packages/<package name>, naming where it belongs", async () => {
    const root = monorepo({ name: "misplaced", submodules: [] });
    sh(["git", "clone", "-q", acme("server-repo"), path.join(root, "packages", "server")], root);
    const error = errorOf((await runJiveIn(root, ["load", "acme", "server-repo"])).exit);
    expect(error instanceof BadPreconditionsError && error.cause)
      .toBe("acme/server-repo is at packages/server, but jive keeps the package @jive-sh/server at packages/@jive-sh/server");
  }, 30_000);
});
