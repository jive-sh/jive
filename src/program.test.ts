import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, currentEnvironment, OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import { encodeTemplate } from "jive-abstract-abstraction";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError, UsageError } from "@/errors";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import { formatShellCommand, shellQuote } from "@/modules/command-echo/shell-command";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import type { GitIdentity } from "@/modules/git/identity";
import { GitHubImpl } from "@/modules/github/impl";
import { GitHubUnanswered } from "@/modules/github/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { ModulesLayer } from "@/modules/runtime";
import { jive } from "@/program";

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
const originalDirectory = process.cwd();
const originalEnv = currentEnvironment();
const packageJsonIn = (directory: string) => decodePackageJson(readFileSync(path.join(directory, "package.json"), "utf8"));
const decodePackageJson = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));
/** The workspace root's package.json; nothing in it says it is the workspace, which is the git repository itself. */
const rootManifest = `${JSON.stringify({ private: true })}\n`;

function sh(command: ReadonlyArray<string>, cwd: string): string {
  // Bun.spawnSync without env passes the environment the test started with, not the scratch git config.
  const result = Bun.spawnSync([...command], { cwd, env: currentEnvironment(), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

beforeAll(() => {
  mkdirSync(remotes, { recursive: true });
  mkdirSync(home);
  const gitConfig = path.join(scratch, "gitconfig");
  writeFileSync(
    gitConfig,
    [
      // The acme repos only: longer than jive's own https://github.com/ rewrite to SSH, so git takes this one.
      `[url "file://${remotes}/acme/"]`,
      `\tinsteadOf = https://github.com/acme/`,
      `\tinsteadOf = git@github.com:acme/`,
      `[protocol "file"]`,
      `\tallow = always`,
      `[user]`,
      `\tname = Jive Test`,
      `\temail = test@example.com`,
      `[init]`,
      `\tdefaultBranch = main`,
      `[commit]`,
      `\tgpgSign = false`,
    ].join("\n"),
  );
  delete process.env["JIVE_SSH_ORGANIZATION"];
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", BUN_INSTALL: bunHome, HOME: home });

  // The repo `jive load acme widget` clones: no dependencies, so `bun install` stays offline, and a postinstall
  // script that marks the directory `bun install` ran in.
  const widgetSource = path.join(scratch, "widget-source");
  mkdirSync(widgetSource);
  writeFileSync(
    path.join(widgetSource, "package.json"),
    JSON.stringify({ name: "@acme/widget", version: "0.0.0", scripts: { postinstall: "pwd > installed-here.txt" } }),
  );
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
  expect(sh(["git", "ls-remote", "--get-url", "https://github.com/acme/widget.git"], workspace)).toBe(`file://${remotes}/acme/widget.git`);
  process.chdir(workspace);
});

afterAll(() => {
  process.chdir(originalDirectory);
  for (const name of ["JIVE_SSH_ORGANIZATION", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "BUN_INSTALL", "HOME"]) {
    delete process.env[name];
  }
  Object.assign(process.env, originalEnv);
  rmSync(scratch, { recursive: true, force: true });
});

/** The persona every workspace these tests make commits as, unlike the global config's "Jive Test", so a copy shows. */
const persona = { name: "Zoë Ångström", email: "zoe@example.com" };
function setWorkspaceIdentity(root: string) {
  sh(["git", "config", "--local", "user.name", persona.name], root);
  sh(["git", "config", "--local", "user.email", persona.email], root);
}

const fakeOrganizationKey = (organization: string): OrganizationSshKey => {
  const publicKeyFile = path.join(scratch, `${organization}.pub`);
  const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl jive-test@jive.sh";
  writeFileSync(publicKeyFile, `${publicKey}\n`);
  return { publicKey, publicKeyFile, organization };
};

/** The host as jive sees it, with its home in the scratch directory: Bun reads HOME once, at startup. */
const scratchHost = e.Layer.effect(
  OSPlatform,
  e.Effect.gen(function* () {
    const real = yield* OSPlatform;
    return Object.assign(Object.create(real), {
      *readEnv(name: string) {
        if (name === "GITHUB_ACTIONS" || name.startsWith("ACTIONS_ID_TOKEN_REQUEST_")) return e.Option.none();
        return yield* real.readEnv(name);
      },
      *getHomeDirectory() {
        return home;
      },
    });
  }),
).pipe(e.Layer.provide(OSPlatformImpl.Layer));

interface Outcome {
  readonly stdout: string;
  /** What jive wrote to stderr itself (not the commands it ran), its command echoes among it. */
  readonly stderr: string;
  /** Every line jive logged, in order. */
  readonly logs: ReadonlyArray<string>;
  readonly owners: ReadonlyArray<string>;
  readonly keys: ReadonlyArray<string>;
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
const runJive = (args: ReadonlyArray<string>): Promise<Outcome> => runJiveAs(NOBODY, args);

interface Person {
  /** What answers every question jive asks, in place of the terminal. */
  readonly prompt: e.Layer.Layer<never> | ReturnType<typeof TerminalPromptImpl.mockLayer>;
  /** The Git identity in the person's account profile. */
  readonly maybeProfileIdentity: e.Option.Option<GitIdentity>;
}
const NOBODY: Person = { prompt: e.Layer.empty, maybeProfileIdentity: e.Option.none() };

async function runJiveAs({ prompt, maybeProfileIdentity }: Person, args: ReadonlyArray<string>, host = scratchHost): Promise<Outcome> {
  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const logs: Array<string> = [];
  const owners = e.Array.empty<string>();
  const keys = e.Array.empty<string>();
  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.provide(prompt),
      e.Effect.provide(fakeGitHub),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *resolveGitHostOrganization(owner) {
            owners.push(owner);
            if (owner === "acme") return "studio";
            if (owner === "games-owner") return "games";
            return yield* new DaemonRefused({ message: "None of your Jive organizations declares this Git host owner." });
          },
        }),
      ),
      // No test signs in to Jive: the organization key is a fake, so nothing opens a sign-in page in the browser.
      e.Effect.provide(
        OrganizationKeyImpl.mockLayer({
          *ensureOrganization(organization) {
            keys.push(organization);
            return fakeOrganizationKey(organization);
          },
          *workspaceIdentity() {
            return maybeProfileIdentity;
          },
        }),
      ),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(host),
      e.Effect.provide(
        e.Stdio.layerTest({
          args: e.Effect.succeed(args),
          stdout: () =>
            e.Sink.forEach((chunk: string | Uint8Array) =>
              e.Effect.sync(() => {
                stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
              }),
            ),
          stderr: () =>
            e.Sink.forEach((chunk: string | Uint8Array) =>
              e.Effect.sync(() => {
                stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
              }),
            ),
        }),
      ),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );
  return { stdout: stdout.join(""), stderr: stderr.join(""), logs, owners, keys, exit };
}

const errorOf = (exit: e.Exit.Exit<void, unknown>): unknown => e.Option.getOrThrow(e.Exit.findErrorOption(exit));
const widget = () => path.join(workspace, "packages", "@acme", "widget");
const gitConfigIn = (directory: string, key: string) => sh(["git", "config", "--local", "--get", key], directory);
const sshCommand = (organization: string) => `${shellQuote(path.join(path.dirname(process.execPath), "jive"))} org ${organization} ssh`;

