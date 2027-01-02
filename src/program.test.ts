import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, currentEnvironment, OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

  test("unload protects the package and its untracked files", async () => {
    expect(errorOf((await runJive(["pkg", "unload", "acme", "widget", "extra"])).exit)).toBeInstanceOf(BadArgumentError);
    expect(existsSync(widget())).toBe(true);
    expect(errorOf((await runJive(["pkg", "unload", "acme", "widget"])).exit)).toBeInstanceOf(BadPreconditionsError);
    expect(readFileSync(path.join(widget(), "ran-here.txt"), "utf8").trim()).toBe(widget());
    expect(readFileSync(path.join(workspace, ".gitmodules"), "utf8")).toContain("acme/widget");
    expect(existsSync(path.join(widget(), ".git"))).toBe(true);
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
  });

  test("a locked Git index and then a new edit both stop unload before unlinking the dependent", async () => {
    const root = monorepo({
      name: "unload-preflight",
      submodules: [
        { url: acme("inner"), path: "packages/@acme/inner" },
        { url: acme("decomp-project-image"), path: "packages/decomp-project-image" },
      ],
    });
    const checkout = path.join(root, "packages", "decomp-project-image");
    const link = path.join(root, "packages", "@acme", "inner", "node_modules", "decomp-project-image");
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(checkout, link, "dir");
    const lock = path.join(root, ".git", "index.lock");
    writeFileSync(lock, "busy");
    const refused = async () => {
      const outcome = await runJiveIn(root, ["pkg", "unload", "acme", "decomp-project-image"]);
      expect(errorOf(outcome.exit)).toBeInstanceOf(BadPreconditionsError);
      expect(outcome.stderr).not.toContain("bun install");
      expect(readlinkSync(link)).toBe(checkout);
      expect(packageJsonIn(link)).toMatchObject({ name: "decomp-project-image" });
    };
    await refused();
    expect(readFileSync(lock, "utf8")).toBe("busy");
    rmSync(lock);
    const edit = path.join(checkout, "work.txt");
    writeFileSync(edit, "new work");
    await refused();
    expect(readFileSync(edit, "utf8")).toBe("new work");
  }, 30_000);

  test("fresh load preserves both staged entries on unload, then a clean committed checkout unloads", async () => {
    const root = monorepo({ name: "fresh-unload", submodules: [] });
    const name = "decomp-project-image";
    const relative = "packages/" + name;
    const checkout = path.join(root, relative);
    await loaded(root, name);
    const staged = () => sh(["git", "diff", "--cached", "--binary"], root);
    const before = staged();
    expect(sh(["git", "diff", "--cached", "--name-only"], root)).toBe(`.gitmodules\n${relative}`);
    const unload = ["pkg", "unload", "acme", name];
    const error = errorOf((await runJiveIn(root, unload)).exit);
    expect(error).toBeInstanceOf(BadPreconditionsError);
    expect(error instanceof BadPreconditionsError && error.cause).toContain(`staged: .gitmodules, ${relative}`);
    expect(error instanceof BadPreconditionsError && error.fix).toContain(`git diff --cached -- .gitmodules ${relative}`);
    expect(staged()).toBe(before);
    expect(packageJsonIn(checkout)).toMatchObject({ name });

    sh(["git", "commit", "-qm", "record load"], root);
    expect(status(checkout)).toBe("");
    succeeded(await runJiveIn(root, unload));
    expect(existsSync(checkout)).toBe(false);
    expect(sh(["git", "ls-files", "--", relative], root)).toBe("");
  }, 30_000);

  test("unload keeps ignored node_modules generated by a local dependency after load and commit", async () => {
    const name = "local-install";
    const source = path.join(scratch, "sources", name);
    const dependency = path.join(source, "fixture");
    mkdirSync(dependency, { recursive: true });
    writeFileSync(path.join(dependency, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
    writeFileSync(path.join(source, "package.json"), JSON.stringify({ name, version: "1.0.0", dependencies: { fixture: "file:./fixture" } }));
    writeFileSync(path.join(source, ".gitignore"), "node_modules/\nbun.lock\n");
    sh(["git", "init", "-q"], source);
    sh(["git", "add", "."], source);
    sh(["git", "commit", "-qm", name], source);
    sh(["git", "clone", "-q", "--bare", source, path.join(remotes, "acme", name)], scratch);

    const root = monorepo({ name: "generated-unload", submodules: [] });
    await loaded(root, name);
    sh(["git", "commit", "-qm", "record load"], root);
    const checkout = path.join(root, "packages", name);
    const installed = path.join(checkout, "node_modules", "fixture");
    expect(packageJsonIn(installed)).toMatchObject({ name: "fixture" });
    expect(status(checkout)).toBe("");
    expect(sh(["git", "status", "--ignored", "--porcelain"], checkout)).toContain("!! node_modules/");
    const error = errorOf((await runJiveIn(root, ["pkg", "unload", "acme", name])).exit);
    expect(error instanceof BadPreconditionsError && error.cause).toContain("ignored files");
    expect(packageJsonIn(installed)).toMatchObject({ name: "fixture" });
    expect(status(root)).toBe("");
  }, 30_000);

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
    const unload = ["unload", "acme", "decomp-project-image"];
    expect(errorOf((await runJiveIn(inner, unload)).exit)).toBeInstanceOf(BadPreconditionsError);
    const checkout = path.join(inner, "packages", "decomp-project-image");
    expect(readFileSync(path.join(checkout, "ran-here.txt"), "utf8").trim()).toBe(checkout);
    rmSync(path.join(checkout, "ran-here.txt"));
    sh(["git", "-c", "commit.gpgSign=false", "commit", "-qm", "record the package"], inner);
    expect((await runJiveIn(inner, unload)).exit).toEqual(e.Exit.void);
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

  function expectReplacementInstalls(records: Awaited<ReturnType<typeof loopbackRegistry>>["installs"], inner: string, leaf: string) {
    expect(records).toHaveLength(2);
    expect(new Set(records.map(({ preparedAt }) => path.dirname(preparedAt)))).toEqual(new Set([inner, leaf]));
    for (const { args, exitCode } of records) {
      expect(args).toEqual(["install", "--ignore-scripts", "--linker=hoisted"]);
      expect(exitCode).toBe(0);
    }
  }

  test("a second promotion failure rolls the first package back and allows another unload", async () => {
    const { root, app, inner, leaf } = unpublishedWorkspace("unload-later-promotion");
    const name = "decomp-project-image";
    const { registry, host, installs, locked, url } = await loopbackRegistry(name);
    try {
      const consumers = [leaf, inner].map((folder) => {
        const modules = path.join(folder, "node_modules");
        const link = path.join(modules, name);
        const target = path.relative(modules, app);
        mkdirSync(modules);
        symlinkSync(target, link, "dir");
        writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: `@acme/${path.basename(folder)}`, dependencies: { [name]: locked } }));
        writeFileSync(path.join(folder, ".npmrc"), `registry=${url}\n`);
        return { link, target };
      });
      const index = sh(["git", "ls-files", "--stage"], root);
      const modules = readFileSync(path.join(root, ".gitmodules"));
      const promotions: Array<string> = [];
      const files = e.pipe(
        e.Layer.effect(
          e.FileSystem.FileSystem,
          e.Effect.gen(function* () {
            const fs = yield* e.FileSystem.FileSystem;
            return {
              ...fs,
              rename(from: string, to: string) {
                const maybeMatch = e.Array.findFirst(installs, (item) => item.preparedAt === from);
                if (e.Option.isNone(maybeMatch)) return fs.rename(from, to);
                expect(path.basename(from)).toMatch(/^\.jive-prepare-[a-f0-9]{64}-.+$/);
                expect(to).toBe(maybeMatch.value.recovery);
                expect(path.basename(to)).toMatch(/^\.jive-unload-[a-f0-9]{64}-.+$/);
                promotions.push(to);
                if (promotions.length !== 2) return fs.rename(from, to);
                const first = e.Option.getOrThrow(e.Array.head(promotions));
                const live = path.join(path.dirname(first), "node_modules", name);
                expect(lstatSync(live).isDirectory()).toBe(true);
                expect(packageJsonIn(live)).toMatchObject({ name, version: locked });
                expect(lstatSync(path.join(first, "original")).isSymbolicLink()).toBe(true);
                return fs.rename(path.join(root, "absent"), to);
              },
            };
          }),
        ),
        e.Layer.provide(BunServices.layer),
      );
      const args = ["pkg", "unload", "acme", name];
      const attempt = await runJiveIn(root, args, NOBODY, e.Layer.merge(host, files));
      expect(errorOf(attempt.exit)).toBeInstanceOf(BadPreconditionsError);
      expect(promotions).toHaveLength(2);
      expectReplacementInstalls(installs, inner, leaf);
      expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
      expect(readFileSync(path.join(root, ".gitmodules"))).toEqual(modules);
      for (const { link, target } of consumers) {
        expect(readlinkSync(link)).toBe(target);
        expect(realpathSync(link)).toBe(app);
      }
      for (const { preparedAt, recovery } of installs) {
        expect(existsSync(preparedAt)).toBe(false);
        expect(existsSync(recovery)).toBe(false);
      }
      const count = installs.length;
      succeeded(await runJiveIn(root, args, NOBODY, host));
      expectReplacementInstalls(installs.slice(count), inner, leaf);
      expect(existsSync(app)).toBe(false);
      for (const { link } of consumers) expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
      for (const { preparedAt, recovery } of installs) {
        expect(existsSync(preparedAt)).toBe(false);
        expect(existsSync(recovery)).toBe(false);
      }
    } finally {
      await registry.stop(true);
    }
  }, 30_000);

  test("a denied directory link check preserves every dependency before promotion", async () => {
    const { root, app, inner, leaf } = unpublishedWorkspace("unload-restore-denied");
    const name = "decomp-project-image";
    const { registry, host, installs, locked } = await loopbackRegistry(name);
    try {
      // The loopback registry is already in the install environment. Avoid settings links in this case.
      const windows = process.platform === "win32";
      const links = [leaf, inner].map((folder) => {
        const modules = path.join(folder, "node_modules");
        const link = path.join(modules, name);
        mkdirSync(modules);
        symlinkSync(windows || folder === leaf ? app : path.relative(modules, app), link, windows ? "junction" : "dir");
        writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: `@acme/${path.basename(folder)}`, dependencies: { [name]: locked } }));
        return { link, target: readlinkSync(link), ino: lstatSync(link).ino };
      });
      const index = sh(["git", "ls-files", "--stage"], root);
      const gitmodules = readFileSync(path.join(root, ".gitmodules"));
      const changes: Array<string> = [];
      const probes: Array<string> = [];
      // A native Windows runner may already lack permission to create the first directory link.
      const deniedOn = windows ? 1 : 2;
      const files = e.pipe(
        e.Layer.effect(
          e.FileSystem.FileSystem,
          e.Effect.gen(function* () {
            const fs = yield* e.FileSystem.FileSystem;
            return {
              ...fs,
              symlink(target: string, to: string) {
                if (!installs.some(({ preparedAt }) => to === path.join(preparedAt, "restore-check"))) return fs.symlink(target, to);
                expect(realpathSync(path.resolve(path.dirname(to), target))).toBe(realpathSync(app));
                probes.push(to);
                if (probes.length !== deniedOn) return fs.symlink(target, to);
                return e.Effect.fail(
                  e.PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "symlink",
                    pathOrDescriptor: to,
                    description: "Directory symlinks are unavailable",
                  }),
                );
              },
              rename(from: string, to: string) {
                if (links.some(({ link }) => link === from || link === to) || installs.some(({ preparedAt }) => preparedAt === from)) changes.push(to);
                return fs.rename(from, to);
              },
            };
          }),
        ),
        e.Layer.provide(BunServices.layer),
      );
      const attempt = await runJiveIn(root, ["pkg", "unload", "acme", name], NOBODY, e.Layer.merge(host, files));
      const error = errorOf(attempt.exit);
      expect(error).toBeInstanceOf(BadPreconditionsError);
      expect(error instanceof BadPreconditionsError && error.cause).toContain("restore the dependency link");
      expect(error instanceof BadPreconditionsError && error.fix).toContain("symlink permissions");
      expectReplacementInstalls(installs, inner, leaf);
      expect(probes).toHaveLength(deniedOn);
      expect(changes).toEqual([]);
      expect(attempt.logs.join("\n")).not.toContain("unlinked from");
      expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
      expect(readFileSync(path.join(root, ".gitmodules"))).toEqual(gitmodules);
      for (const { link, target, ino } of links) {
        expect(lstatSync(link).ino).toBe(ino);
        expect(readlinkSync(link)).toBe(target);
        expect(realpathSync(link)).toBe(realpathSync(app));
      }
      for (const { preparedAt, recovery } of installs) {
        expect(existsSync(preparedAt)).toBe(false);
        expect(existsSync(recovery)).toBe(false);
      }
    } finally {
      await registry.stop(true);
    }
  }, 30_000);

  const preparationCases = [
    { scenario: "second package rename" },
    { scenario: "second node_modules rename" },
    { scenario: "edited manifest" },
    { scenario: "replaced manifest" },
    { scenario: "unexpected yarn file" },
    { scenario: "generated yarn lock" },
  ];

  for (const { scenario } of preparationCases) {
    test(`pkg unload protects the workspace during preparation (${scenario})`, async () => {
      const { root, app, inner, leaf } = unpublishedWorkspace(`unload-prepare-${scenario.replaceAll(" ", "-")}`);
      const name = "decomp-project-image";
      const generated = scenario === "generated yarn lock";
      const packageRename = scenario === "second package rename";
      const renameFailure = packageRename || scenario === "second node_modules rename";
      const yarnLocks: Array<string> = [];
      const edits = new Map<string, { contents: string; ino: number }>();
      const afterInstall = (cwd: string) => {
        if (generated) {
          yarnLocks.push(readFileSync(path.join(cwd, "yarn.lock"), "utf8"));
          return;
        }
        if (renameFailure || edits.size > 0) return;
        const yarn = scenario === "unexpected yarn file";
        const file = path.join(cwd, yarn ? "yarn.lock" : "package.json");
        if (yarn) {
          writeFileSync(file, "keep my changes\n", { flag: "wx" });
        } else {
          const before = readFileSync(file, "utf8");
          const ino = lstatSync(file).ino;
          if (scenario === "replaced manifest") {
            const next = path.join(cwd, "user-manifest");
            writeFileSync(next, before, { flag: "wx" });
            renameSync(next, file);
          } else {
            const edited = before.replace('"private"', '"privatE"');
            expect(edited).not.toBe(before);
            writeFileSync(file, edited);
          }
          expect(lstatSync(file).ino === ino).toBe(scenario === "edited manifest");
        }
        edits.set(file, { contents: readFileSync(file, "utf8"), ino: lstatSync(file).ino });
      };
      const { registry, host, installs, locked, url, requests, tarball } = await loopbackRegistry(name, false, e.Option.some(afterInstall));
      try {
        const npmrc = `registry=${url}\n`;
        const bunfig = generated ? '[install.lockfile]\nprint = "yarn"\n' : "# fixture only\n";
        const userYarn = "# Existing user lockfile\n";
        const consumers = [leaf, inner].map((folder) => {
          const modules = path.join(folder, "node_modules");
          const link = path.join(modules, name);
          const target = path.relative(modules, app);
          const manifest = JSON.stringify({ name: `@acme/${path.basename(folder)}`, dependencies: { [name]: locked } });
          const lock = JSON.stringify({ lockfileVersion: 1, workspaces: { "": {} }, packages: {} });
          mkdirSync(modules);
          symlinkSync(target, link, "dir");
          writeFileSync(path.join(modules, "keep"), "user data");
          writeFileSync(path.join(folder, "package.json"), manifest);
          writeFileSync(path.join(folder, "bun.lock"), lock);
          writeFileSync(path.join(folder, ".npmrc"), npmrc);
          writeFileSync(path.join(folder, "bunfig.toml"), bunfig);
          if (generated) writeFileSync(path.join(folder, "yarn.lock"), userYarn);
          return { folder, link, target, manifest, lock };
        });
        const index = sh(["git", "ls-files", "--stage"], root);
        const head = sh(["git", "rev-parse", "HEAD"], app);
        const gitmodules = readFileSync(path.join(root, ".gitmodules"));
        const moves: Array<string> = [];
        const attempts: Array<string> = [];
        const files = e.pipe(
          e.Layer.effect(
            e.FileSystem.FileSystem,
            e.Effect.gen(function* () {
              const fs = yield* e.FileSystem.FileSystem;
              return {
                ...fs,
                rename(from: string, to: string) {
                  if (consumers.some(({ link }) => link === from || link === to)) moves.push(`${from} -> ${to}`);
                  if (
                    renameFailure &&
                    installs.some(({ preparedAt }) => {
                      const modules = path.join(preparedAt, "node_modules");
                      const staged = path.join(preparedAt, "replacement");
                      return packageRename ? from === path.join(modules, name) && to === staged : from === modules && to === path.join(staged, "node_modules");
                    })
                  ) {
                    attempts.push(from);
                    if (attempts.length === 2) return fs.rename(path.join(root, "absent"), to);
                  }
                  return fs.rename(from, to);
                },
              };
            }),
          ),
          e.Layer.provide(BunServices.layer),
        );
        const args = ["pkg", "unload", "acme", name];
        const attempt = await runJiveIn(root, args, NOBODY, e.Layer.merge(host, files));
        const checkInputs = () => {
          expect(requests.filter((request) => request !== tarball(locked) && request !== `/${name}`)).toEqual([]);
          for (const { folder, manifest, lock } of consumers) {
            expect(readFileSync(path.join(folder, "package.json"), "utf8")).toBe(manifest);
            expect(readFileSync(path.join(folder, "bun.lock"), "utf8")).toBe(lock);
            expect(readFileSync(path.join(folder, ".npmrc"), "utf8")).toBe(npmrc);
            expect(readFileSync(path.join(folder, "bunfig.toml"), "utf8")).toBe(bunfig);
            expect(readFileSync(path.join(folder, "node_modules", "keep"), "utf8")).toBe("user data");
            if (generated) expect(readFileSync(path.join(folder, "yarn.lock"), "utf8")).toBe(userYarn);
          }
          for (const [file, { contents, ino }] of edits) {
            expect(lstatSync(file).ino).toBe(ino);
            expect(readFileSync(file, "utf8")).toBe(contents);
          }
        };
        checkInputs();
        if (generated) {
          succeeded(attempt);
          expect(yarnLocks).toHaveLength(2);
          for (const lock of yarnLocks) expect(lock).toContain(name);
          expectReplacementInstalls(installs, inner, leaf);
        } else {
          const error = errorOf(attempt.exit);
          expect(error).toBeInstanceOf(BadPreconditionsError);
          expect(attempt.logs.join("\n")).not.toContain("unlinked from");
          expect(moves).toEqual([]);
          expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
          expect(sh(["git", "rev-parse", "HEAD"], app)).toBe(head);
          expect(readFileSync(path.join(root, ".gitmodules"))).toEqual(gitmodules);
          for (const { link, target } of consumers) {
            expect(readlinkSync(link)).toBe(target);
            expect(realpathSync(link)).toBe(app);
          }
          if (renameFailure) {
            expect(attempts).toHaveLength(2);
            expectReplacementInstalls(installs, inner, leaf);
            expect(existsSync(e.Option.getOrThrow(e.Array.head(installs)).preparedAt)).toBe(false);
          } else {
            expect(edits.size).toBe(1);
            expect(installs.map(({ exitCode }) => exitCode)).toEqual([0]);
            for (const file of edits.keys()) expect(error instanceof BadPreconditionsError && error.cause).toContain(file);
          }
          const retained = e.Option.getOrThrow(e.Array.last(installs)).preparedAt;
          expect(path.basename(retained)).toMatch(/^\.jive-prepare-/);
          const packageFolder = packageRename ? path.join(retained, "node_modules", name) : path.join(retained, "replacement");
          const saved = path.join(renameFailure ? packageFolder : retained, "package.json");
          const before = readFileSync(saved);
          for (const { recovery } of installs) expect(existsSync(recovery)).toBe(false);
          for (const setting of [".npmrc", "bunfig.toml"]) {
            expect(e.Option.fromUndefinedOr(lstatSync(path.join(retained, setting), { throwIfNoEntry: false }))).toEqual(e.Option.none());
          }
          const count = installs.length;
          const retry = await runJiveIn(root, args, NOBODY, host);
          succeeded(retry);
          expectReplacementInstalls(installs.slice(count), inner, leaf);
          expect(readFileSync(saved)).toEqual(before);
          checkInputs();
        }
        expect(existsSync(app)).toBe(false);
        for (const { link } of consumers) expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
        for (const { preparedAt, recovery } of installs.slice(-2)) {
          expect(existsSync(preparedAt)).toBe(false);
          expect(existsSync(recovery)).toBe(false);
        }
      } finally {
        await registry.stop(true);
      }
    }, 30_000);
  }

  async function loopbackRegistry(name: string, withTransitive = false, maybeAfterInstall: e.Option.Option<(cwd: string) => void> = e.Option.none()) {
    const locked = "1.0.0";
    const newer = "1.1.0";
    const child = "jive-test-transitive";
    const names = withTransitive ? [name, child] : [name];
    const tarball = (version: string, pkg = name) => `/${pkg}/-/${pkg}-${version}.tgz`;
    const archives = new Map<string, Uint8Array<ArrayBuffer>>();
    const dependencies = (pkg: string) => (withTransitive && pkg === name ? { [child]: "^1.0.0" } : {});
    for (const pkg of names) {
      for (const version of [locked, newer]) {
        const source = withTransitive && pkg === name ? `require("${child}")` : JSON.stringify(version);
        const archive = new Bun.Archive(
          {
            "package/package.json": JSON.stringify({ name: pkg, version, main: "index.js", dependencies: dependencies(pkg) }),
            "package/index.js": `module.exports = ${source};`,
          },
          { compress: "gzip" },
        );
        archives.set(tarball(version, pkg), new Uint8Array(await archive.bytes()));
      }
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
        const pkg = pathname.slice(1);
        if (names.includes(pkg)) {
          const versions = Object.fromEntries(
            available.map((version) => {
              const bytes = e.Option.getOrThrow(e.Option.fromUndefinedOr(archives.get(tarball(version, pkg))));
              const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(bytes).digest("base64")}`;
              return [version, { name: pkg, version, dependencies: dependencies(pkg), dist: { tarball: origin + tarball(version, pkg), integrity } }];
            }),
          );
          return Response.json({ name: pkg, versions, "dist-tags": { latest: e.Option.getOrThrow(e.Array.last(available)) } });
        }
        const maybeArchive = e.Option.fromUndefinedOr(archives.get(pathname));
        return e.Option.isSome(maybeArchive) ? new Response(maybeArchive.value) : new Response("unpublished", { status: 404 });
      },
    });
    const url = `http://127.0.0.1:${e.Option.getOrThrow(e.Option.fromUndefinedOr(registry.port))}/`;
    const homeDirectory = mkdtempSync(path.join(scratch, "registry-home-"));
    const env = {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: homeDirectory,
      BUN_INSTALL: path.join(homeDirectory, "bun"),
      BUN_INSTALL_CACHE_DIR: path.join(homeDirectory, "cache"),
      BUN_CONFIG_REGISTRY: url,
      NPM_CONFIG_REGISTRY: url,
    };
    const installs: Array<{
      args: ReadonlyArray<string>;
      readonly preparedAt: string;
      readonly recovery: string;
      readonly cwd: string;
      exitCode: number;
      settings: ReadonlyArray<string>;
    }> = [];
    const host = e.pipe(
      e.Layer.effect(
        OSPlatform,
        e.Effect.gen(function* () {
          const real = yield* OSPlatform;
          return Object.assign(Object.create(real), {
            *spawnProcess(input: SpawnProcessInput) {
              if (input.command !== "bun") return yield* real.spawnProcess(input);
              const cwd = e.Option.getOrThrow(input.maybeCwd);
              const settings = [".npmrc", "bunfig.toml"]
                .map((file) => path.join(cwd, file))
                .filter((file) => existsSync(file) && lstatSync(file).isSymbolicLink())
                .map((file) => readlinkSync(file));
              const result = yield* real.spawnProcess({ ...input, maybeEnv: e.Option.some(env) });
              const basename = path.basename(cwd);
              const recovery = path.join(path.dirname(cwd), basename.replace(/^\.jive-prepare-/, ".jive-unload-"));
              installs.push({
                args: input.args,
                preparedAt: cwd,
                recovery,
                // Existing rollback checks follow the stage. Keep the actual Bun invocation path separately.
                get cwd() {
                  return recovery !== cwd && !existsSync(cwd) && existsSync(recovery) ? recovery : cwd;
                },
                exitCode: result.exitCode,
                settings,
              });
              if (result.exitCode === 0 && e.Option.contains(e.Array.head(input.args), "install") && e.Option.isSome(maybeAfterInstall)) {
                maybeAfterInstall.value(cwd);
              }
              return result;
            },
          });
        }),
      ),
      e.Layer.provide(scratchHost),
    );
    return { registry, url, env, requests, locked, newer, available, tarball, installs, host, child };
  }

  for (const scenario of ["unpublished", "later failure", "prepared sibling", "occupied backup", "swap failure", "available", "locked transitive import"]) {
    test(`pkg unload restores registry copies only when every dependent can install them (${scenario})`, async () => {
      const { root, app, inner, leaf } = unpublishedWorkspace(`unload-${scenario.replaceAll(" ", "-")}`);
      const name = "decomp-project-image";
      const transitive = scenario === "locked transitive import";
      const { registry, url, env, requests, locked, newer, available, tarball, installs, host, child } = await loopbackRegistry(name, transitive);
      try {
        const marker = path.join(root, "sibling-hook");
        const scripts = { postinstall: `echo ran >> ${shellQuote(marker)}` };
        const missing = "2.0.0-unpublished.73";
        const sibling = "@acme/aoe2-in-browser";
        const pin = transitive ? "^1.0.0" : locked;
        const secondPin = scenario === "unpublished" || scenario === "later failure" || scenario === "prepared sibling" ? missing : pin;
        const manifests = [
          {
            folder: leaf,
            manifest: { name: sibling, version: missing, main: "index.js", scripts, dependencies: { [name]: scenario === "unpublished" ? missing : pin } },
          },
          {
            folder: inner,
            manifest: { name: "@acme/inner", scripts, dependencies: { [name]: secondPin, [sibling]: missing } },
          },
        ];
        const link = (folder: string) => path.join(folder, "node_modules", name);
        const npmrc = `registry=${url}\n//example.invalid/:_authToken=fixture-only\n`;
        const bunfig = `[install.scopes]\n"@private" = { url = "http://127.0.0.1:1/", token = "fixture-only" }\n`;
        const locks = new Map<string, string>();
        for (const { folder, manifest } of manifests) {
          writeFileSync(path.join(folder, ".npmrc"), npmrc);
          writeFileSync(path.join(folder, "bunfig.toml"), bunfig);
          const lock = path.join(folder, "bun.lock");
          if (transitive) {
            // Lock both ranges before another workspace dependency is added and newer releases appear.
            writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: manifest.name, dependencies: { [name]: pin } }));
            const seed = Bun.spawn([process.execPath, "install", "--lockfile-only", "--ignore-scripts"], {
              cwd: folder,
              env: { ...env, BUN_INSTALL_CACHE_DIR: path.join(root, "seed-cache") },
              stderr: "inherit",
            });
            expect(await seed.exited).toBe(0);
            expect(readFileSync(lock, "utf8")).toContain(`${child}@${locked}`);
          } else {
            writeFileSync(lock, JSON.stringify({ lockfileVersion: 1, workspaces: { "": {} }, packages: {} }));
          }
          locks.set(folder, readFileSync(lock, "utf8"));
          writeFileSync(path.join(folder, "package.json"), JSON.stringify(manifest));
          mkdirSync(path.dirname(link(folder)), { recursive: true });
          symlinkSync(path.relative(path.dirname(link(folder)), app), link(folder), "dir");
          writeFileSync(path.join(folder, "node_modules", "keep"), "user data");
        }
        if (transitive) {
          available.push(newer);
          requests.length = 0;
        }
        const other = path.join(inner, "node_modules", sibling);
        mkdirSync(path.dirname(other), { recursive: true });
        symlinkSync(path.relative(path.dirname(other), leaf), other, "dir");
        const modules = readFileSync(path.join(root, ".gitmodules"));
        const index = sh(["git", "ls-files", "--stage"], root);
        const checkout = sh(["git", "rev-parse", "HEAD"], app);
        let refusedSwap = false;
        const files = e.pipe(
          e.Layer.effect(
            e.FileSystem.FileSystem,
            e.Effect.gen(function* () {
              const fs = yield* e.FileSystem.FileSystem;
              return {
                ...fs,
                rename(from: string, to: string) {
                  if (scenario === "swap failure" && to === link(inner) && !refusedSwap) {
                    refusedSwap = true;
                    return fs.rename(path.join(root, "absent"), to);
                  }
                  return fs.rename(from, to);
                },
              };
            }),
          ),
          e.Layer.provide(BunServices.layer),
        );
        const interference = scenario === "occupied backup" || scenario === "prepared sibling";
        const stageEntry = scenario === "occupied backup" ? "original" : "keep";
        const plan = e.pipe(
          e.Layer.effect(
            OSPlatform,
            e.Effect.gen(function* () {
              const real = yield* OSPlatform;
              return Object.assign(Object.create(real), {
                *spawnProcess(input: SpawnProcessInput) {
                  if (interference && input.command === "bun" && installs.length === 1) {
                    const first = e.Option.getOrThrow(e.Array.head(installs));
                    writeFileSync(path.join(first.cwd, stageEntry), "user data", { flag: "wx" });
                  }
                  return yield* real.spawnProcess(input);
                },
              });
            }),
          ),
          e.Layer.provide(host),
        );
        const outcome = await runJiveIn(root, ["pkg", "unload", "acme", name], NOBODY, e.Layer.merge(plan, files));
        expect(refusedSwap).toBe(scenario === "swap failure");
        const exits = installs.map(({ exitCode }) => exitCode);
        if (interference) {
          expect(installs).toHaveLength(2);
          expect(e.Option.getOrThrow(e.Array.head(exits))).toBe(0);
          expect(e.Option.getOrThrow(e.Array.last(exits)) === 0).toBe(scenario === "occupied backup");
        }
        for (const { cwd, settings } of installs) {
          expect([leaf, inner]).toContain(path.dirname(cwd));
          expect(settings).toEqual([path.join("..", ".npmrc"), path.join("..", "bunfig.toml")]);
          if (interference && cwd === e.Option.getOrThrow(e.Array.head(installs)).cwd) {
            expect(readFileSync(path.join(cwd, stageEntry), "utf8")).toBe("user data");
            expect(packageJsonIn(path.join(cwd, "replacement"))).toMatchObject({ name, version: locked });
          } else expect(existsSync(cwd)).toBe(false);
        }
        if (scenario === "available" || transitive) {
          succeeded(outcome);
          expect(exits).toEqual([0, 0]);
          expect(existsSync(app)).toBe(false);
          if (transitive) expect(requests).toContain(tarball(locked, child));
          expect(readFileSync(path.join(root, ".gitmodules"), "utf8")).not.toContain(name);
          expect(sh(["git", "ls-files", "--stage"], root)).not.toContain(name);
          for (const { folder } of manifests) {
            expect(packageJsonIn(link(folder))).toMatchObject({ name, version: locked });
            const consumer = Bun.spawn([process.execPath, "-e", `console.log(require("${name}"))`], { cwd: folder, env, stdout: "pipe" });
            expect(await consumer.exited).toBe(0);
            expect((await new Response(consumer.stdout).text()).trim()).toBe(locked);
          }
        } else {
          expect(errorOf(outcome.exit)).toBeInstanceOf(BadPreconditionsError);
          expect(requests).toContain(`/${name}`);
          expect(sh(["git", "rev-parse", "HEAD"], app)).toBe(checkout);
          expect(readFileSync(path.join(root, ".gitmodules"))).toEqual(modules);
          expect(sh(["git", "ls-files", "--stage"], root)).toBe(index);
          for (const { folder } of manifests) {
            expect(existsSync(link(folder))).toBe(true);
            expect(readlinkSync(link(folder))).toBe(path.relative(path.dirname(link(folder)), app));
            expect(realpathSync(link(folder))).toBe(app);
          }
          if (scenario === "swap failure") expect(exits).toEqual([0, 0]);
          if (scenario === "later failure") {
            expect(e.Option.getOrThrow(e.Array.head(exits))).toBe(0);
            expect(exits).toHaveLength(2);
            expect(e.Option.getOrThrow(e.Array.last(exits))).not.toBe(0);
            expect(requests).toContain(tarball(locked));
          }
        }
        const allowed = [tarball(locked), `/${name}`];
        if (transitive) allowed.push(tarball(locked, child), `/${child}`);
        expect(requests.filter((request) => !allowed.includes(request))).toEqual([]);
        expect(realpathSync(other)).toBe(leaf);
        expect(existsSync(marker)).toBe(false);
        for (const { folder, manifest } of manifests) {
          expect(readFileSync(path.join(folder, "node_modules", "keep"), "utf8")).toBe("user data");
          expect(readFileSync(path.join(folder, "package.json"), "utf8")).toBe(JSON.stringify(manifest));
          expect(readFileSync(path.join(folder, "bun.lock"), "utf8")).toBe(e.Option.getOrThrow(e.Option.fromUndefinedOr(locks.get(folder))));
          expect(readFileSync(path.join(folder, ".npmrc"), "utf8")).toBe(npmrc);
          expect(readFileSync(path.join(folder, "bunfig.toml"), "utf8")).toBe(bunfig);
        }
      } finally {
        await registry.stop(true);
      }
    }, 30_000);
  }

  for (const { change } of [
    { change: "none" },
    { change: "edited file" },
    { change: "new entry" },
    { change: "missing checkout" },
    { change: "delayed occupant" },
    { change: "moved destination" },
    { change: "cleanup sibling" },
    { change: "after backup removal" },
  ]) {
    test(`pkg unload rolls back a late Git refusal (concurrent change: ${change})`, async () => {
      const { root, app, inner, leaf } = unpublishedWorkspace(`unload-git-${change.replaceAll(" ", "-")}`);
      const name = "decomp-project-image";
      const relative = path.relative(root, app);
      const { registry, host, installs, requests, locked, url, tarball, env } = await loopbackRegistry(name);
      try {
        const sibling = "@acme/aoe2-in-browser";
        const consumers = [
          { folder: leaf, packageName: sibling },
          { folder: inner, packageName: "@acme/inner" },
        ].map(({ folder, packageName }) => {
          const modules = path.join(folder, "node_modules");
          const link = path.join(modules, name);
          mkdirSync(modules);
          symlinkSync(path.relative(modules, app), link, "dir");
          writeFileSync(path.join(modules, "keep"), "user data");
          writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: packageName, dependencies: { [name]: locked } }));
          writeFileSync(path.join(folder, "bun.lock"), JSON.stringify({ lockfileVersion: 1, workspaces: { "": {} }, packages: {} }));
          writeFileSync(path.join(folder, ".npmrc"), `registry=${url}\n`);
          return { folder, modules, link };
        });
        const other = path.join(inner, "node_modules", sibling);
        mkdirSync(path.dirname(other), { recursive: true });
        symlinkSync(path.relative(path.dirname(other), leaf), other, "dir");
        const gitDirectory = sh(["git", "rev-parse", "--absolute-git-dir"], app);
        const file = (location: string) => (existsSync(location) ? e.Option.some(readFileSync(location, "utf8")) : e.Option.none<string>());
        const snapshot = () => ({
          checkout: sh(["git", "rev-parse", "HEAD"], app),
          manifest: file(path.join(app, "package.json")),
          gitFile: file(path.join(app, ".git")),
          gitHead: file(path.join(gitDirectory, "HEAD")),
          gitConfig: file(path.join(gitDirectory, "config")),
          registered: file(path.join(root, ".git/config")),
          gitmodules: file(path.join(root, ".gitmodules")),
          index: sh(["git", "ls-files", "--stage"], root),
          sibling: realpathSync(other),
          notes: file(path.join(root, "README.md")),
          dependents: consumers.map(({ folder, modules, link }) => ({
            target: existsSync(link) && realpathSync(link) === app ? e.Option.some(readlinkSync(link)) : e.Option.none<string>(),
            resolved: existsSync(link) ? e.Option.some(realpathSync(link)) : e.Option.none<string>(),
            content: file(path.join(link, "package.json")),
            manifest: file(path.join(folder, "package.json")),
            lock: file(path.join(folder, "bun.lock")),
            registry: file(path.join(folder, ".npmrc")),
            unrelated: file(path.join(modules, "keep")),
          })),
        });
        expect(status(app)).toBe("");
        const before = snapshot();
        const invalidIndex = path.join(scratch, `bad-index-${change}`);
        writeFileSync(invalidIndex, "invalid index");
        const changed = path.join(inner, "node_modules", name);
        const saved = path.join(root, "saved");
        const refusals: Array<string> = [];
        // Give only the actual removal process an invalid index. Discovery and preflight use the real scratch index.
        const platform = e.pipe(
          e.Layer.effect(
            OSPlatform,
            e.Effect.gen(function* () {
              const real = yield* OSPlatform;
              return Object.assign(Object.create(real), {
                *spawnProcess(input: SpawnProcessInput) {
                  const { args } = input;
                  const remove = e.Equal.equals(args, ["rm", "--", relative]);
                  if (input.command !== "git" || !remove || !e.Option.contains(input.maybeCwd, root)) {
                    return yield* real.spawnProcess(input);
                  }
                  for (const { link } of consumers) {
                    expect(lstatSync(link).isDirectory()).toBe(true);
                    expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
                  }
                  const result = yield* real.spawnProcess({
                    ...input,
                    maybeEnv: e.Option.some({
                      ...env,
                      GIT_CONFIG_NOSYSTEM: "1",
                      GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
                      GIT_INDEX_FILE: invalidIndex,
                    }),
                  });
                  expect(result.exitCode).not.toBe(0);
                  refusals.push(`git ${args.join(" ")} exited with code ${result.exitCode}`);
                  if (change === "missing checkout") renameSync(app, saved);
                  if (change === "new entry") {
                    renameSync(changed, saved);
                    mkdirSync(changed);
                  }
                  if (change === "edited file" || change === "new entry") writeFileSync(path.join(changed, "index.js"), "user edit");
                  return result;
                },
              });
            }),
          ),
          e.Layer.provide(host),
        );
        const args = ["pkg", "unload", "acme", name];
        const injected: Array<string> = [];
        const restoredLinks: Array<string> = [];
        const files = e.pipe(
          e.Layer.effect(
            e.FileSystem.FileSystem,
            e.Effect.gen(function* () {
              const fs = yield* e.FileSystem.FileSystem;
              return {
                ...fs,
                remove(...args: Parameters<typeof fs.remove>) {
                  const [file] = args;
                  const during = change === "cleanup sibling";
                  const after = change === "after backup removal";
                  if ((!during && !after) || refusals.length !== 1 || injected.length !== 0) return fs.remove(...args);
                  const maybeStage = e.Array.findFirst(installs, ({ cwd }) => path.dirname(cwd) === inner && (file === cwd || file.startsWith(cwd + path.sep)));
                  if (e.Option.isNone(maybeStage)) return fs.remove(...args);
                  const stage = maybeStage.value.cwd;
                  const backup = path.join(stage, "original");
                  if (after && file !== backup) return fs.remove(...args);
                  expect(realpathSync(changed)).toBe(app);
                  expect(readlinkSync(backup)).toBe(path.relative(path.dirname(changed), app));
                  const inject = () => {
                    const sibling = path.join(stage, "personal-notes.txt");
                    writeFileSync(sibling, "created after validation", { flag: "wx" });
                    injected.push(sibling);
                  };
                  if (after)
                    return e.pipe(
                      fs.remove(...args),
                      e.Effect.tap(() => e.Effect.sync(inject)),
                    );
                  inject();
                  return fs.remove(...args);
                },
                symlink(...args: Parameters<typeof fs.symlink>) {
                  const link = args[1];
                  const delayed = change === "delayed occupant" || change === "moved destination";
                  if (delayed && refusals.length === 1 && consumers.some((consumer) => consumer.link === link)) {
                    if (restoredLinks.length === 1) {
                      const previous = e.Option.getOrThrow(e.Array.head(restoredLinks));
                      expect(realpathSync(previous)).toBe(app);
                      if (change === "moved destination") renameSync(app, saved);
                      else {
                        renameSync(previous, saved);
                        writeFileSync(previous, "changed while restoring another dependent", { flag: "wx" });
                      }
                    }
                    restoredLinks.push(link);
                  }
                  return fs.symlink(...args);
                },
              };
            }),
          ),
          e.Layer.provide(BunServices.layer),
        );
        const first = await runJiveIn(root, args, NOBODY, e.Layer.merge(platform, files));
        const failure = errorOf(first.exit);
        expect(failure).toBeInstanceOf(BadPreconditionsError);
        expect(first.logs.join("\n")).not.toContain("unlinked from");
        expect(refusals).toHaveLength(1);
        expect(installs.map(({ exitCode }) => exitCode)).toEqual([0, 0]);
        expect(requests).toContain(tarball(locked));
        expect(requests.filter((request) => request !== tarball(locked) && request !== `/${name}`)).toEqual([]);
        if (change === "cleanup sibling" || change === "after backup removal") {
          expect(injected).toHaveLength(1);
          const sibling = e.Option.getOrThrow(e.Array.head(injected));
          const stage = path.dirname(sibling);
          const backup = path.join(stage, "original");

          const preserved = () => {
            expect(readFileSync(sibling, "utf8")).toBe("created after validation");
            if (change === "cleanup sibling") expect(readlinkSync(backup)).toBe(path.relative(path.dirname(changed), app));
            else expect(e.Option.fromUndefinedOr(lstatSync(backup, { throwIfNoEntry: false }))).toEqual(e.Option.none());
            expect(snapshot()).toEqual(before);
            expect(installs.filter(({ cwd }) => existsSync(cwd)).map(({ cwd }) => cwd)).toEqual([stage]);
            for (const file of [".npmrc", "bunfig.toml"]) {
              expect(e.Option.fromUndefinedOr(lstatSync(path.join(stage, file), { throwIfNoEntry: false }))).toEqual(e.Option.none());
            }
          };

          expect(failure instanceof BadPreconditionsError && failure.cause).toBe(e.Option.getOrThrow(e.Array.head(refusals)));
          expect(first.logs.join("\n")).toContain(stage);
          expect(first.logs.join("\n")).toContain(change === "cleanup sibling" ? "Save any new files" : "Save any remaining files");
          preserved();

          for (let attempt = 0; attempt < 2; attempt++) {
            const retry = await runJiveIn(root, args, NOBODY, platform);
            const error = errorOf(retry.exit);
            expect(error).toBeInstanceOf(BadPreconditionsError);
            expect(error instanceof BadPreconditionsError && error.fix).toContain(stage);
            expect(installs).toHaveLength(2);
            expect(refusals).toHaveLength(1);
            preserved();
          }
          return;
        }
        if (change === "moved destination") {
          expect(restoredLinks).toHaveLength(2);
          expect(packageJsonIn(saved)).toMatchObject({ name });
          for (const { cwd } of installs) {
            const backup = path.join(cwd, "original");
            const link = path.join(path.dirname(cwd), "node_modules", name);
            expect(failure instanceof BadPreconditionsError && failure.cause).toContain(backup);
            expect(readlinkSync(backup)).toBe(path.relative(path.dirname(link), app));
            expect(readlinkSync(link)).toBe(readlinkSync(backup));
            expect(packageJsonIn(path.join(cwd, "rollback"))).toMatchObject({ name, version: locked });
          }
          return;
        }
        if (change === "delayed occupant") {
          expect(restoredLinks).toHaveLength(2);
          const earlier = e.Option.getOrThrow(e.Array.head(restoredLinks));
          const later = e.Option.getOrThrow(e.Array.last(restoredLinks));
          const retained = installs.filter(({ cwd }) => existsSync(cwd));
          expect(retained).toHaveLength(1);
          const stage = e.Option.getOrThrow(e.Array.head(retained)).cwd;
          const backup = path.join(stage, "original");
          expect(failure instanceof BadPreconditionsError && failure.cause).toContain(earlier);
          expect(failure instanceof BadPreconditionsError && failure.cause).toContain(backup);
          const preserved = () => {
            expect(readFileSync(earlier, "utf8")).toBe("changed while restoring another dependent");
            expect(readlinkSync(backup)).toBe(path.relative(path.dirname(earlier), app));
            expect(readlinkSync(saved)).toBe(readlinkSync(backup));
            expect(realpathSync(later)).toBe(app);
            expect(packageJsonIn(path.join(stage, "rollback"))).toMatchObject({ name, version: locked });
          };
          preserved();
          for (let attempt = 0; attempt < 2; attempt++) {
            const retry = await runJiveIn(root, args, NOBODY, platform);
            expect(errorOf(retry.exit)).toBeInstanceOf(BadPreconditionsError);
            expect(installs).toHaveLength(2);
            expect(refusals).toHaveLength(1);
            preserved();
          }
          return;
        }
        if (change !== "none") {
          expect(failure instanceof BadPreconditionsError && failure.cause.includes(changed)).toBe(true);
          const preserved = installs.filter(({ cwd }) => existsSync(cwd));
          expect(preserved).toHaveLength(change === "missing checkout" ? 2 : 1);
          for (const { cwd } of preserved) {
            expect(readlinkSync(path.join(cwd, "original"))).toBe(path.relative(path.dirname(changed), app));
            expect(existsSync(path.join(cwd, ".npmrc"))).toBe(false);
          }
          for (const { link } of consumers) {
            if (change === "missing checkout" || link === changed) {
              expect(lstatSync(link).isDirectory()).toBe(true);
            } else {
              expect(realpathSync(link)).toBe(app);
            }
          }
          if (change === "missing checkout") {
            for (const { link } of consumers) expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
          } else {
            expect(readFileSync(path.join(changed, "index.js"), "utf8")).toBe("user edit");
          }
          return;
        }
        expect(failure instanceof BadPreconditionsError && failure.cause).toBe(e.Option.getOrThrow(e.Array.head(refusals)));
        const afterFailure = snapshot();
        writeFileSync(path.join(root, "README.md"), "edited after failure");
        const retry = await runJiveIn(root, args, NOBODY, platform);
        const afterRetry = snapshot();
        expect(errorOf(retry.exit)).toBeInstanceOf(BadPreconditionsError);
        expect(retry.logs.join("\n")).not.toContain("unlinked from");
        expect(refusals).toHaveLength(2);
        expect(installs.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0]);
        for (const { cwd } of installs) expect(existsSync(cwd)).toBe(false);
        const expectedRetry = { ...before, notes: e.Option.some("edited after failure") };
        expect({ afterFailure, afterRetry }).toEqual({ afterFailure: before, afterRetry: expectedRetry });
        const recovered = succeeded(await runJiveIn(root, args, NOBODY, host));
        expect(recovered.logs.join("\n")).toContain("unlinked from");
        expect(existsSync(app)).toBe(false);
        for (const { link } of consumers) expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
        expect(readFileSync(path.join(root, "README.md"), "utf8")).toBe("edited after failure");
      } finally {
        await registry.stop(true);
      }
    }, 30_000);
  }

  for (const change of ["nested symlink", "directory at rollback", "equal-length edit", "occupied link", "late edit", "unexpected sibling", "missing backup"]) {
    test(`pkg unload preserves a concurrent ${change} after Git refuses removal`, async () => {
      const { root, app, inner } = unpublishedWorkspace(`unload-${change.replaceAll(" ", "-")}`);
      const name = "decomp-project-image";
      const { registry, host, installs, locked, url, env } = await loopbackRegistry(name);
      try {
        const modules = path.join(inner, "node_modules");
        const link = path.join(modules, name);
        const target = path.relative(modules, app);
        const saved = path.join(root, "saved");
        const nested = path.join(link, "bin", "tool");
        const stamp = 1_700_000_000;
        const editedFile = "mutable.txt";
        const invalidIndex = path.join(root, "invalid-index");
        mkdirSync(modules);
        symlinkSync(target, link, "dir");
        writeFileSync(path.join(inner, "package.json"), JSON.stringify({ name: "@acme/inner", dependencies: { [name]: locked } }));
        writeFileSync(path.join(inner, ".npmrc"), `registry=${url}\n`);
        writeFileSync(invalidIndex, "invalid index");
        let refusals = 0;
        let changed = false;
        const platform = e.pipe(
          e.Layer.effect(
            OSPlatform,
            e.Effect.gen(function* () {
              const real = yield* OSPlatform;
              return Object.assign(Object.create(real), {
                *spawnProcess(input: SpawnProcessInput) {
                  if (input.command === "bun" && (change === "nested symlink" || change === "equal-length edit")) {
                    const result = yield* real.spawnProcess(input);
                    expect(result.exitCode).toBe(0);
                    const installed = path.join(e.Option.getOrThrow(input.maybeCwd), "node_modules", name);
                    if (change === "equal-length edit") {
                      const file = path.join(installed, editedFile);
                      writeFileSync(file, "original", { flag: "wx" });
                      utimesSync(file, stamp, stamp);
                      return result;
                    }
                    mkdirSync(path.join(installed, "bin"));
                    writeFileSync(path.join(installed, "other.js"), "other implementation");
                    symlinkSync("../index.js", path.join(installed, "bin", "tool"));
                    return result;
                  }
                  if (
                    input.command !== "git" ||
                    !e.Equal.equals(input.args, ["rm", "--", path.relative(root, app)]) ||
                    !e.Option.contains(input.maybeCwd, root)
                  ) {
                    return yield* real.spawnProcess(input);
                  }
                  expect(lstatSync(link).isDirectory()).toBe(true);
                  expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
                  const result = yield* real.spawnProcess({
                    ...input,
                    maybeEnv: e.Option.some({
                      ...env,
                      GIT_CONFIG_NOSYSTEM: "1",
                      GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
                      GIT_INDEX_FILE: invalidIndex,
                    }),
                  });
                  expect(result.exitCode).not.toBe(0);
                  refusals++;
                  if (change === "equal-length edit") {
                    const file = path.join(link, editedFile);
                    const before = lstatSync(file);
                    writeFileSync(file, "modified");
                    utimesSync(file, stamp, stamp);
                    const after = lstatSync(file);
                    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
                    changed = true;
                  }
                  if (change === "nested symlink") {
                    expect(readlinkSync(nested)).toBe("../index.js");
                    renameSync(nested, saved);
                    symlinkSync("../other.js", nested);
                    changed = true;
                  }
                  return result;
                },
              });
            }),
          ),
          e.Layer.provide(host),
        );
        const files = e.pipe(
          e.Layer.effect(
            e.FileSystem.FileSystem,
            e.Effect.gen(function* () {
              const fs = yield* e.FileSystem.FileSystem;
              return {
                ...fs,
                symlink(...args: Parameters<typeof fs.symlink>) {
                  if (refusals === 1 && args[1] === link && !changed) {
                    if (change === "occupied link") {
                      writeFileSync(link, "user file", { flag: "wx" });
                      changed = true;
                    }
                    if (change === "unexpected sibling") {
                      const stage = e.Option.getOrThrow(e.Array.head(installs)).cwd;
                      writeFileSync(path.join(stage, "replacement"), "new sibling", { flag: "wx" });
                      changed = true;
                    }
                    if (change === "late edit") {
                      const stage = e.Option.getOrThrow(e.Array.head(installs)).cwd;
                      writeFileSync(path.join(stage, "rollback", "keep"), "late edit", { flag: "wx" });
                      changed = true;
                    }
                  }
                  return fs.symlink(...args);
                },
                rename(from: string, to: string) {
                  // The inspection has finished, but the rollback move has not happened yet.
                  if ((change === "directory at rollback" || change === "missing backup") && refusals === 1 && from === link && !changed) {
                    renameSync(link, saved);
                    mkdirSync(link);
                    writeFileSync(path.join(link, "keep"), "user data");
                    changed = true;
                  }
                  return fs.rename(from, to);
                },
              };
            }),
          ),
          e.Layer.provide(BunServices.layer),
        );
        const args = ["pkg", "unload", "acme", name];
        const outcome = await runJiveIn(root, args, NOBODY, e.Layer.merge(platform, files));
        expect(refusals).toBe(1);
        expect(changed).toBe(true);
        expect(installs).toHaveLength(1);
        const stage = e.Option.getOrThrow(e.Array.head(installs)).cwd;
        const original = path.join(stage, "original");
        const parked = path.join(stage, "rollback");
        const savedLink = change === "missing backup" ? path.join(root, "saved-original") : original;
        if (change === "missing backup") renameSync(original, savedLink);
        const preserved = () => {
          if (change === "nested symlink") {
            expect(lstatSync(link).isDirectory()).toBe(true);
            expect(readlinkSync(nested)).toBe("../other.js");
            expect(readFileSync(nested, "utf8")).toBe("other implementation");
            expect(readlinkSync(saved)).toBe("../index.js");
          } else if (change === "directory at rollback" || change === "missing backup") {
            expect(e.Option.fromUndefinedOr(lstatSync(link, { throwIfNoEntry: false }))).toEqual(e.Option.none());
            expect(readFileSync(path.join(parked, "keep"), "utf8")).toBe("user data");
            expect(packageJsonIn(saved)).toMatchObject({ name, version: locked });
          } else if (change === "equal-length edit") {
            expect(readFileSync(path.join(link, editedFile), "utf8")).toBe("modified");
          } else if (change === "occupied link") {
            expect(readFileSync(link, "utf8")).toBe("user file");
            expect(packageJsonIn(parked)).toMatchObject({ name, version: locked });
          } else {
            expect(readlinkSync(link)).toBe(target);
            if (change === "unexpected sibling") {
              expect(readFileSync(path.join(stage, "replacement"), "utf8")).toBe("new sibling");
              expect(packageJsonIn(parked)).toMatchObject({ name, version: locked });
            } else {
              expect(readFileSync(path.join(parked, "keep"), "utf8")).toBe("late edit");
            }
          }
          expect(readlinkSync(savedLink)).toBe(target);
          for (const file of [".npmrc", "bunfig.toml"]) {
            expect(e.Option.fromUndefinedOr(lstatSync(path.join(stage, file), { throwIfNoEntry: false }))).toEqual(e.Option.none());
          }
          expect(packageJsonIn(app)).toMatchObject({ name });
        };
        preserved();
        const failure = errorOf(outcome.exit);
        expect(failure).toBeInstanceOf(BadPreconditionsError);
        expect(failure instanceof BadPreconditionsError && failure.cause).toContain(original);
        if (change === "directory at rollback") expect(failure instanceof BadPreconditionsError && failure.cause).toContain(parked);
        for (let attempt = 0; attempt < 2; attempt++) {
          const retry = await runJiveIn(root, args, NOBODY, platform);
          const refusal = errorOf(retry.exit);
          expect(refusal).toBeInstanceOf(BadPreconditionsError);
          if (change !== "nested symlink" && change !== "equal-length edit") {
            expect(refusal instanceof BadPreconditionsError && refusal.cause).toContain(parked);
          }
          expect(refusals).toBe(1);
          expect(installs).toHaveLength(1);
          preserved();
        }
      } finally {
        await registry.stop(true);
      }
    }, 30_000);
  }

  for (const scenario of ["vacant", "user-file", "unnamed-dependent", "unnamed-target"]) {
    test.if(e.Option.contains(e.Option.fromUndefinedOr(process.env["GITHUB_ACTIONS"]), "true"))(
      `pkg unload recovers after exit between link moves (${scenario})`,
      async () => {
        const { root, app, inner } = unpublishedWorkspace(`unload-interrupted-${scenario}`);
        const name = "decomp-project-image";
        const { registry, url, env, requests, locked, tarball, host, installs } = await loopbackRegistry(name);
        try {
          const modules = path.join(inner, "node_modules");
          const link = path.join(modules, name);
          const target = path.relative(modules, app);
          const keep = path.join(modules, "keep");
          const manifest = JSON.stringify({ name: "@acme/inner", dependencies: { [name]: locked } });
          const lock = JSON.stringify({ lockfileVersion: 1, workspaces: { "": {} }, packages: {} });
          const npmrc = `registry=${url}\n# synthetic private settings\n`;
          const bunfig = "# synthetic registry configuration\n";
          const inputs = { "package.json": manifest, "bun.lock": lock, ".npmrc": npmrc, "bunfig.toml": bunfig };
          for (const [file, contents] of Object.entries(inputs)) writeFileSync(path.join(inner, file), contents);
          mkdirSync(modules);
          symlinkSync(target, link, "dir");
          writeFileSync(keep, "unrelated file");

          const gitDirectory = sh(["git", "rev-parse", "--absolute-git-dir"], app);
          const checkout = () => ({
            head: sh(["git", "rev-parse", "HEAD"], app),
            manifest: readFileSync(path.join(app, "package.json")),
            config: readFileSync(path.join(gitDirectory, "config")),
            modules: readFileSync(path.join(root, ".gitmodules")),
            index: sh(["git", "ls-files", "--stage"], root),
          });
          const before = checkout();
          const checkInputs = () => {
            for (const [file, contents] of Object.entries(inputs)) expect(readFileSync(path.join(inner, file), "utf8")).toBe(contents);
            expect(readFileSync(keep, "utf8")).toBe("unrelated file");
            expect(requests.filter((request) => request !== tarball(locked) && request !== `/${name}`)).toEqual([]);
          };
          const linkPresent = () => e.Option.isSome(e.Option.fromUndefinedOr(lstatSync(link, { throwIfNoEntry: false })));
          const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test-interrupted-unload.ts")], {
            cwd: root,
            env: {
              ...env,
              GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_ALLOW_PROTOCOL: "file",
              JIVE_UNLOAD_TEST_PARENT: String(process.pid),
            },
            stdout: "ignore",
            stderr: "inherit",
          });
          expect(await child.exited).toBe(76);
          expect(requests).toContain(tarball(locked));
          expect(checkout()).toEqual(before);
          checkInputs();
          expect(linkPresent()).toBe(false);
          const original = readFileSync(path.join(env.HOME, "displaced-link"), "utf8");
          const stage = path.dirname(original);
          expect(realpathSync(stage).startsWith(inner + path.sep)).toBe(true);
          const settings = () =>
            [".npmrc", "bunfig.toml"].filter((file) => {
              const maybeFile = e.Option.fromUndefinedOr(lstatSync(path.join(stage, file), { throwIfNoEntry: false }));
              return e.Option.exists(maybeFile, (entry) => !entry.isSymbolicLink());
            });
          expect(readlinkSync(original)).toBe(target);
          expect(packageJsonIn(path.join(stage, "replacement"))).toMatchObject({ name, version: locked });
          // Check both snapshots after retry so leftover settings cannot mask a destructive second invocation.
          const settingsAtExit = settings();
          if (scenario === "user-file") writeFileSync(link, "created after interruption", { flag: "wx" });

          if (scenario === "unnamed-dependent" || scenario === "unnamed-target") {
            const folder = scenario === "unnamed-target" ? app : inner;
            const changed = path.join(folder, "package.json");
            const contents = JSON.stringify({ dependencies: { [name]: locked } });
            writeFileSync(changed, contents);
            const snapshot = checkout();
            const refused = await runJiveIn(root, ["pkg", "unload", "acme", name], NOBODY, host);
            expect(errorOf(refused.exit)).toBeInstanceOf(BadPreconditionsError);
            expect(readFileSync(changed, "utf8")).toBe(contents);
            expect(checkout()).toEqual(snapshot);
            expect(readlinkSync(original)).toBe(target);
            expect(linkPresent()).toBe(false);
            expect(installs).toEqual([]);
            return;
          }

          const beforeRetry = [...requests];
          const retry = await runJiveIn(root, ["pkg", "unload", "acme", name], NOBODY, host);
          expect(requests).toEqual(beforeRetry);
          expect(installs).toEqual([]);
          checkInputs();
          const completed = e.Exit.isSuccess(retry.exit);
          const resumed = scenario === "vacant" && completed;
          if (scenario === "user-file") expect(readFileSync(link, "utf8")).toBe("created after interruption");
          expect({
            settingsAtExit,
            settingsAfterRetry: settings(),
            checkoutPresent: existsSync(app),
            submodulePresent: existsSync(gitDirectory),
            linkPathPresent: linkPresent(),
            completedDespiteUserFile: scenario === "user-file" && completed,
          }).toEqual({
            settingsAtExit: [],
            settingsAfterRetry: [],
            checkoutPresent: !resumed,
            submodulePresent: !resumed,
            linkPathPresent: true,
            completedDespiteUserFile: false,
          });
          if (resumed) {
            expect(existsSync(stage)).toBe(false);
            expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
            expect(sh(["git", "ls-files", "--stage"], root)).not.toContain(name);
            expect(readFileSync(path.join(root, ".gitmodules"), "utf8")).not.toContain(name);
          } else {
            expect(checkout()).toEqual(before);
            const error = errorOf(retry.exit);
            expect(error).toBeInstanceOf(BadPreconditionsError);
            expect(error instanceof BadPreconditionsError && error.fix).toMatch(/restore|recover|move|rename|retry/i);
            if (scenario === "user-file") expect(readlinkSync(original)).toBe(target);
            else expect(realpathSync(link)).toBe(app);
            const repeated = await runJiveIn(root, ["pkg", "unload", "acme", name], NOBODY, host);
            expect(errorOf(repeated.exit)).toBeInstanceOf(BadPreconditionsError);
            expect(readlinkSync(original)).toBe(target);
            expect(checkout()).toEqual(before);
            expect(requests).toEqual(beforeRetry);
            expect(installs).toEqual([]);
            if (scenario === "user-file") {
              expect(error instanceof BadPreconditionsError && error.fix).toContain("restore the original link");
              const preserved = path.join(env.HOME, "saved-user-file");
              renameSync(link, preserved);
              symlinkSync(target, link, "dir");
              expect(realpathSync(link)).toBe(app);
              renameSync(stage, path.join(env.HOME, "saved-stage"));
              succeeded(await runJiveIn(root, ["pkg", "unload", "acme", name], NOBODY, host));
              expect(packageJsonIn(link)).toMatchObject({ name, version: locked });
              expect(readFileSync(preserved, "utf8")).toBe("created after interruption");
            } else expect(realpathSync(link)).toBe(app);
          }
        } finally {
          await registry.stop(true);
        }
      },
      30_000,
    );
  }

  test("unload recovers a scoped target without using unrelated temporary entries", async () => {
    const { root, inner, leaf } = unpublishedWorkspace("scoped-recovery");
    const name = "@acme/aoe2-in-browser";
    const dependencies = { [name]: "1.0.0" };
    // The helper puts an untracked fixture in the target. Keep the committed checkout clean for preflight.
    rmSync(path.join(leaf, "index.js"));
    writeFileSync(path.join(inner, "package.json"), JSON.stringify({ name: "@acme/inner", dependencies }));
    const scope = path.join(inner, "node_modules", "@acme");
    mkdirSync(scope, { recursive: true });
    const stage = path.join(inner, ".jive-unload-scoped");
    mkdirSync(stage);
    writeFileSync(path.join(stage, "package.json"), JSON.stringify({ private: true, dependencies }));
    symlinkSync(path.relative(scope, leaf), path.join(stage, "original"), "dir");
    const other = path.join(inner, ".jive-unload-other");
    mkdirSync(other);
    writeFileSync(path.join(other, "package.json"), JSON.stringify({ private: true, dependencies: { unrelated: "1.0.0" } }));
    symlinkSync("../elsewhere", path.join(other, "original"), "dir");
    const note = path.join(inner, ".jive-unload-notes");
    writeFileSync(note, "keep");
    const result = await runJiveIn(root, ["pkg", "unload", "acme", "aoe2-in-browser"]);
    expect(errorOf(result.exit)).toBeInstanceOf(BadPreconditionsError);
    expect(realpathSync(path.join(scope, "aoe2-in-browser"))).toBe(realpathSync(leaf));
    expect(readFileSync(note, "utf8")).toBe("keep");
    expect(readlinkSync(path.join(other, "original"))).toBe("../elsewhere");
  }, 30_000);

  test("pkg load installs the locked registry version alongside transitive unpublished workspace pins", async () => {
    const { root, app, inner, leaf } = unpublishedWorkspace("mixed-load");
    const name = "jive-test-ordinary";
    const { registry, url, env, requests, locked, newer, available, tarball, installs, host } = await loopbackRegistry(name);
    try {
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
      for (const attempt of [1, 2]) {
        const outcome = await runJiveIn(root, ["pkg", "load", "acme", consumer.name], NOBODY, host);
        expect(requests.filter((request) => request !== tarball(locked) && request !== `/${name}`)).toEqual([]);
        succeeded(outcome);
        expect(installs.splice(0).map(({ args }) => args)).toEqual([["add", "--no-save", "@acme/inner@link:./../@acme/inner"]]);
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