describe("jive in a workspace", () => {
  test("load clones the repo as a submodule, configures it to sign and push through jive, and installs it", async () => {
    const { exit, logs, stderr, owners, keys } = await runJive(["pkg", "load", "acme", "widget"]);
    expect(exit).toEqual(e.Exit.void);
    expect(owners).toEqual(["acme"]);
    expect(keys).toEqual(["studio"]);
    // bun install runs in the widget, so its echo names that folder, as the command that does the same from here.
    expect(stderr.split("\n")).toContain(`bun install --cwd ${widget()}`);
    expect(logs).toContain(`Loading acme/widget into ${widget()}, in the workspace at ${workspace}`);

    expect(packageJsonIn(widget())).toMatchObject({ name: "@acme/widget" });
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).toContain("url = https://github.com/acme/widget\n");
    expect(gitConfigIn(widget(), "url.git@github.com:.insteadOf")).toBe("https://github.com/");
    expect(gitConfigIn(widget(), "gpg.format")).toBe("ssh");
    expect(gitConfigIn(widget(), "commit.gpgSign")).toBe("true");
    expect(gitConfigIn(widget(), "user.signingKey")).toBe(path.join(scratch, "studio.pub"));
    expect(gitConfigIn(widget(), "gpg.ssh.program")).toEndWith("/jive-ssh-sign");
    expect(gitConfigIn(widget(), "core.sshCommand")).toBe(sshCommand("studio"));
    expect(gitConfigIn(widget(), "ssh.variant")).toBe("ssh");
    expect(gitConfigIn(widget(), "user.name")).toBe(persona.name);
    expect(gitConfigIn(widget(), "user.email")).toBe(persona.email);
    // The widget's own submodule is fetched and configured too; .gitmodules records only https URLs.
    expect(readFileSync(path.join(widget(), "gadget", "gadget.txt"), "utf8")).toBe("gadget\n");
    expect(gitConfigIn(path.join(widget(), "gadget"), "gpg.ssh.program")).toEndWith("/jive-ssh-sign");
    expect(gitConfigIn(path.join(widget(), "gadget"), "core.sshCommand")).toBe(sshCommand("studio"));
    expect(gitConfigIn(path.join(widget(), "gadget"), "user.email")).toBe(persona.email);
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).not.toContain("git@");
    expect(readFileSync(path.join(widget(), "installed-here.txt"), "utf8").trim()).toBe(widget());
    // Nothing registers in bun's global folder, where a registration would shadow a global install of the same name.
    expect(existsSync(path.join(bunHome, "install", "global", "node_modules", "@acme", "widget"))).toBe(false);
  }, 30_000);

  test("Tab lists the workspace's orgs, then the repos loaded under one", async () => {
    expect((await runJive(["--compgen", "on", ""])).stdout).toBe("acme\n");
    expect((await runJive(["--compgen", "pkg", "unload", "acme", ""])).stdout).toBe("widget\n");
  });

  test("on runs the command in the repo's directory and passes its exit code on", async () => {
    expect((await runJive(["pkg", "on", "acme", "widget", "--", "sh", "-c", "pwd > ran-here.txt"])).exit).toEqual(e.Exit.void);
    expect(readFileSync(path.join(widget(), "ran-here.txt"), "utf8").trim()).toBe(widget());

    const failing = errorOf((await runJive(["pkg", "on", "acme", "widget", "--", "sh", "-c", "exit 3"])).exit);
    expect(failing instanceof Cli.CliError && failing.exitCode).toBe(3);
  });

  test("on names the missing command", async () => {
    expect(errorOf((await runJive(["on", "acme", "widget"])).exit)).toEqual(
      new BadArgumentError({ argument: "command", reason: "give the command to run after acme widget" }),
    );
  });

  test("on refuses a command that is not installed, and a repo that is not loaded", async () => {
    const missing = errorOf((await runJive(["on", "acme", "widget", "--", "no-such-command-anywhere"])).exit);
    expect(missing).toBeInstanceOf(BadPreconditionsError);
    expect(missing instanceof BadPreconditionsError && missing.cause).toBe("Command `no-such-command-anywhere` is required but was not found");

    const notLoaded = errorOf((await runJive(["on", "acme", "gadget", "--", "ls"])).exit);
    expect(notLoaded).toEqual(new BadArgumentError({ argument: "repo", reason: `There is no repo "@acme/gadget" in this workspace` }));
  });

  test("unload removes the submodule, its entry and its git directory", async () => {
    expect(errorOf((await runJive(["pkg", "unload", "acme", "widget", "extra"])).exit)).toBeInstanceOf(BadArgumentError);
    expect(existsSync(widget())).toBe(true);
    expect((await runJive(["pkg", "unload", "acme", "widget"])).exit).toEqual(e.Exit.void);
    expect(existsSync(widget())).toBe(false);
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).not.toContain("acme/widget");
    expect(existsSync(path.join(workspace, ".git", "modules", "packages", "@acme", "widget"))).toBe(false);
  });

  test("outside a workspace, a command says so", async () => {
    process.chdir(scratch);
    try {
      const error = errorOf((await runJive(["unload", "acme", "widget"])).exit);
      expect(error).toBeInstanceOf(BadPreconditionsError);
      expect(error).toEqual(
        new BadPreconditionsError({
          cause: `${scratch} is in no git repository, and a jive workspace is the nearest git repository from where it runs`,
          fix: "Run this inside the repository, or `jive init` to make this folder one",
        }),
      );
    } finally {
      process.chdir(workspace);
    }
  });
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
  interface Monorepo {
    readonly name: string;
    readonly submodules: ReadonlyArray<{ readonly url: string; readonly path: string }>;
  }
  const monorepo = (repository: Monorepo): string => monorepoWith("persona", repository);
  function monorepoWith(identity: "persona" | "none", { name, submodules }: Monorepo): string {
    const root = path.join(scratch, "monorepos", name);
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, "README.md"), `${name}\n`);
    sh(["git", "init", "-q"], root);
    sh(["git", "remote", "add", "origin", `https://github.com/acme/${name}`], root);
    if (identity === "persona") setWorkspaceIdentity(root);
    for (const submodule of submodules) sh(["git", "submodule", "add", "-q", submodule.url, submodule.path], root);
    sh(["git", "add", "."], root);
    sh(["git", "commit", "-qm", name], root);
    return root;
  }
  const acme = (repo: string) => `https://github.com/acme/${repo}`;

  async function runJiveIn(directory: string, args: ReadonlyArray<string>, person = NOBODY, host = scratchHost): Promise<Outcome> {
    process.chdir(directory);
    try {
      return await runJiveAs(person, args, host);
    } finally {
      process.chdir(workspace);
    }
  }

  const succeeded = (outcome: Outcome): Outcome => {
    if (e.Exit.isFailure(outcome.exit)) throw new Error(`jive failed: ${JSON.stringify(e.Cause.squash(outcome.exit.cause))}`);
    return outcome;
  };
  const loaded = async (directory: string, repo: string, person = NOBODY) => succeeded(await runJiveIn(directory, ["load", "acme", repo], person));

  /** Whether every file `repository` tracks is as committed and nothing untracked appeared: `git status` shows nothing. */
  const status = (repository: string) => sh(["git", "status", "--porcelain", "--ignore-submodules=none"], repository);

  /**
   * A person at a terminal, who answers each question with `identity`; or, with `terminal: false`, nobody there, so that
   * every question fails as jive's real prompt does when its input is not a terminal. Records each question.
   */
  function prompting({ terminal }: { readonly terminal: boolean }, identity: GitIdentity = TYPED) {
    const asked: Array<string> = [];
    const prompt = TerminalPromptImpl.mockLayer({
      *ask(question: string) {
        asked.push(question);
        if (!terminal) return yield* new NoTerminalToAsk();
        return question === "Name:" ? identity.name : identity.email;
      },
    });
    return { asked, person: { ...NOBODY, prompt } };
  }
  const TYPED = { name: "  Łukasz O'Brien-Müller ", email: " lukasz@example.com " };

  beforeAll(() => {
    publish({ repo: "aoe2-in-browser", packageName: "@acme/aoe2-in-browser" });
    publish({ repo: "open-empires-web", packageName: "@acme/open-empires-web" });
    publish({ repo: "decomp-project-image", packageName: "decomp-project-image" });
    publish({ repo: "jive", packageName: "@jive-sh/jive" });
    publish({ repo: "jive-abstract-library", packageName: "jive-abstract-library" });
    // A repo whose package name is not its repo name: its place follows the package name.
    publish({ repo: "server-repo", packageName: "@jive-sh/server" });
    publish({ repo: "inner", packageName: "@acme/inner" });
    const seed = monorepo({ name: "only-readme", submodules: [] });
    sh(["git", "clone", "-q", "--bare", seed, path.join(remotes, "acme", "only-readme.git")], scratch);
  });

  test("load from inside a submodule lands in that submodule's packages/, and from the outer repository in the outer one's, naming the folder and the workspace", async () => {
    const outer = monorepo({ name: "nested", submodules: [{ url: acme("inner"), path: "packages/@acme/inner" }] });
    const inner = path.join(outer, "packages", "@acme", "inner");
    setWorkspaceIdentity(inner);
    const below = path.join(outer, "docs");
    mkdirSync(below);

    const fromInner = await loaded(inner, "decomp-project-image");
    expect(fromInner.logs).toContain(`Loading acme/decomp-project-image into ${inner}/packages/decomp-project-image, in the workspace at ${inner}`);
    expect(packageJsonIn(path.join(inner, "packages", "decomp-project-image"))).toMatchObject({ name: "decomp-project-image" });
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
      expect(gitConfigIn(repository, "core.sshCommand")).toBe(sshCommand("studio"));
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
    expect(readFileSync(path.join(inner, "packages", "decomp-project-image", "ran-here.txt"), "utf8").trim()).toBe(
      path.join(inner, "packages", "decomp-project-image"),
    );
    expect((await runJiveIn(inner, ["unload", "acme", "decomp-project-image"])).exit).toEqual(e.Exit.void);
    expect(existsSync(path.join(inner, "packages", "decomp-project-image"))).toBe(false);
    expect(existsSync(path.join(outer, "packages", "jive-abstract-library"))).toBe(true);
  }, 60_000);

  test("load in no repository clones into ./<repo>, its echoed git clone showing where, and runs jive init there", async () => {
    const folder = path.join(scratch, "no-repository");
    mkdirSync(folder);
    const { asked, person } = prompting({ terminal: true });
    const { logs, stderr } = await loaded(folder, "decomp-project-image", person);
    const clone = path.join(folder, "decomp-project-image");
    // The first thing jive prints is the clone itself, as the shell command that does it from this folder.
    expect(stderr).toStartWith(
      `${formatShellCommand({
        program: "git",
        optionLines: [
          ["-c", `core.sshCommand=${sshCommand("studio")}`],
          ["-c", "ssh.variant=ssh"],
          ["-c", "url.git@github.com:.insteadOf=https://github.com/"],
        ],
        arguments: ["clone", acme("decomp-project-image"), clone],
      })}\n`,
    );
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
    expect(gitConfigIn(clone, "core.sshCommand")).toBe(sshCommand("studio"));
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
    const { asked, person } = prompting({ terminal: false });

    expect(gitmodules).toContain("url = git@github.com:acme/aoe2-in-browser\n");
    const { logs } = succeeded(await runJiveIn(root, ["init"], person));
    expect(asked).toEqual([]);
    expect(logs).toContain(`Setting up the workspace at ${root}`);
    expect(logs).toContain(`1 submodule URL moved to https; 1 submodule checked out; 2 repositories commit as ${persona.name} <${persona.email}>`);
    expect(logs).toContain("Configured organization signing and SSH in 2 repositories.");
    // .gitmodules is the one file that changes, in the working tree only: its URL now https.
    expect(status(root)).toBe("M .gitmodules");
    expect(readFileSync(path.join(root, ".gitmodules"), "utf8")).toBe(
      gitmodules.replace("git@github.com:acme/aoe2-in-browser", "https://github.com/acme/aoe2-in-browser"),
    );
    expect(sh(["git", "show", ":.gitmodules"], root)).toBe(gitmodules.trim());
    expect(existsSync(path.join(root, "package.json"))).toBe(false);
    expect(readFileSync(path.join(root, "packages", "aoe2-in-browser", "package.json"), "utf8")).toContain("@acme/aoe2-in-browser");
    for (const repository of [root, path.join(root, "packages", "aoe2-in-browser")]) {
      expect(gitConfigIn(repository, "user.name")).toBe(persona.name);
      expect(gitConfigIn(repository, "user.email")).toBe(persona.email);
      expect(gitConfigIn(repository, "gpg.format")).toBe("ssh");
      expect(gitConfigIn(repository, "user.signingKey")).toBe(path.join(scratch, "studio.pub"));
      expect(gitConfigIn(repository, "commit.gpgSign")).toBe("true");
      expect(gitConfigIn(repository, "gpg.ssh.program")).toEndWith("/jive-ssh-sign");
      expect(gitConfigIn(repository, "core.sshCommand")).toBe(sshCommand("studio"));
      expect(gitConfigIn(repository, "ssh.variant")).toBe("ssh");
      expect(gitConfigIn(repository, "url.git@github.com:.insteadOf")).toBe("https://github.com/");
    }
  }, 30_000);

  test("init in a repository with no .gitmodules makes none, changing no file", async () => {
    const root = monorepo({ name: "no-gitmodules", submodules: [] });
    const { logs } = succeeded(await runJiveIn(root, ["init"]));
    expect(logs).toContain(`0 submodule URLs moved to https; 0 submodules checked out; 1 repository commits as ${persona.name} <${persona.email}>`);
    expect(logs).toContain("Configured organization signing and SSH in 1 repository.");
    expect(gitConfigIn(root, "user.signingKey")).toBe(path.join(scratch, "studio.pub"));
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
      const { asked, person } = prompting({ terminal });
      expect(succeeded(await runJiveIn(below, ["init"], person)).logs).toContain(`Setting up the workspace at ${outer}`);
      expect(existsSync(path.join(below, ".git"))).toBe(false);
      expect(gitConfigIn(outer, "gpg.format")).toBe("ssh");
      const insideInner = path.join(inner, "notes");
      mkdirSync(insideInner);
      expect(succeeded(await runJiveIn(insideInner, ["init"], person)).logs).toContain(`Setting up the workspace at ${inner}`);
      expect(existsSync(path.join(insideInner, ".git"))).toBe(false);
      expect(asked).toEqual([]);
      expect(status(outer)).toBe("");
    }
  }, 60_000);

  test("load in a repository asks nothing, with or without a terminal", async () => {
    for (const terminal of [true, false]) {
      const root = monorepo({ name: `load-asks-nothing-${terminal}`, submodules: [] });
      const { asked, person } = prompting({ terminal });
      await loaded(root, "server-repo", person);
      expect(asked).toEqual([]);
      expect(gitConfigIn(path.join(root, "packages", "@jive-sh", "server"), "commit.gpgSign")).toBe("true");
    }
  }, 60_000);

  test("load with words other than an org and one repo is refused with load's help, saying when GitHub has no such org", async () => {
    const root = monorepo({ name: "wrong-words", submodules: [] });
    const refusal = async (args: ReadonlyArray<string>) => errorOf((await runJiveIn(root, args)).exit);
    expect(await refusal(["load", "ozyman42/workspace"])).toEqual(
      new UsageError({ command: ["load"], problems: ["No access to an org named ozyman42/workspace"] }),
    );
    expect(await refusal(["load", "no-such-org"])).toEqual(new UsageError({ command: ["load"], problems: ["No access to an org named no-such-org"] }));
    expect(await refusal(["load", "acme"])).toEqual(new UsageError({ command: ["load"], problems: [] }));
    expect(await refusal(["load", "acme", "decomp-project-image", "extra"])).toEqual(new UsageError({ command: ["load"], problems: [] }));
    // GitHub not answering is no proof the org is out of reach, so only the help is shown.
    expect(await refusal(["load", "unanswered"])).toEqual(new UsageError({ command: ["load"], problems: [] }));
    expect(existsSync(path.join(root, "packages"))).toBe(false);
  }, 30_000);

  function unpublishedWorkspace(name: string) {
    const root = monorepo({
      name,
      submodules: [
        { url: acme("decomp-project-image"), path: "packages/decomp-project-image" },
        { url: acme("inner"), path: "packages/@acme/inner" },
        { url: acme("aoe2-in-browser"), path: "packages/@acme/aoe2-in-browser" },
      ],
    });
    const app = path.join(root, "packages/decomp-project-image");
    const inner = path.join(root, "packages/@acme/inner");
    const leaf = path.join(root, "packages/@acme/aoe2-in-browser");
    writeFileSync(path.join(leaf, "index.js"), 'module.exports = "from checkout";');
    writeFileSync(path.join(inner, "index.js"), 'module.exports = require("@acme/aoe2-in-browser");');
    return { root, app, inner, leaf };
  }

  test("pkg load installs the locked registry version alongside transitive unpublished workspace pins", async () => {
    const { root, app, inner, leaf } = unpublishedWorkspace("mixed-load");
    const name = "jive-test-ordinary";
    const locked = "1.0.0";
    const newer = "1.1.0";
    const tarball = (version: string) => `/${name}/-/${name}-${version}.tgz`;
    const archives = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const version of [locked, newer]) {
      const archive = new Bun.Archive(
        {
          "package/package.json": JSON.stringify({ name, version, main: "index.js" }),
          "package/index.js": `module.exports = ${JSON.stringify(version)};`,
        },
        { compress: "gzip" },
      );
      archives.set(tarball(version), new Uint8Array(await archive.bytes()));
    }
    const requests: Array<string> = [];
    const available = [locked];
    const registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request): Response {
        const { origin, pathname } = new URL(request.url);
        requests.push(pathname);
        if (request.headers.has("authorization")) {
          requests.push("unexpected credentials");
          return new Response("unexpected credentials", { status: 403 });
        }
        if (pathname === `/${name}`) {
          const versions = Object.fromEntries(
            available.map((version) => {
              const bytes = e.Option.getOrThrow(e.Option.fromUndefinedOr(archives.get(tarball(version))));
              const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
              return [version, { name, version, dist: { tarball: origin + tarball(version), integrity } }];
            }),
          );
          return Response.json({ name, versions, "dist-tags": { latest: e.Option.getOrThrow(e.Array.last(available)) } });
        }
        const maybeArchive = e.Option.fromUndefinedOr(archives.get(pathname));
        return e.Option.isSome(maybeArchive) ? new Response(maybeArchive.value) : new Response("unpublished", { status: 404 });
      },
    });
    try {
      const url = `http://127.0.0.1:${e.Option.getOrThrow(e.Option.fromUndefinedOr(registry.port))}/`;
      const env = {
        PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
        HOME: mkdtempSync(path.join(scratch, "mixed-home-")),
        BUN_INSTALL: path.join(scratch, "mixed-bun"),
        BUN_INSTALL_CACHE_DIR: path.join(scratch, "mixed-cache"),
        BUN_CONFIG_REGISTRY: url,
        NPM_CONFIG_REGISTRY: url,
      };
      for (const folder of [app, inner, leaf]) writeFileSync(path.join(folder, ".npmrc"), `registry=${url}\n`);
      // Lock the ordinary dependency before the unpublished pin is added. A fresh resolution would now pick 1.1.0.
      const consumer = { name: "decomp-project-image", version: "0.0.0", dependencies: { [name]: "^1.0.0" } };
      writeFileSync(path.join(app, "package.json"), JSON.stringify(consumer));
      const seed = Bun.spawn([process.execPath, "install", "--lockfile-only", "--ignore-scripts"], {
        cwd: app,
        env: { ...env, BUN_INSTALL_CACHE_DIR: path.join(scratch, "lock-cache") },
        stderr: "inherit",
      });
      expect(await seed.exited).toBe(0);
      expect(requests).toContain(`/${name}`);
      const lock = readFileSync(path.join(app, "bun.lock"));
      expect(lock.toString()).toContain(`${name}@${locked}`);
      available.push(newer);
      requests.length = 0;

      const version = "0.0.0-unpublished.40";
      const marker = path.join(root, "sibling-hook");
      const hook = `echo ran >> ${shellQuote(marker)}`;
      const scripts = { preinstall: hook, install: hook, postinstall: hook };
      const manifests = [
        {
          folder: app,
          manifest: {
            ...consumer,
            dependencies: { ...consumer.dependencies, "@acme/inner": version },
            scripts: { postinstall: "bun run check-links.js" },
          },
        },
        { folder: inner, manifest: { name: "@acme/inner", version, main: "index.js", dependencies: { "@acme/aoe2-in-browser": version }, scripts } },
        { folder: leaf, manifest: { name: "@acme/aoe2-in-browser", version, main: "index.js", scripts } },
      ];
      for (const { folder, manifest } of manifests) {
        writeFileSync(path.join(folder, "package.json"), JSON.stringify(manifest));
        expect(existsSync(path.join(folder, "node_modules"))).toBe(false);
      }
      writeFileSync(
        path.join(app, "check-links.js"),
        `require("node:fs").appendFileSync("resolved.txt", JSON.stringify([process.cwd(), require("@acme/inner"), require("${name}")]));`,
      );
      const commands: Array<ReadonlyArray<string>> = [];
      const isolatedHost = e.Layer.effect(
        OSPlatform,
        e.Effect.gen(function* () {
          const real = yield* OSPlatform;
          return Object.assign(Object.create(real), {
            *spawnProcess(input: SpawnProcessInput) {
              if (input.command !== "bun") return yield* real.spawnProcess(input);
              commands.push(input.args);
              return yield* real.spawnProcess({ ...input, maybeEnv: e.Option.some(env) });
            },
          });
        }),
      ).pipe(e.Layer.provide(scratchHost));

      for (const attempt of [1, 2]) {
        const outcome = await runJiveIn(root, ["pkg", "load", "acme", consumer.name], NOBODY, isolatedHost);
        expect(requests.filter((request) => request !== tarball(locked) && request !== `/${name}`)).toEqual([]);
        succeeded(outcome);
        expect(commands.splice(0)).toEqual([["add", "--no-save", "@acme/inner@link:./../@acme/inner"]]);
        expect(requests).toContain(tarball(locked));
        expect(packageJsonIn(path.join(app, "node_modules", name))).toMatchObject({ name, version: locked });
        expect(readFileSync(path.join(app, "resolved.txt"), "utf8")).toBe(JSON.stringify([app, "from checkout", locked]).repeat(attempt));
        expect(realpathSync(path.join(app, "node_modules/@acme/inner"))).toBe(inner);
        expect(realpathSync(path.join(inner, "node_modules/@acme/aoe2-in-browser"))).toBe(leaf);
        expect(existsSync(marker)).toBe(false);
        expect(readFileSync(path.join(app, "bun.lock"))).toEqual(lock);
        for (const folder of [inner, leaf]) expect(existsSync(path.join(folder, "bun.lock"))).toBe(false);
        for (const { folder, manifest } of manifests) expect(readFileSync(path.join(folder, "package.json"), "utf8")).toBe(JSON.stringify(manifest));
      }
    } finally {
      await registry.stop(true);
    }
  }, 30_000);

  for (const mode of ["init", "pkg load"] as const) {
    test(`${mode} resolves unpublished workspace pins transitively without asking npm`, async () => {
      const { root, app, inner, leaf } = unpublishedWorkspace(mode === "init" ? "unpublished-init" : "unpublished-load");
      const requests: Array<string> = [];
      const registry = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request): Response {
          requests.push(new URL(request.url).pathname);
          return new Response("unpublished", { status: 404 });
        },
      });
      try {
        const port = e.Option.getOrThrow(e.Option.fromUndefinedOr(registry.port));
        const version = "0.0.0-unpublished.40";
        const manifests = [
          [app, { name: "decomp-project-image", version, dependencies: { "@acme/inner": version }, scripts: { postinstall: "bun run check-links.js" } }],
          [inner, { name: "@acme/inner", version, main: "index.js", dependencies: { "@acme/aoe2-in-browser": version } }],
          [leaf, { name: "@acme/aoe2-in-browser", version, main: "index.js" }],
        ] as const;
        const lock = JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "decomp-project-image" } }, packages: {} });
        writeFileSync(path.join(app, "bun.lock"), lock);
        for (const [folder, manifest] of manifests) {
          writeFileSync(path.join(folder, ".npmrc"), `registry=http://127.0.0.1:${port}/\n`);
          writeFileSync(path.join(folder, "package.json"), JSON.stringify(manifest));
          expect(existsSync(path.join(folder, "node_modules"))).toBe(false);
        }
        writeFileSync(
          path.join(app, "check-links.js"),
          'require("node:fs").appendFileSync("resolved.txt", JSON.stringify([process.cwd(), require("@acme/inner")]));',
        );

        const args = mode === "init" ? ["init"] : ["pkg", "load", "acme", "decomp-project-image"];
        const runAndCheck = async () => {
          const outcome = await runJiveIn(root, args);
          expect(requests).toEqual([]);
          succeeded(outcome);
          expect(readFileSync(path.join(app, "bun.lock"), "utf8")).toBe(lock);
          for (const folder of [inner, leaf]) expect(existsSync(path.join(folder, "bun.lock"))).toBe(false);
          for (const [folder, manifest] of manifests) expect(readFileSync(path.join(folder, "package.json"), "utf8")).toBe(JSON.stringify(manifest));
        };
        await runAndCheck();
        await runAndCheck();
        expect(realpathSync(path.join(app, "node_modules/@acme/inner"))).toBe(inner);
        expect(realpathSync(path.join(inner, "node_modules/@acme/aoe2-in-browser"))).toBe(leaf);
        if (mode === "pkg load") {
          expect(readFileSync(path.join(app, "resolved.txt"), "utf8")).toBe(JSON.stringify([app, "from checkout"]).repeat(2));
        } else {
          expect(existsSync(path.join(app, "resolved.txt"))).toBe(false);
        }
        expect(gitConfigIn(app, "user.signingKey")).toBe(path.join(scratch, "studio.pub"));
        expect(gitConfigIn(app, "core.sshCommand")).toBe(sshCommand("studio"));
      } finally {
        await registry.stop(true);
      }
    }, 30_000);
  }

  test("in a monorepo shaped like open-empires, load puts the repo at packages/<package name>", async () => {
    const root = monorepo({
      name: "open-empires",
      submodules: [
        { url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" },
        { url: acme("open-empires-web"), path: "packages/open-empires-web" },
      ],
    });
    await loaded(root, "decomp-project-image");
    expect(existsSync(path.join(root, "packages", "decomp-project-image", "package.json"))).toBe(true);
    expect(sh(["git", "config", "-f", ".gitmodules", "submodule.packages/decomp-project-image.url"], root)).toBe(acme("decomp-project-image"));
    expect(sh(["git", "ls-files", "--stage", "--", "packages/decomp-project-image"], root)).toStartWith("160000 ");
    expect(gitConfigIn(path.join(root, "packages", "decomp-project-image"), "gpg.format")).toBe("ssh");
    expect(gitConfigIn(path.join(root, "packages", "decomp-project-image"), "core.sshCommand")).toBe(sshCommand("studio"));
  }, 30_000);

  test("in a monorepo shaped like chaine, load puts a scoped package at packages/@scope/name, by its package name", async () => {
    const root = monorepo({
      name: "chaine",
      submodules: [
        { url: acme("jive"), path: "packages/@jive-sh/jive" },
        { url: acme("jive-abstract-library"), path: "packages/jive-abstract-library" },
      ],
    });
    await loaded(root, "server-repo");
    expect(packageJsonIn(path.join(root, "packages", "@jive-sh", "server"))).toMatchObject({ name: "@jive-sh/server" });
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
    expect(
      sh(["git", "diff", "--cached", "--", ".gitmodules"], root)
        .split("\n")
        .filter((line) => /^[+-][^+-]/.test(line)),
    ).toEqual([
      `+[submodule "packages/decomp-project-image"]`,
      "+\tpath = packages/decomp-project-image",
      "+\turl = https://github.com/acme/decomp-project-image",
    ]);
  }, 30_000);

  async function createPackage({ root, packageName, repo }: { readonly root: string; readonly packageName: string; readonly repo: string }) {
    const name = "jive-abstract-sample";
    const version = "1.0.0";
    const checkout = path.join(root, "packages", name);
    const built = path.join(checkout, "dist", "base");
    const replacements = { "example-package": "packageName" };
    mkdirSync(built, { recursive: true });
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name, version }));
    writeFileSync(path.join(built, "package.json"), JSON.stringify({ name, version, jive: { abstract: { replacements } } }));
    const files = [
      { path: "package.json", contents: JSON.stringify({ name: "example-package", version: "1.0.0" }) },
      { path: "README.md", contents: "local example-package\n" },
      { path: "src/index.ts", contents: "export const local = true;\n" },
    ];
    for (const file of encodeTemplate({ files, replacements }).files) {
      const target = path.join(built, "template", file.path);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.contents);
    }
    succeeded(await runJiveIn(root, ["pkg", "create", "sample", "--packageName", packageName, "--repository", `acme/${repo}`]));
    return path.join(root, "packages", packageName);
  }

  test("pkg load attaches README-only history to the exact package created for that repository", async () => {
    const root = monorepo({ name: "created-package", submodules: [{ url: acme("inner"), path: "packages/@acme/inner" }] });
    const repo = "only-readme";
    const packageName = "@tools/local";
    const directory = await createPackage({ root, packageName, repo });
    const other = await createPackage({ root, packageName: repo, repo: "elsewhere" });
    const binary = Buffer.from([0, 255, 128, 10]);
    writeFileSync(path.join(directory, "data.bin"), binary);
    writeFileSync(path.join(directory, "README.md"), "edited after creation\n");
    writeFileSync(path.join(root, "other.txt"), "staged\n");
    sh(["git", "add", "other.txt"], root);
    sh(["git", "config", "-f", ".gitmodules", "submodule.packages/@acme/inner.branch", "local-only"], root);
    const head = sh(["git", "rev-parse", "HEAD"], path.join(remotes, "acme", "only-readme.git"));
    const load = () => runJiveIn(root, ["pkg", "load", "acme", repo]);
    succeeded(await load());
    expect(gitConfigIn(directory, "remote.origin.url")).toBe(acme(repo));
    expect(gitConfigIn(directory, "commit.gpgSign")).toBe("true");
    expect(sh(["git", "rev-parse", "HEAD"], directory)).toBe(head);
    expect(sh(["git", "show", ":README.md"], directory)).toBe(repo);
    expect(sh(["git", "diff", "--cached", "--name-only"], directory)).toBe("");
    expect(sh(["git", "diff", "--name-only"], directory)).toBe("README.md");
    expect(status(directory)).toContain("?? package.json");
    expect(sh(["git", "ls-files", "--stage", "--", "packages/@tools/local"], root)).toBe(`160000 ${head} 0\tpackages/@tools/local`);
    expect(sh(["git", "diff", "--cached", "--name-only"], root).split("\n")).toEqual([".gitmodules", "other.txt", "packages/@tools/local"]);
    expect(sh(["git", "show", ":.gitmodules"], root)).not.toContain("local-only");
    expect(sh(["git", "diff", "--", ".gitmodules"], root)).toContain("local-only");
    expect(succeeded(await load()).logs).toContain("acme/only-readme is already the submodule there");
    expect(readFileSync(path.join(directory, "README.md"), "utf8")).toBe("edited after creation\n");
    expect(readFileSync(path.join(directory, "data.bin"))).toEqual(binary);
    expect(readFileSync(path.join(directory, "src", "index.ts"), "utf8")).toBe("export const local = true;\n");
    expect(existsSync(path.join(other, ".git"))).toBe(false);
  }, 30_000);

  function adoptionHost(interruption: { readonly refuseGitlink: string } | { readonly afterClone: () => void }) {
    return e.Layer.effect(
      OSPlatform,
      e.Effect.gen(function* () {
        const real = yield* OSPlatform;
        return Object.assign(Object.create(real), {
          *spawnProcess(input: SpawnProcessInput) {
            if (input.command !== "git") return yield* real.spawnProcess(input);
            if ("refuseGitlink" in interruption && input.args.includes("update-index") && input.args.includes(interruption.refuseGitlink)) {
              return { exitCode: 1, stdout: "", stderr: "interrupted gitlink update" };
            }
            const result = yield* real.spawnProcess(input);
            if ("afterClone" in interruption && input.args.includes("clone") && result.exitCode === 0) interruption.afterClone();
            return result;
          },
        });
      }),
    ).pipe(e.Layer.provide(scratchHost));
  }

  const registrationState = (root: string) => ({
    index: sh(["git", "ls-files", "--stage"], root),
    modules: readFileSync(path.join(root, ".gitmodules")),
    config: readFileSync(path.join(root, ".git", "config")),
    created: readFileSync(path.join(root, ".git", "jive-created-packages")),
  });

  test("pkg load refuses a replacement folder at the same path after the clone returns", async () => {
    const root = monorepo({ name: "replaced-during-clone", submodules: [{ url: acme("inner"), path: "packages/@acme/inner" }] });
    const repo = "only-readme";
    const directory = await createPackage({ root, packageName: "@tools/local", repo });
    const displaced = path.join(scratch, "displaced-during-clone");
    const manifest = readFileSync(path.join(directory, "package.json"));
    writeFileSync(path.join(directory, "README.md"), "original edits\n");
    writeFileSync(path.join(root, "README.md"), "staged change\n");
    sh(["git", "add", "README.md"], root);
    sh(["git", "config", "-f", ".gitmodules", "submodule.packages/@acme/inner.branch", "local-only"], root);
    const before = registrationState(root);
    const host = adoptionHost({
      afterClone() {
        // Keep the same package manifest so only the directory's identity distinguishes the two checkouts.
        renameSync(directory, displaced);
        mkdirSync(directory);
        writeFileSync(path.join(directory, "package.json"), manifest);
        writeFileSync(path.join(directory, "README.md"), "replacement edits\n");
      },
    });
    const failure = errorOf((await runJiveIn(root, ["pkg", "load", "acme", repo], NOBODY, host)).exit);
    expect(failure instanceof BadPreconditionsError && failure.cause).toContain("no longer matches the folder created for acme/only-readme");
    expect(registrationState(root)).toEqual(before);
    for (const folder of [directory, displaced]) {
      expect(readFileSync(path.join(folder, "package.json"))).toEqual(manifest);
      expect(existsSync(path.join(folder, ".git"))).toBe(false);
    }
    expect(readFileSync(path.join(displaced, "README.md"), "utf8")).toBe("original edits\n");
    expect(readFileSync(path.join(displaced, "src", "index.ts"), "utf8")).toBe("export const local = true;\n");
    expect(readFileSync(path.join(directory, "README.md"), "utf8")).toBe("replacement edits\n");
    expect(existsSync(path.join(directory, "src"))).toBe(false);
    expect(existsSync(path.join(root, ".git", "modules", "packages", "@tools", "local"))).toBe(false);
  }, 30_000);

  for (const retry of ["unchanged", "conflicting"] as const) {
    test(`pkg load retries interrupted registration when the working tree URL is ${retry}`, async () => {
      const root = monorepo({ name: `interrupted-${retry}`, submodules: [{ url: acme("inner"), path: "packages/@acme/inner" }] });
      const repo = "only-readme";
      const packageName = "@tools/local";
      const directory = await createPackage({ root, packageName, repo });
      const relativePath = `packages/${packageName}`;
      const head = sh(["git", "rev-parse", "HEAD"], path.join(remotes, "acme", `${repo}.git`));
      const args = ["pkg", "load", "acme", repo];
      const branch = "submodule.packages/@acme/inner.branch";
      writeFileSync(path.join(directory, "README.md"), "edited before load\n");
      writeFileSync(path.join(root, "README.md"), "staged in workspace\n");
      sh(["git", "config", "-f", ".gitmodules", branch, "staged"], root);
      sh(["git", "add", "README.md", ".gitmodules"], root);
      writeFileSync(path.join(root, "README.md"), "unstaged in workspace\n");
      sh(["git", "config", "-f", ".gitmodules", branch, "unstaged"], root);

      // Only this invocation fails, after both copies of .gitmodules have gained the entry.
      const interruptedHost = adoptionHost({ refuseGitlink: `160000,${head},${relativePath}` });
      const failure = errorOf((await runJiveIn(root, args, NOBODY, interruptedHost)).exit);
      expect(failure instanceof BadPreconditionsError && failure.cause).toContain("interrupted gitlink update");
      const urlKey = `submodule.${relativePath}.url`;
      const indexed = ["--blob", ":.gitmodules"];
      const working = ["-f", ".gitmodules"];
      const values = (source: ReadonlyArray<string>, key: string) => sh(["git", "config", ...source, "--get-all", key], root);
      const gitlink = () => sh(["git", "ls-files", "--stage", "--", relativePath], root);
      expect(gitlink()).toBe("");
      expect(existsSync(path.join(directory, ".git"))).toBe(true);
      expect(sh(["git", "rev-parse", "HEAD"], directory)).toBe(head);
      expect(readFileSync(path.join(directory, "README.md"), "utf8")).toBe("edited before load\n");
      for (const source of [indexed, working]) expect(values(source, urlKey)).toBe(acme(repo));

      writeFileSync(path.join(directory, "README.md"), "edited during interruption\n");
      if (retry === "conflicting") {
        sh(["git", "config", ...working, urlKey, acme("another")], root);
        const snapshot = registrationState(root);
        expect(errorOf((await runJiveIn(root, args)).exit)).toBeInstanceOf(BadPreconditionsError);
        expect(registrationState(root)).toEqual(snapshot);
        expect(gitlink()).toBe("");
      } else {
        succeeded(await runJiveIn(root, args));
        expect(succeeded(await runJiveIn(root, args)).logs).toContain("acme/only-readme is already the submodule there");
        expect(gitlink()).toBe(`160000 ${head} 0\t${relativePath}`);
        for (const source of [indexed, working]) {
          expect(values(source, `submodule.${relativePath}.path`)).toBe(relativePath);
          expect(values(source, urlKey)).toBe(acme(repo));
        }
        expect(values(["--local"], urlKey)).toBe(acme(repo));
        expect(gitConfigIn(directory, "commit.gpgSign")).toBe("true");
      }
      expect(sh(["git", "rev-parse", "HEAD"], directory)).toBe(head);
      expect(sh(["git", "show", ":README.md"], directory)).toBe(repo);
      expect(readFileSync(path.join(directory, "README.md"), "utf8")).toBe("edited during interruption\n");
      expect(sh(["git", "show", ":README.md"], root)).toBe("staged in workspace");
      expect(readFileSync(path.join(root, "README.md"), "utf8")).toBe("unstaged in workspace\n");
      expect(values(indexed, branch)).toBe("staged");
      expect(values(working, branch)).toBe("unstaged");
    }, 30_000);
  }

  test("a matching remote package supplies the index without replacing local edits", async () => {
    const root = monorepo({ name: "created-matching", submodules: [] });
    const directory = await createPackage({ root, packageName: "@jive-sh/server", repo: "server-repo" });
    await loaded(root, "server-repo");
    expect(packageJsonIn(directory)).toMatchObject({ version: "1.0.0" });
    expect(sh(["git", "diff", "--name-only"], directory)).toBe("package.json");
    expect(sh(["git", "diff", "--cached", "--name-only"], directory)).toBe("");
  }, 30_000);

  test("matching the package name alone never authorizes adoption", async () => {
    const root = monorepo({ name: "unrelated-package", submodules: [] });
    const directory = path.join(root, "packages", "decomp-project-image");
    mkdirSync(directory, { recursive: true });
    const manifest = JSON.stringify({ name: "decomp-project-image" });
    writeFileSync(path.join(directory, "package.json"), manifest);
    const { exit } = await runJiveIn(root, ["pkg", "load", "acme", "decomp-project-image"]);
    expect(errorOf(exit)).toBeInstanceOf(BadPreconditionsError);
    expect(readFileSync(path.join(directory, "package.json"), "utf8")).toBe(manifest);
    expect(existsSync(path.join(directory, ".git"))).toBe(false);
    expect(existsSync(path.join(root, ".gitmodules"))).toBe(false);
    expect(sh(["git", "diff", "--cached", "--name-only"], root)).toBe("");
  }, 30_000);

  test.each([
    { name: "ambiguous" },
    { name: "replaced" },
    { name: "linked-scope" },
    { name: "linked-package" },
    { name: "linked-manifest" },
    { name: "linked-modules" },
    { name: "nested-git" },
    { name: "existing-git" },
    { name: "other-checkout" },
    { name: "metadata" },
    { name: "local-config" },
    { name: "index-lock" },
    { name: "index" },
    { name: "registered" },
    { name: "indexed-registration" },
    { name: "different-package" },
    { name: "invalid-manifest" },
    { name: "unborn" },
  ])(
    "pkg load refuses $name without attaching history or changing staged work",
    async ({ name }) => {
      const root = monorepo({ name: `refuse-${name}`, submodules: [] });
      const repo = name === "different-package" ? "server-repo" : name === "unborn" ? "empty" : "only-readme";
      const packageName = "@tools/local";
      const directory = await createPackage({ root, packageName, repo });
      const manifest = path.join(directory, "package.json");
      const modules = path.join(root, ".gitmodules");
      const git = path.join(directory, ".git");
      const outside = path.join(scratch, `outside-${name}`);
      if (name === "ambiguous") await createPackage({ root, packageName: "second", repo });
      if (name === "unborn") sh(["git", "init", "-q", "--bare", path.join(remotes, "acme", "empty.git")], root);
      if (name === "replaced") {
        renameSync(directory, outside);
        mkdirSync(directory);
        writeFileSync(manifest, readFileSync(path.join(outside, "package.json")));
      }
      if (name === "linked-scope" || name === "linked-package" || name === "linked-manifest") {
        const target = name === "linked-scope" ? path.dirname(directory) : name === "linked-package" ? directory : manifest;
        renameSync(target, outside);
        symlinkSync(outside, target);
      }
      if (name === "linked-modules") symlinkSync(scratch, path.join(root, ".git", "modules"));
      if (name === "nested-git") mkdirSync(path.join(directory, "src", ".git"));
      if (name === "existing-git") writeFileSync(git, "gitdir: missing\n");
      if (name === "other-checkout") sh(["git", "clone", "-q", acme(repo), "packages/elsewhere"], root);
      if (name === "metadata") mkdirSync(path.join(root, ".git", "modules", "packages", packageName), { recursive: true });
      if (name === "local-config") sh(["git", "config", "--local", "submodule.packages/@tools/local.url", acme("another")], root);
      if (name === "index-lock") writeFileSync(path.join(root, ".git", "index.lock"), "busy");
      if (name === "index") sh(["git", "add", "packages/@tools/local/package.json"], root);
      if (name === "registered" || name === "indexed-registration") {
        sh(["git", "config", "-f", ".gitmodules", "submodule.other.path", "packages/@tools/local"], root);
        sh(["git", "config", "-f", ".gitmodules", "submodule.other.url", acme("another")], root);
        if (name === "indexed-registration") {
          sh(["git", "add", ".gitmodules"], root);
          writeFileSync(modules, "");
        }
      }
      if (name === "invalid-manifest") writeFileSync(manifest, "{");
      const before = () => ({
        index: sh(["git", "ls-files", "--stage"], root),
        config: readFileSync(path.join(root, ".git", "config")),
        gitmodules: existsSync(modules) ? readFileSync(modules) : "absent",
        manifest: readFileSync(manifest),
        git: existsSync(git) ? readFileSync(git) : "absent",
      });
      const original = before();
      const { exit } = await runJiveIn(root, ["pkg", "load", "acme", repo]);
      expect(errorOf(exit)).toBeInstanceOf(BadPreconditionsError);
      expect(before()).toEqual(original);
    },
    30_000,
  );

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
    expect(packageJsonIn(checkout)).toMatchObject({ version: "0.0.1" });
    expect(sh(["git", "ls-files", "--stage", "--", "packages/decomp-project-image"], root)).toStartWith(`160000 ${head} `);
    // Its git directory moved under the monorepo's, as for every submodule `git submodule add` clones.
    expect(readFileSync(path.join(checkout, ".git"), "utf8").trim()).toBe("gitdir: ../../.git/modules/packages/decomp-project-image");
    expect(gitConfigIn(checkout, "remote.origin.url")).toBe("git@github.com:acme/decomp-project-image");
    expect(gitConfigIn(checkout, "commit.gpgSign")).toBe("true");
  }, 30_000);

  test("init replaces legacy SSH commands using each repository's GitHub owner, even with a stale environment selection", async () => {
    const root = monorepo({ name: "two-organizations", submodules: [{ url: acme("aoe2-in-browser"), path: "packages/game" }] });
    const game = path.join(root, "packages", "game");
    const gameUrl = "https://github.com/games-owner/aoe2-in-browser";
    sh(["git", "config", "-f", ".gitmodules", "submodule.packages/game.url", gameUrl], root);
    sh(["git", "remote", "set-url", "origin", gameUrl], game);
    sh(["git", "config", "--local", "core.sshCommand", "/old/bin/jive-ssh"], root);
    sh(["git", "config", "--local", "core.sshCommand", "JIVE_SSH_ORGANIZATION=studio /old/bin/jive-ssh"], game);
    const { person } = prompting({ terminal: false });
    process.env["JIVE_SSH_ORGANIZATION"] = "unrelated";
    try {
      const { owners, keys } = succeeded(await runJiveIn(root, ["init"], person));
      expect(new Set(owners)).toEqual(new Set(["acme", "games-owner"]));
      expect(new Set(keys)).toEqual(new Set(["studio", "games"]));
    } finally {
      delete process.env["JIVE_SSH_ORGANIZATION"];
    }
    for (const [repo, org] of [
      [root, "studio"],
      [game, "games"],
    ] as const) {
      expect(gitConfigIn(repo, "user.signingKey")).toBe(path.join(scratch, `${org}.pub`));
      expect(gitConfigIn(repo, "core.sshCommand")).toBe(sshCommand(org));
      expect(sh(["git", "config", "--local", "--list"], repo)).not.toContain("jive.organization=");
    }
  }, 30_000);

  test("init refuses an unknown GitHub owner without selecting a key or changing the repository", async () => {
    const root = monorepo({ name: "unknown-owner", submodules: [] });
    sh(["git", "remote", "set-url", "origin", "https://github.com/unclaimed/project"], root);
    const config = sh(["git", "config", "--local", "--list"], root);
    const { exit, owners, keys } = await runJiveIn(root, ["init"]);
    expect(errorOf(exit)).toMatchObject({ _tag: "BadPreconditionsError", cause: "None of your Jive organizations declares this Git host owner." });
    expect(owners).toEqual(["unclaimed"]);
    expect(keys).toEqual([]);
    expect(sh(["git", "config", "--local", "--list"], root)).toBe(config);
  });

  test("pkg load stops before cloning or staging when the GitHub owner has no match", async () => {
    const root = monorepo({ name: "unclaimed-load", submodules: [] });
    const { exit, owners, keys } = await runJiveIn(root, ["pkg", "load", "unclaimed", "project"]);
    expect(errorOf(exit)).toMatchObject({ _tag: "BadPreconditionsError", cause: "None of your Jive organizations declares this Git host owner." });
    expect(owners).toEqual(["unclaimed"]);
    expect(keys).toEqual([]);
    expect(existsSync(path.join(root, ".gitmodules"))).toBe(false);
    expect(status(root)).toBe("");
  });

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
    const globalConfigPath = path.join(scratch, "gitconfig");
    const globalConfig = readFileSync(globalConfigPath, "utf8");
    const head = sh(["git", "rev-parse", "HEAD"], root);
    const submoduleHead = sh(["git", "rev-parse", "HEAD"], submodule);
    const { asked, person } = prompting({ terminal: false });

    for (const identity of [
      { name: "Zoë Profile", email: "zoe+first@example.com" },
      { name: "-Updated Profile", email: "zoe+updated@example.com" },
    ]) {
      const { logs } = succeeded(await runJiveIn(root, ["init"], { ...person, maybeProfileIdentity: e.Option.some(identity) }));
      expect(logs.filter((line) => line.includes("the Git identity from your Jive Account Profile"))).toHaveLength(1);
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
    const { asked, person } = prompting({ terminal: false });
    succeeded(await runJiveIn(root, ["init"], { ...person, maybeProfileIdentity: e.Option.some(identity) }));
    expect(asked).toEqual([]);
    expect(gitConfigIn(root, "user.name")).toBe(identity.name);
    expect(gitConfigIn(root, "user.email")).toBe(identity.email);
  }, 30_000);

  test("init in a folder in no repository makes it a repository on main, asks for its git identity and configures it, writing no file", async () => {
    const folder = path.join(scratch, "monorepos", "fresh");
    mkdirSync(folder, { recursive: true });
    const { asked, person } = prompting({ terminal: true });
    const { owners, keys, logs } = succeeded(await runJiveIn(folder, ["init"], person));
    expect(logs).toContain(`Set the Git author only in ${folder}. Add a GitHub origin and run jive init to configure signing and SSH.`);
    expect(logs.join("\n")).not.toContain("Configured organization signing");
    expect(owners).toEqual([]);
    expect(keys).toEqual([]);
    expect(asked).toEqual(["Name:", "Email:"]);
    expect(gitConfigIn(folder, "user.name")).toBe("Łukasz O'Brien-Müller");
    expect(gitConfigIn(folder, "user.email")).toBe("lukasz@example.com");
    expect(sh(["git", "rev-parse", "--show-toplevel"], folder)).toBe(folder);
    expect(sh(["git", "symbolic-ref", "HEAD"], folder)).toBe("refs/heads/main");
    expect(status(folder)).toBe("");
    expect(sh(["git", "config", "--local", "--list"], folder)).not.toMatch(/^(?:gpg\.|commit\.gpgsign|user\.signingkey|core\.sshcommand|jive\.organization)/im);
  }, 30_000);

  test("init in a repository with no git identity asks for one and writes it into the root and every submodule", async () => {
    const root = monorepoWith("none", { name: "no-identity", submodules: [{ url: acme("aoe2-in-browser"), path: "packages/aoe2-in-browser" }] });
    const { asked, person } = prompting({ terminal: true });
    succeeded(await runJiveIn(root, ["init"], person));
    expect(asked).toEqual(["Name:", "Email:"]);
    for (const repository of [root, path.join(root, "packages", "aoe2-in-browser")]) {
      expect(gitConfigIn(repository, "user.name")).toBe("Łukasz O'Brien-Müller");
      expect(gitConfigIn(repository, "user.email")).toBe("lukasz@example.com");
      expect(gitConfigIn(repository, "gpg.format")).toBe("ssh");
    }
  }, 30_000);

  test("init with no git identity and no terminal to ask fails before changing anything, saying to run jive init in a terminal", async () => {
    const root = monorepoWith("none", { name: "no-identity-no-terminal", submodules: [] });
    const { exit } = await runJiveIn(root, ["init"], prompting({ terminal: false }).person);
    expect(errorOf(exit)).toEqual(
      new BadPreconditionsError({
        cause: `${root} has no git identity: its own git config sets no user.name and user.email, and there is no terminal to ask for one`,
        fix: `Run \`jive init\` in ${root} in a terminal: it asks for the name and email this workspace's commits carry`,
      }),
    );
    expect(Bun.spawnSync(["git", "config", "--local", "--get", "gpg.format"], { cwd: root, env: currentEnvironment() }).exitCode).toBe(1);
  }, 30_000);

  test("init refuses a name or email git couldn't put in a commit, changing nothing", async () => {
    const root = monorepoWith("none", { name: "bad-identity", submodules: [] });
    const { exit } = await runJiveIn(root, ["init"], prompting({ terminal: true }, { name: "Zoë", email: "not an email" }).person);
    expect(errorOf(exit)).toEqual(new BadArgumentError({ argument: "git identity", reason: "a git email has an @ and holds no spaces, <, > or line break" }));
    expect(Bun.spawnSync(["git", "config", "--local", "--get", "user.name"], { cwd: root, env: currentEnvironment() }).exitCode).toBe(1);
  }, 30_000);

  test("load refuses in a workspace whose root has no git identity, saying to run jive init", async () => {
    const root = monorepoWith("none", { name: "load-no-identity", submodules: [] });
    const { exit } = await runJiveIn(root, ["load", "acme", "decomp-project-image"]);
    expect(errorOf(exit)).toEqual(
      new BadPreconditionsError({
        cause: `${root} has no git identity: its own git config sets no user.name and user.email`,
        fix: `Run \`jive init\` in ${root} in a terminal: it asks for the name and email this workspace's commits carry`,
      }),
    );
    expect(existsSync(path.join(root, "packages", "decomp-project-image"))).toBe(false);
  }, 30_000);

  test("load refuses a checkout of the repo that isn't at packages/<package name>, naming where it belongs", async () => {
    const root = monorepo({ name: "misplaced", submodules: [] });
    sh(["git", "clone", "-q", acme("server-repo"), path.join(root, "packages", "server")], root);
    const error = errorOf((await runJiveIn(root, ["load", "acme", "server-repo"])).exit);
    expect(error instanceof BadPreconditionsError && error.cause).toBe(
      "acme/server-repo is at packages/server, but jive keeps the package @jive-sh/server at packages/@jive-sh/server",
    );
  }, 30_000);
});
