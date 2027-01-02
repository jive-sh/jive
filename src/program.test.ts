import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, currentEnvironment, OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError, UsageError } from "@/errors";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import { formatShellCommand, shellQuote } from "@/modules/command-echo/shell-command";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import type { GitIdentity } from "@/modules/git/identity";
import { modules } from "@/modules";
import type { CheckoutRequest } from "@/modules/git/inventory";
import { GitPreflightImpl } from "@/modules/git-preflight/impl";
import type { IGitSetupReader, RepositoryReadResult } from "@/modules/git-preflight/interface";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { gitAuthorLookup } from "@/modules/jive-server/git-author";
import { submoduleTree, type SubmoduleReply } from "@/modules/jive-server/submodule-tree";
import { JiveServerRefused } from "@/modules/jive-server/interface";
import { DiscoverResultValue, DiscoveredCatalog, type DiscoveredConnection, type DiscoveredConnector } from "@/modules/jive-server/organization-connectors";
import { SessionImpl } from "@/modules/session/impl";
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

  describe("read-only Git setup preflight", () => {
    const widgetRepo = new RepoIdentifier("acme", "widget");
    const gadgetRepo = new RepoIdentifier("acme", "gadget");
    const first = { name: "Sara Park", email: "sara@example.com" };
    const second = { name: "Ari Li", email: "ari@example.com" };
    const tip = "a".repeat(40);
    const pin = "b".repeat(40);

    const orgType = { provider: "git-host", resourceType: "organization" };
    const declaration = { ...orgType, id: "ACME", connectorMount: "work", immutableId: e.Option.none(), name: e.Option.none() };
    const personal: DiscoveredConnection = {
      id: "personal",
      ref: "github.personal",
      connector: "github",
      mount: "work",
      connectionId: "work:c1",
      account: { id: "user-1", name: "Sara Park" },
      expiresAt: e.Option.none(),
      enabled: [orgType],
    };
    const team: DiscoveredConnection = {
      ...personal,
      id: "team",
      ref: "github.team",
      connectionId: "work:c2",
      account: { id: "user-2", name: "Ari Li" },
    };
    const host: DiscoveredConnector = {
      connector: "github",
      mount: "work",
      name: "GitHub",
      schemaAvailable: true,
      connect: e.Option.none(),
      connectOptions: e.Option.none(),
      connections: [personal],
      providers: [
        {
          provider: "git-host",
          resourceTypes: [
            {
              name: "organization",
              module: "organizations",
              label: "Organization",
              description: "",
              permissions: ["read"],
              requires: { create: "", get: "read", list: "read", update: "", remove: "" },
              spec: {},
              resource: {},
              changes: {},
              parent: {},
              idParts: e.Option.none(),
              operations: [],
            },
          ],
        },
      ],
    };
    const studio: DiscoveredCatalog = {
      status: "discovered",
      organization: "studio",
      canManage: false,
      declaredResources: [declaration],
      connectors: [host],
      defaults: {},
      bindings: [],
    };
    const withConnections = (connections: ReadonlyArray<DiscoveredConnection>): DiscoveredCatalog => ({
      ...studio,
      connectors: [{ ...host, connections }],
    });
    const multiple = withConnections([personal, team]);
    const games = { ...withConnections([team]), organization: "games", declaredResources: [{ ...declaration, id: "games-owner" }] };
    const loadWidget = { _tag: "Load", directory: scratch, repo: widgetRepo } as const;

    function validatedAuthor({ selection, session }: Parameters<IGitSetupReader["author"]>[0], reply: unknown) {
      const { repo, organization } = selection;
      const lookup = gitAuthorLookup({ session, organization, repository: repo.org + "/" + repo.repo, owner: repo.org, connection: selection });
      if (e.Result.isFailure(lookup)) throw new Error(lookup.failure);
      return e.Result.map(lookup.success.read(reply), (gitIdentity) => ({ ...selection, gitIdentity }));
    }

    const parentRead = { status: "active", source: "binding", mount: "parent", connectionId: "parent:c1", ref: "github.primary" } as const;
    const childRead = { status: "active", source: "unique", mount: "child", connectionId: "child:c2", ref: "github.secondary" } as const;
    const parentEcho = { source: "explicit", mount: "parent", connectionId: "parent:c1", ref: "github.primary", connector: "github", id: "primary" } as const;
    const childEcho = { source: "explicit", mount: "child", connectionId: "child:c2", ref: "github.secondary", connector: "github", id: "secondary" } as const;
    const gadgetLink = { path: "gadget", repository: "acme/gadget", commit: pin };
    type TreeInput = Parameters<IGitSetupReader["checkoutTree"]>[0];
    type TreeRead = ReturnType<IGitSetupReader["checkoutTree"]>;

    function* mappedTree(input: TreeInput, reply: SubmoduleReply, maybeCurrent = e.Option.some(input.session)): TreeRead {
      const { repo, organization, session, connection, maybeCommit } = input;
      const target = { repo, organization };
      const tree = submoduleTree({ ...target, session, maybeCurrent, maybeCommit, maybeSelected: e.Option.some({ target, connection }), reply });
      if (e.Result.isFailure(tree)) return yield* tree.failure;
      return tree.success;
    }

    const reader: IGitSetupReader = {
      *resolveRepositoryReadConnection({ repo }) {
        return repo.equals(widgetRepo) ? parentRead : childRead;
      },
      *author(input) {
        const { connectionId, mount } = input.selection;
        return validatedAuthor(input, { status: "resolved", connectionId, mount, author: connectionId === personal.connectionId ? first : second });
      },
      *checkoutTree(input) {
        const parent = input.repo.equals(widgetRepo);
        const commit = e.Option.getOrElse(input.maybeCommit, () => tip);
        return yield* mappedTree(input, {
          status: "answered",
          connection: parent ? parentEcho : childEcho,
          result: { status: "complete", commit, submodules: parent ? [gadgetLink] : [] },
        });
      },
    };

    interface Scenario {
      readonly request: CheckoutRequest;
      readonly source: IGitSetupReader;
      readonly catalog: DiscoveredCatalog;
      readonly maybeWire: e.Option.Option<unknown>;
      readonly maybeAfterReview: e.Option.Option<DiscoveredCatalog>;
      readonly maybeAnswer: e.Option.Option<string>;
      readonly caller: "member" | "signed out" | "pipeline" | "job";
      readonly switchAt: "resolve" | "tree" | "never" | "discovery" | "review" | "author";
      readonly maybeRefusal: e.Option.Option<string>;
    }

    const scenario: Scenario = {
      request: loadWidget,
      source: reader,
      catalog: studio,
      maybeWire: e.Option.none(),
      maybeAfterReview: e.Option.none(),
      maybeAnswer: e.Option.none(),
      caller: "member",
      switchAt: "never",
      maybeRefusal: e.Option.none(),
    };

    function preflight({ request, source, catalog, maybeWire, maybeAfterReview, maybeAnswer, switchAt, caller, maybeRefusal }: Scenario) {
      const owners: string[] = [];
      const events: string[] = [];
      const questions: string[] = [];
      const queries: string[] = [];
      const reads: string[] = [];
      const user = { sessionToken: "private-test-session", expiresAt: Number.MAX_SAFE_INTEGER };
      let current = user;
      const changeUser = () => {
        current = { ...user, sessionToken: "replacement" };
      };
      const sessions = SessionImpl.mockLayer({
        *currentUser() {
          return caller === "signed out" ? e.Option.none() : e.Option.some(current);
        },
        *currentPipeline() {
          return caller === "pipeline" ? e.Option.some(user) : e.Option.none();
        },
        *currentCiJob(organization) {
          return caller === "job" ? e.Option.some({ ...user, organization, url: "https://example.convex.cloud" }) : e.Option.none();
        },
      });
      const server = JiveServerImpl.mockLayer({
        *discoverOrganizationConnectors({ organization, session }) {
          expect(session).toEqual(user);
          events.push("discover " + organization);
          if (switchAt === "discovery") changeUser();
          if (organization === "games") return games;
          if (e.Option.isNone(maybeWire)) return questions.length > 0 && e.Option.isSome(maybeAfterReview) ? maybeAfterReview.value : catalog;
          const maybeDecoded = e.Schema.decodeUnknownOption(DiscoverResultValue)(maybeWire.value);
          if (e.Option.isNone(maybeDecoded)) return yield* new JiveServerRefused({ call: "connectors:discover", reason: "private error" });
          return maybeDecoded.value;
        },
      });
      const terminal = TerminalPromptImpl.mockLayer({
        *isInteractive() {
          return e.Option.isSome(maybeAnswer);
        },
        *ask(question) {
          events.push("review");
          questions.push(question);
          if (switchAt === "review") changeUser();
          if (e.Option.isNone(maybeAnswer)) return yield* new NoTerminalToAsk();
          return maybeAnswer.value;
        },
      });
      const observed: IGitSetupReader = {
        *resolveRepositoryReadConnection(input) {
          expect(input.session).toBe(user);
          expect(Object.keys(input).sort()).toEqual(["organization", "repo", "session"]);
          queries.push(input.organization + " " + input.repo.org + "/" + input.repo.repo);
          const result = yield* source.resolveRepositoryReadConnection(input);
          if (switchAt === "resolve") changeUser();
          return result;
        },
        *checkoutTree(input) {
          expect(input.session).toBe(user);
          const { organization, repo, connection, maybeCommit } = input;
          reads.push([organization, repo.org + "/" + repo.repo, connection.connectionId, e.Option.getOrElse(maybeCommit, () => "HEAD")].join(" "));
          events.push("tree " + input.repo.repo);
          const tree = yield* source.checkoutTree(input);
          if (switchAt === "tree") changeUser();
          return tree;
        },
        *author(input) {
          expect(input.session).toEqual(user);
          events.push("author " + input.selection.repo.repo + " " + input.selection.connectionId);
          if (switchAt === "author") changeUser();
          return yield* source.author(input);
        },
      };
      const discovery = DaemonClientImpl.mockLayer({
        *resolveGitHostOrganization(owner) {
          owners.push(owner);
          if (e.Option.isSome(maybeRefusal)) return yield* new DaemonRefused({ message: maybeRefusal.value });
          if (owner === "acme" || owner === "sister") return "studio";
          if (owner === "games-owner") return "games";
          return yield* new DaemonRefused({ message: "No matching organization" });
        },
      });
      return e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const planner = yield* modules.gitPreflight;
            const result = yield* e.Effect.result(e.Effect.gen(() => planner.plan(request)));
            return { result, owners, events, questions, queries, reads };
          }),
          e.Effect.provide(GitPreflightImpl.Layer),
          e.Effect.provide(e.Layer.succeed(modules.gitSetupReader, observed)),
          e.Effect.provide(sessions),
          e.Effect.provide(server),
          e.Effect.provide(terminal),
          e.Effect.provide(discovery),
          e.Effect.provide(
            OrganizationKeyImpl.mockLayer({
              *ensureOrganization() {
                throw new Error("Preflight must never fetch or cache a signing key");
              },
              *signForOrganization() {
                throw new Error("Preflight must never sign");
              },
              *workspaceIdentity() {
                throw new Error("Preflight must never request a fallback identity");
              },
            }),
          ),
          e.Effect.provide(ModulesLayer),
          e.Effect.provide(scratchHost),
          e.Effect.provide(BunServices.layer),
        ),
      );
    }

    test("each missing parent gets its own member query and pinned read before a single author review", async () => {
      const board = new RepoIdentifier("games-owner", "board");
      const boardRead = { ...parentRead, connectionId: "games:c3", mount: "games", ref: "github.third" };
      const { result, queries, reads, questions, events } = await preflight({
        ...scenario,
        catalog: multiple,
        maybeAnswer: e.Option.some("2 1"),
        source: {
          ...reader,
          *resolveRepositoryReadConnection(input) {
            return input.repo.equals(board) ? boardRead : yield* reader.resolveRepositoryReadConnection(input);
          },
          *checkoutTree(input) {
            if (input.repo.equals(widgetRepo)) return yield* reader.checkoutTree(input);
            if (input.repo.equals(gadgetRepo)) {
              return yield* mappedTree(input, {
                status: "answered",
                connection: childEcho,
                result: { status: "complete", commit: pin, submodules: [{ path: "board", repository: "games-owner/board", commit: tip }] },
              });
            }
            return yield* mappedTree(input, {
              status: "answered",
              connection: { source: "explicit", mount: "games", connectionId: "games:c3", ref: "github.third", connector: "github", id: "third" },
              result: { status: "complete", commit: tip, submodules: [] },
            });
          },
        },
      });
      if (e.Result.isFailure(result)) throw result.failure;
      const targets = ["studio acme/widget", "studio acme/gadget", "games games-owner/board"];
      expect(queries).toEqual([...targets, ...targets, ...targets, ...targets]);
      expect(reads).toEqual(["studio acme/widget parent:c1 HEAD", "studio acme/gadget child:c2 " + pin, "games games-owner/board games:c3 " + tip]);
      expect(events).toEqual([
        "tree widget",
        "tree gadget",
        "tree board",
        "discover studio",
        "discover games",
        "review",
        "discover studio",
        "discover games",
        "author widget work:c2",
        "author gadget work:c1",
        "author board work:c2",
      ]);
      expect(questions).toHaveLength(1);
      expect(questions.join("")).not.toMatch(/private-test-session|parent:c1|child:c2|games:c3|github\.(primary|secondary|third)/);
      expect(result.success.repositories.map(({ relativePath }) => relativePath)).toEqual(["", "gadget", "gadget/board"]);
      expect(result.success.repositories.map(({ maybeCommit }) => maybeCommit)).toEqual([e.Option.some(tip), e.Option.some(pin), e.Option.some(tip)]);
      expect(result.success.repositories.map(({ connectionId }) => connectionId)).toEqual(["work:c2", "work:c1", "work:c2"]);
      expect(JSON.stringify(result.success)).not.toMatch(/private-test-session|parent:c1|child:c2|games:c3/);
    });

    const conflictingReply = { ...parentRead, reason: "private reason" };
    const rejected: Array<{ readonly name: string; readonly reply: RepositoryReadResult }> = [
      { name: "unavailable", reply: { status: "unavailable", reason: "private reason" } },
      { name: "unbound", reply: { status: "unbound", reason: "private reason" } },
      { name: "ambiguous", reply: { status: "ambiguous", reason: "private reason" } },
      { name: "conflicting bindings", reply: { status: "conflict", reason: "private reason" } },
      { name: "refused", reply: { status: "refused", reason: "private reason" } },
      { name: "mixed result", reply: conflictingReply },
      { name: "wrong mount", reply: { ...parentRead, mount: "other" } },
      { name: "alias", reply: { ...childRead, connectionId: "github.secondary" } },
      { name: "empty component", reply: { ...parentRead, connectionId: "parent:" } },
      { name: "extra delimiter", reply: { ...parentRead, connectionId: "parent:c1:extra" } },
      { name: "control character", reply: { ...parentRead, connectionId: "parent:c1\n" } },
      { name: "empty ref", reply: { ...parentRead, ref: "github." } },
      { name: "other provider", reply: { ...parentRead, ref: "other.primary" } },
      { name: "session in ID", reply: { ...parentRead, connectionId: "parent:private-test-session" } },
      { name: "credential in ref", reply: { ...parentRead, ref: "github.ghp_secret" } },
    ];
    test.each(rejected)("a $name result cannot fall back to a default, signing owner or author", async ({ reply }) => {
      const { result, queries, events, reads } = await preflight({
        ...scenario,
        catalog: { ...studio, defaults: { "git-host": { ...personal, provider: "git-host", source: "configured" } } },
        source: {
          ...reader,
          *resolveRepositoryReadConnection() {
            return reply;
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("acme/widget") } });
      expect(JSON.stringify(result)).not.toMatch(/private reason|private-test-session|ghp_secret|parent:c1/);
      expect(queries).toEqual(["studio acme/widget"]);
      expect(reads).toEqual([]);
      expect(events).toEqual([]);
    });

    test("an older server without the query cannot trigger discovery or a trial read", async () => {
      const { result, queries, events } = await preflight({
        ...scenario,
        source: {
          ...reader,
          *resolveRepositoryReadConnection() {
            return yield* new BadPreconditionsError({ cause: "private missing query", fix: "private detail" });
          },
        },
      });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private");
      expect(queries).toEqual(["studio acme/widget"]);
      expect(events).toEqual([]);
    });

    test.each([{ switchAt: "resolve" }, { switchAt: "tree" }] as const)("a changed session during $switchAt stops inventory", async ({ switchAt }) => {
      const { result, queries, events } = await preflight({ ...scenario, switchAt });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("same personal Jive sign-in") } });
      expect(queries).toEqual(["studio acme/widget"]);
      expect(events).toEqual(switchAt === "resolve" ? [] : ["tree widget"]);
    });

    const unresolved = [{ status: "unavailable" }, { status: "ambiguous" }] as const;
    test.each(unresolved)("a nested $status result stops before the child read, review or edits", async ({ status }) => {
      const directory = monorepo({ name: "git-plan-" + status, submodules: [] });
      const snapshot = () => ["config", "index", "HEAD"].map((file) => readFileSync(path.join(directory, ".git", file)));
      const before = snapshot();
      const { result, queries, events } = await preflight({
        ...scenario,
        request: { ...loadWidget, directory },
        catalog: multiple,
        maybeAnswer: e.Option.some("2 1"),
        source: {
          ...reader,
          *resolveRepositoryReadConnection({ repo }) {
            return repo.equals(widgetRepo) ? parentRead : { status, reason: "private reason" };
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("acme/gadget") } });
      expect(JSON.stringify(result)).not.toContain("private reason");
      expect(queries).toEqual(["studio acme/widget", "studio acme/gadget"]);
      expect(events).toEqual(["tree widget"]);
      expect(snapshot()).toEqual(before);
      expect(existsSync(path.join(directory, "packages"))).toBe(false);
      expect(existsSync(path.join(directory, ".gitmodules"))).toBe(false);
    });

    const leaf = { status: "complete", commit: pin, submodules: [] } as const;
    const childAnswer = { status: "answered", connection: childEcho, result: leaf } as const;
    const privateReason = "private-test-session ghp_hidden private provider response";
    const invalidTrees: ReadonlyArray<{ readonly name: string; readonly reply: SubmoduleReply }> = [
      { name: "changed connection", reply: { ...childAnswer, connection: parentEcho } },
      { name: "changed alias", reply: { ...childAnswer, connection: { ...childEcho, id: "private" } } },
      { name: "wrong pin", reply: { ...childAnswer, result: { ...leaf, commit: tip } } },
      { name: "missing revision", reply: { ...childAnswer, result: { status: "missing" } } },
      { name: "partial tree", reply: { ...childAnswer, result: { status: "incomplete", reason: privateReason } } },
      { name: "refused read", reply: { status: "refused", connection: e.Option.none(), reason: privateReason } },
      {
        name: "unsafe path",
        reply: { ...childAnswer, result: { ...leaf, submodules: [{ ...gadgetLink, path: "lib/COM¹" }] } },
      },
      {
        name: "sensitive path",
        reply: { ...childAnswer, result: { ...leaf, submodules: [{ ...gadgetLink, path: "lib/ghp_hidden" }] } },
      },
    ];
    test.each(invalidTrees)("a nested $name stops inventory before author review or writes", async ({ reply }) => {
      const { result, questions, events, queries, reads } = await preflight({
        ...scenario,
        catalog: multiple,
        maybeAnswer: e.Option.some("1 2"),
        source: {
          ...reader,
          *checkoutTree(input) {
            if (input.repo.equals(widgetRepo)) return yield* reader.checkoutTree(input);
            return yield* mappedTree(input, reply);
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("acme/gadget") } });
      expect(JSON.stringify(result)).not.toMatch(/private|ghp_hidden|parent:c1|child:c2|github\.secondary/);
      expect(queries).toEqual(["studio acme/widget", "studio acme/gadget"]);
      expect(reads).toEqual(["studio acme/widget parent:c1 HEAD", "studio acme/gadget child:c2 " + pin]);
      expect(events).toEqual(["tree widget", "tree gadget"]);
      expect(questions).toEqual([]);
      expect(existsSync(path.join(scratch, "widget"))).toBe(false);
    });

    test("a different current member at the child reply invalidates the entire inventory", async () => {
      const { result, events } = await preflight({
        ...scenario,
        source: {
          ...reader,
          *checkoutTree(input) {
            if (input.repo.equals(widgetRepo)) return yield* reader.checkoutTree(input);
            return yield* mappedTree(input, childAnswer, e.Option.some({ ...input.session, sessionToken: "private-replacement" }));
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("acme/gadget") } });
      expect(JSON.stringify(result)).not.toContain("private");
      expect(events).toEqual(["tree widget", "tree gadget"]);
      expect(existsSync(path.join(scratch, "widget"))).toBe(false);
    });

    test.each([
      { when: "after inventory", occurrence: 2, changed: { ...parentRead, ref: "github.replaced" } },
      { when: "during review", occurrence: 3, changed: { ...parentRead, source: "unique" as const } },
      { when: "during author lookup", occurrence: 4, changed: childRead },
    ])("a changed read connection $when invalidates the plan without replay", async ({ occurrence, changed }) => {
      let seen = 0;
      const { result, events, reads, questions } = await preflight({
        ...scenario,
        catalog: multiple,
        maybeAnswer: e.Option.some("1 2"),
        source: {
          ...reader,
          *resolveRepositoryReadConnection(input) {
            if (input.repo.equals(widgetRepo) && ++seen === occurrence) return changed;
            return yield* reader.resolveRepositoryReadConnection(input);
          },
        },
      });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(reads).toHaveLength(2);
      expect(questions).toHaveLength(occurrence === 2 ? 0 : 1);
      expect(events.filter((event) => event.startsWith("author "))).toHaveLength(occurrence === 4 ? 2 : 0);
    });

    test("init keeps authors separate under one owner and discovers a stand-alone nested repository", async () => {
      const root = monorepo({ name: "git-plan", submodules: [{ path: "packages/widget", url: acme("widget") }] });
      const nested = path.join(root, "untracked", "nested");
      mkdirSync(nested, { recursive: true });
      sh(["git", "init", "-q"], nested);
      sh(["git", "remote", "add", "origin", "git@github.com:games-owner/board.git"], nested);
      sh(["git", "commit", "--allow-empty", "-qm", "board"], nested);
      const before = readFileSync(path.join(root, ".git", "config"));
      const { result, owners, questions } = await preflight({
        ...scenario,
        request: { _tag: "Init", directory: root },
        catalog: multiple,
        maybeAnswer: e.Option.some("2 1 2"),
      });
      if (e.Result.isFailure(result)) throw result.failure;
      expect(owners).toEqual(["acme", "games-owner", "acme", "games-owner"]);
      expect(questions).toHaveLength(1);
      expect(questions.join("")).toContain("packages/widget/gadget");
      expect(questions.join("")).not.toContain("games-owner");
      const indexed = sh(["git", "rev-parse", ":gadget"], path.join(root, "packages/widget"));
      expect(result.success.repositories).toEqual([
        {
          relativePath: "",
          repo: new RepoIdentifier("acme", "git-plan"),
          organization: "studio",
          connectionId: "work:c2",
          mount: "work",
          gitIdentity: second,
          maybeCommit: e.Option.none(),
        },
        {
          relativePath: "packages/widget",
          repo: widgetRepo,
          organization: "studio",
          connectionId: "work:c1",
          mount: "work",
          gitIdentity: first,
          maybeCommit: e.Option.none(),
        },
        {
          relativePath: "packages/widget/gadget",
          repo: gadgetRepo,
          organization: "studio",
          connectionId: "work:c2",
          mount: "work",
          gitIdentity: second,
          maybeCommit: e.Option.some(indexed),
        },
        {
          relativePath: "untracked/nested",
          repo: new RepoIdentifier("games-owner", "board"),
          organization: "games",
          connectionId: "work:c2",
          mount: "work",
          gitIdentity: second,
          maybeCommit: e.Option.none(),
        },
      ]);
      expect(readFileSync(path.join(root, ".git", "config"))).toEqual(before);
      expect(gitConfigIn(root, "user.email")).toBe(persona.email);
      expect(existsSync(path.join(root, "packages/widget/gadget/.git"))).toBe(false);
    });

    test("pkg load follows a new clone's pinned descendants without creating the checkout or requiring a workspace author", async () => {
      const root = monorepoWith("none", { name: "git-plan-clone", submodules: [] });
      const { result, events, questions } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: root, repo: widgetRepo },
        catalog: multiple,
        maybeAnswer: e.Option.some("1 2"),
      });
      expect(events).toEqual(["tree widget", "tree gadget", "discover studio", "review", "discover studio", "author widget work:c1", "author gadget work:c2"]);
      expect(questions).toHaveLength(1);
      expect(questions.join("")).toContain("acme/widget");
      expect(questions.join("")).toContain("acme/gadget");
      if (e.Result.isFailure(result)) throw result.failure;
      expect(result.success).toEqual({
        maybeRoot: e.Option.none(),
        repositories: [
          {
            relativePath: "",
            repo: widgetRepo,
            organization: "studio",
            connectionId: "work:c1",
            mount: "work",
            gitIdentity: first,
            maybeCommit: e.Option.some(tip),
          },
          {
            relativePath: "gadget",
            repo: gadgetRepo,
            organization: "studio",
            connectionId: "work:c2",
            mount: "work",
            gitIdentity: second,
            maybeCommit: e.Option.some(pin),
          },
        ],
      });
      expect(existsSync(path.join(root, "packages"))).toBe(false);
      expect(existsSync(path.join(root, ".gitmodules"))).toBe(false);
      expect(status(root)).toBe("");
    });

    test("a denied nested read leaves unstaged URLs, indexes, configs and the missing checkout intact", async () => {
      const root = monorepo({ name: "git-plan-denied", submodules: [{ path: "widget", url: acme("widget") }] });
      sh(["git", "config", "-f", ".gitmodules", "submodule.widget.url", "git@github.com:acme/widget.git"], root);
      const files = [".gitmodules", ".git/index", ".git/config", ".git/modules/widget/config", ".git/modules/widget/index", "widget/.gitmodules"];
      const snapshot = () => files.map((file) => readFileSync(path.join(root, file)));
      const before = snapshot();
      const denied = new BadPreconditionsError({ cause: "Cannot read the pinned gadget revision", fix: "Check repository access" });
      const { result, queries, events } = await preflight({
        ...scenario,
        request: { _tag: "Init", directory: root },
        source: {
          ...reader,
          *checkoutTree({ repo, maybeCommit }) {
            expect(repo).toEqual(gadgetRepo);
            expect(maybeCommit).toEqual(e.Option.some(sh(["git", "rev-parse", ":gadget"], path.join(root, "widget"))));
            return yield* denied;
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("acme/gadget") } });
      expect(JSON.stringify(result)).not.toContain(denied.cause);
      expect(queries).toEqual(["studio acme/gadget"]);
      expect(events).toEqual(["tree gadget"]);
      expect(snapshot()).toEqual(before);
      expect(existsSync(path.join(root, "widget/gadget/.git"))).toBe(false);
      expect(existsSync(path.join(root, ".git/jive-load"))).toBe(false);
    });

    test("pkg load checks the adopted tree before staging, including a late missing author", async () => {
      const root = monorepo({ name: "git-plan-adopt", submodules: [] });
      const adopted = path.join(root, "packages", "@acme", "widget");
      sh(["git", "clone", "-q", acme("widget"), adopted], root);
      const before = readFileSync(path.join(root, ".git", "index"));
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: root, repo: widgetRepo },
        source: {
          ...reader,
          *author(input) {
            if (input.selection.repo.equals(gadgetRepo)) {
              return validatedAuthor(input, { status: "unavailable", code: "missing_email", missing: ["email"], reason: "private error" });
            }
            return yield* reader.author(input);
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("no email address") } });
      expect(JSON.stringify(result)).toContain("acme/gadget");
      expect(JSON.stringify(result)).not.toContain("private error");
      expect(readFileSync(path.join(root, ".git", "index"))).toEqual(before);
      expect(existsSync(path.join(root, ".gitmodules"))).toBe(false);
      expect(existsSync(path.join(adopted, ".git", "config"))).toBe(true);
    });

    test.each([
      { name: "changed session", reason: "The signed-in session changed during the Git host lookup. Try again." },
      { name: "incomplete", reason: "Could not read Git host declarations for games." },
      { name: "zero", reason: "None of your Jive organizations declares this Git host owner." },
      { name: "ambiguous", reason: "More than one of your Jive organizations declares this Git host owner." },
    ])("preserves the daemon's $name discovery refusal before any connection lookup", async ({ reason }) => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: scratch, repo: widgetRepo },
        maybeRefusal: e.Option.some(reason),
        source: {
          ...reader,
          *author() {
            throw new Error("unexpected author read");
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: reason } });
    });

    test.each([
      { name: "no name", gitIdentity: { ...first, name: "" } },
      { name: "no email", gitIdentity: { ...first, email: "" } },
      { name: "invalid address", gitIdentity: { ...first, email: "a@@example.com" } },
      { name: "empty local part", gitIdentity: { ...first, email: "@example.com" } },
      { name: "control in email", gitIdentity: { ...first, email: "a\0b@example.com" } },
      { name: "control character", gitIdentity: { ...first, name: "A\0B" } },
      { name: "would need trimming", gitIdentity: { ...first, name: " Lee" } },
    ])("init refuses a connection author with $name even with local author settings", async ({ name, gitIdentity }) => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Init", directory: monorepo({ name: "git-plan-invalid-" + name.replaceAll(" ", "-"), submodules: [] }) },
        source: {
          ...reader,
          *author(input) {
            const { mount, connectionId } = input.selection;
            return validatedAuthor(input, { status: "resolved", mount, connectionId, author: gitIdentity });
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("Git author lookup failed") } });
    });

    test("init refuses a verified name that Git would rewrite", async () => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Init", directory: monorepo({ name: "git-plan-rewrite", submodules: [] }) },
        source: {
          ...reader,
          *author({ selection }) {
            return e.Result.succeed({ ...selection, gitIdentity: { ...first, name: "Lee," } });
          },
        },
      });
      expect(e.Result.isFailure(result)).toBe(true);
    });

    test.each([{ caller: "signed out" }, { caller: "pipeline" }, { caller: "job" }] as const)(
      "a $caller caller cannot read personal connections or authors",
      async ({ caller }) => {
        const { result, events, queries } = await preflight({ ...scenario, caller });
        expect(e.Result.isFailure(result)).toBe(true);
        expect(queries).toEqual([]);
        expect(events).toEqual([]);
      },
    );

    test("an older catalog without declarations cannot select a connection", async () => {
      const { organization, status, connectors, defaults, bindings, canManage } = studio;
      const { result, events } = await preflight({
        ...scenario,
        catalog: { organization, status, connectors, defaults, bindings, canManage },
      });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(events).toEqual(["tree widget", "tree gadget", "discover studio"]);
    });

    const wireCatalog = e.Schema.encodeSync(DiscoveredCatalog)(multiple);
    const wireConnections = (restriction: object) => {
      const connectors = wireCatalog.connectors.map((connector) => ({
        ...connector,
        connections: connector.connections.map((connection) =>
          connection.connectionId === team.connectionId ? { ...connection, ...restriction } : connection,
        ),
      }));
      return e.Option.some({ ...wireCatalog, connectors });
    };
    const repoOnly = [{ ...orgType, resourceType: "repository" }];

    test.each([
      { name: "unrestricted", restriction: { enabled: [], enabledRestricted: false }, eligible: true },
      { name: "explicitly empty", restriction: { enabled: [], enabledRestricted: true }, eligible: false },
      { name: "organization", restriction: { enabled: [orgType], enabledRestricted: true }, eligible: true },
      { name: "repository only", restriction: { enabled: repoOnly, enabledRestricted: true }, eligible: false },
      { name: "other provider", restriction: { enabled: [{ ...orgType, provider: "other" }], enabledRestricted: true }, eligible: false },
      { name: "legacy organization", restriction: { enabled: [orgType] }, eligible: true },
      { name: "legacy repository", restriction: { enabled: repoOnly }, eligible: false },
    ])("decodes $name discovery before deciding whether to prompt", async ({ restriction, eligible }) => {
      const maybeWire = wireConnections(restriction);
      const { result, events, questions } = await preflight({ ...scenario, maybeWire, maybeAnswer: e.Option.some("2 1") });
      if (e.Result.isFailure(result)) throw result.failure;
      expect(questions).toHaveLength(eligible ? 1 : 0);
      expect(events.filter((event) => event.startsWith("author "))).toEqual([
        eligible ? "author widget work:c2" : "author widget work:c1",
        "author gadget work:c1",
      ]);
    });

    test.each([
      { name: "ambiguous legacy empty", restriction: { enabled: [] } },
      { name: "contradictory", restriction: { enabled: [orgType], enabledRestricted: false } },
      { name: "text", restriction: { enabled: [], enabledRestricted: "false" } },
      { name: "null", restriction: { enabled: [], enabledRestricted: e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown))("null") } },
      { name: "number", restriction: { enabled: [], enabledRestricted: 0 } },
      { name: "invalid resource", restriction: { enabled: [{ provider: "git-host" }], enabledRestricted: true } },
    ])("a second connection with $name discovery blocks even a valid first choice", async ({ name, restriction }) => {
      const directory = monorepo({ name: "git-grants-" + name.replaceAll(" ", "-"), submodules: [] });
      const files = ["config", "index"].map((entry) => path.join(directory, ".git", entry));
      const before = files.map((file) => readFileSync(file));
      const { result, events } = await preflight({
        ...scenario,
        request: { ...loadWidget, directory },
        maybeWire: wireConnections(restriction),
        maybeAnswer: e.Option.some("1 1"),
      });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private error");
      expect(events).toEqual(["tree widget", "tree gadget", "discover studio"]);
      expect(files.map((file) => readFileSync(file))).toEqual(before);
      expect(status(directory)).toBe("");
    });

    test.each([
      { code: "unsupported_connector", message: "connector cannot supply" },
      { code: "provider_unavailable", message: "Git host could not supply" },
    ])("keeps $code separate from missing author details", async ({ code, message }) => {
      const { result, events } = await preflight({
        ...scenario,
        source: {
          ...reader,
          *author(input) {
            return validatedAuthor(input, { status: "unavailable", code, missing: [], reason: "private error" });
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining(message) } });
      expect(JSON.stringify(result)).not.toMatch(/private error|no name|no email/);
      expect(events.filter((event) => event.startsWith("author "))).toEqual(["author widget work:c1"]);
    });

    test("only the enabled, unexpired account on the declared mount qualifies, regardless of defaults and bindings", async () => {
      const other = { ...team, mount: "other", connectionId: "other:c2" };
      const disabled = { ...team, enabled: [{ ...orgType, resourceType: "repository" }] };
      const expired = { ...team, connectionId: "work:expired", expiresAt: e.Option.some(1) };
      const { result, events, questions } = await preflight({
        ...scenario,
        catalog: {
          ...studio,
          connectors: [
            { ...host, connections: [disabled, personal, expired] },
            { ...host, mount: "other", connections: [other] },
          ],
          defaults: { "git-host": { ...other, provider: "git-host", source: "configured" } },
          bindings: [{ ...other, provider: "git-host", scopeKind: "repository", scopeId: "acme/widget", resource: e.Option.none() }],
        },
      });
      if (e.Result.isFailure(result)) throw result.failure;
      expect(questions).toEqual([]);
      expect(events).toEqual(["tree widget", "tree gadget", "discover studio", "author widget work:c1", "author gadget work:c1"]);
      expect(result.success.repositories.map(({ gitIdentity }) => gitIdentity)).toEqual([first, first]);
      expect(JSON.stringify(result.success)).not.toContain("private-test-session");
    });

    test.each([
      { name: "noninteractive", maybeAnswer: e.Option.none<string>() },
      { name: "cancelled", maybeAnswer: e.Option.some("") },
      { name: "partial", maybeAnswer: e.Option.some("1") },
      { name: "out of range", maybeAnswer: e.Option.some("1 3") },
      { name: "extra", maybeAnswer: e.Option.some("1 2 1") },
      { name: "invalid", maybeAnswer: e.Option.some("1 2x") },
    ])("a $name review leaves the checkout untouched and reads no authors", async ({ name, maybeAnswer }) => {
      const directory = monorepo({ name: "git-review-" + name.replaceAll(" ", "-"), submodules: [] });
      const files = ["config", "index"].map((entry) => path.join(directory, ".git", entry));
      const before = files.map((file) => readFileSync(file));
      const { result, events, questions } = await preflight({ ...scenario, request: { ...loadWidget, directory }, catalog: multiple, maybeAnswer });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(questions).toHaveLength(e.Option.isSome(maybeAnswer) ? 1 : 0);
      expect(events.some((event) => event.startsWith("author "))).toBe(false);
      expect(files.map((file) => readFileSync(file))).toEqual(before);
      expect(existsSync(path.join(directory, "packages"))).toBe(false);
      expect(existsSync(path.join(directory, ".gitmodules"))).toBe(false);
      expect(status(directory)).toBe("");
    });

    test("a late unknown owner stops the entire inventory before connection discovery or author reads", async () => {
      const { result, events } = await preflight({
        ...scenario,
        source: {
          ...reader,
          *checkoutTree(input) {
            const tree = yield* reader.checkoutTree(input);
            return { ...tree, gitlinks: [{ path: "library", repo: new RepoIdentifier("unknown", "library"), commit: pin }] };
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: "No matching organization" } });
      expect(events).toEqual(["tree widget"]);
    });

    test.each([
      { name: "other organization", catalog: games },
      { name: "no declaration", catalog: { ...studio, declaredResources: [] } },
      { name: "wildcard", catalog: { ...studio, declaredResources: [{ ...declaration, id: "*" }] } },
      { name: "conflicting mounts", catalog: { ...studio, declaredResources: [declaration, { ...declaration, connectorMount: "other" }] } },
      { name: "missing connector", catalog: { ...studio, connectors: [] } },
      { name: "wrong provider", catalog: { ...studio, connectors: [{ ...host, providers: [] }] } },
      { name: "disconnected", catalog: withConnections([]) },
      { name: "disabled", catalog: withConnections([{ ...personal, enabled: [{ ...orgType, resourceType: "repository" }] }]) },
      { name: "ambiguous empty grants", catalog: withConnections([personal, { ...team, enabled: [] }]) },
      { name: "duplicate connection", catalog: withConnections([personal, personal]) },
      { name: "wrong mount", catalog: withConnections([{ ...personal, mount: "other" }]) },
      { name: "alias", catalog: withConnections([{ ...personal, connectionId: "github.personal" }]) },
      { name: "wrong ID prefix", catalog: withConnections([{ ...personal, connectionId: "other:c1" }]) },
      { name: "credential in label", catalog: withConnections([personal, { ...team, ref: "private-test-session" }]) },
      { name: "malformed ID", catalog: withConnections([{ ...personal, connectionId: "work:c1:extra" }]) },
    ])("discovery refuses $name without an author read", async ({ catalog }) => {
      const { result, events } = await preflight({ ...scenario, catalog });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(events).toEqual(["tree widget", "tree gadget", "discover studio"]);
    });

    test("the review quotes unsafe labels and preserves the chosen canonical connection across reordering", async () => {
      const unsafe = { ...team, ref: "github.\u001b[2J\nfake", account: { ...team.account, name: "Ari\u202e\u009b\u2028Li" } };
      const { result, questions } = await preflight({
        ...scenario,
        catalog: withConnections([personal, unsafe]),
        maybeAfterReview: e.Option.some(withConnections([unsafe, personal])),
        maybeAnswer: e.Option.some("2 1"),
      });
      if (e.Result.isFailure(result)) throw result.failure;
      expect(questions).toHaveLength(1);
      for (const unsafeText of ["\u001b", "\u202e", "\u009b", "\u2028", "\nfake", "work:c2"]) expect(questions.join("")).not.toContain(unsafeText);
      expect(questions.join("")).toContain("github.\\u001b[2J\\nfake");
      expect(result.success.repositories.map(({ connectionId }) => connectionId)).toEqual(["work:c2", "work:c1"]);
    });

    test.each([
      { name: "disconnected", afterReview: studio },
      { name: "expired", afterReview: withConnections([personal, { ...team, expiresAt: e.Option.some(1) }]) },
      { name: "explicitly disabled", afterReview: withConnections([personal, { ...team, enabled: [], enabledRestricted: true }]) },
      { name: "ambiguous", afterReview: withConnections([personal, { ...team, enabled: [] }]) },
      { name: "replaced", afterReview: withConnections([personal, { ...team, account: { ...team.account, id: "replacement" } }]) },
      { name: "disabled", afterReview: withConnections([personal, { ...team, enabled: [{ provider: "other", resourceType: "organization" }] }]) },
    ])("a $name account during review cannot fall back to another connection", async ({ afterReview }) => {
      const { result, events } = await preflight({
        ...scenario,
        catalog: multiple,
        maybeAfterReview: e.Option.some(afterReview),
        maybeAnswer: e.Option.some("1 2"),
      });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(events.some((event) => event.startsWith("author "))).toBe(false);
    });

    test.each([{ switchAt: "discovery" }, { switchAt: "review" }, { switchAt: "author" }] as const)(
      "a session change during $switchAt invalidates the entire plan",
      async ({ switchAt }) => {
        const { result, events } = await preflight({ ...scenario, catalog: multiple, maybeAnswer: e.Option.some("1 2"), switchAt });
        expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("same personal Jive sign-in") } });
        expect(events.filter((event) => event.startsWith("author "))).toHaveLength(switchAt === "author" ? 1 : 0);
      },
    );

    test.each([
      { name: "canonical ID", echo: { connectionId: team.connectionId } },
      { name: "mount", echo: { mount: "other" } },
    ])("author lookup refuses a different $name", async ({ echo }) => {
      const { result, events } = await preflight({
        ...scenario,
        source: {
          ...reader,
          *author({ selection }) {
            return e.Result.succeed({ ...selection, ...echo, gitIdentity: first });
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("connection changed") } });
      expect(events.filter((event) => event.startsWith("author "))).toEqual(["author widget work:c1"]);
    });

    test("a failed lookup names the connection and repository without exposing a raw server refusal", async () => {
      const { result } = await preflight({
        ...scenario,
        source: {
          ...reader,
          *author() {
            return yield* new BadPreconditionsError({ cause: "secret", fix: "secret" });
          },
        },
      });
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { cause: expect.stringContaining('lookup failed for acme/widget in "studio" at "." using "github.personal"') },
      });
      expect(JSON.stringify(result)).not.toContain("secret");
    });

    test("two owners in the same organization use their own mounts in one review", async () => {
      const sister = new RepoIdentifier("sister", "gadget");
      const alternate = {
        ...host,
        mount: "alternate",
        connections: [personal, team].map((connection) => ({
          ...connection,
          mount: "alternate",
          connectionId: connection.connectionId.replace("work:", "alternate:"),
        })),
      };
      const { result, questions, events } = await preflight({
        ...scenario,
        catalog: {
          ...multiple,
          declaredResources: [declaration, { ...declaration, connectorMount: "alternate", id: sister.org }],
          connectors: [...multiple.connectors, alternate],
        },
        maybeAnswer: e.Option.some("1 2"),
        source: {
          ...reader,
          *checkoutTree(input) {
            const tree = yield* reader.checkoutTree(input);
            return { ...tree, gitlinks: tree.gitlinks.map((link) => ({ ...link, repo: sister })) };
          },
        },
      });
      if (e.Result.isFailure(result)) throw result.failure;
      expect(questions).toHaveLength(1);
      expect(questions.join("")).toContain("sister/gadget");
      expect(events.filter((event) => event.startsWith("discover "))).toEqual(["discover studio", "discover studio"]);
      expect(result.success.repositories.map(({ connectionId }) => connectionId)).toEqual(["work:c1", "alternate:c2"]);
    });

    test("pkg load uses the index pin for a deinitialized package and refuses a conflicting retained origin", async () => {
      const relativePath = "packages/@acme/widget";
      const root = monorepo({ name: "git-plan-retained", submodules: [{ path: relativePath, url: acme("widget") }] });
      const commit = sh(["git", "rev-parse", ":" + relativePath], root);
      sh(["git", "submodule", "deinit", "-f", "--", relativePath], root);
      const request = { _tag: "Load", directory: root, repo: widgetRepo } as const;
      const { result } = await preflight({ ...scenario, request });
      if (e.Result.isFailure(result)) throw result.failure;
      expect(result.success.maybeRoot).toEqual(e.Option.some(path.join(root, relativePath)));
      expect(result.success.repositories.map((entry) => entry.maybeCommit)).toEqual([e.Option.some(commit), e.Option.some(pin)]);
      const config = path.join(root, ".git", "modules", relativePath, "config");
      sh(["git", "config", "-f", config, "remote.origin.url", acme("other")], root);
      const changed = await preflight({ ...scenario, request });
      expect(e.Result.isFailure(changed.result)).toBe(true);
      expect(changed.owners).toEqual([]);
      expect(existsSync(path.join(root, relativePath, ".git"))).toBe(false);
    });

    test("a symbolic link cannot redirect an indexed checkout", async () => {
      const root = monorepo({ name: "git-plan-symlink", submodules: [{ path: "widget", url: acme("widget") }] });
      sh(["git", "submodule", "deinit", "-f", "--", "widget"], root);
      const location = path.join(root, "widget");
      rmSync(location, { recursive: true, force: true });
      symlinkSync(path.join(scratch, "widget-source"), location, "dir");
      const { result, owners } = await preflight({ ...scenario, request: { _tag: "Init", directory: root } });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(owners).toEqual([]);
    });

    test("a local author cannot substitute for an absent GitHub origin", async () => {
      const root = monorepo({ name: "git-plan-no-origin", submodules: [] });
      sh(["git", "remote", "remove", "origin"], root);
      const { result, owners } = await preflight({ ...scenario, request: { _tag: "Init", directory: root } });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(owners).toEqual([]);
      expect(gitConfigIn(root, "user.email")).toBe(persona.email);
    });

    test("a different repository under the same owner cannot supply an author", async () => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: scratch, repo: widgetRepo },
        source: {
          ...reader,
          *author({ selection }) {
            return e.Result.succeed({ ...selection, repo: gadgetRepo, gitIdentity: first });
          },
        },
      });
      expect(e.Result.isFailure(result)).toBe(true);
    });

    test("an author read cannot change the signing organization", async () => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: scratch, repo: widgetRepo },
        source: {
          ...reader,
          *author({ selection }) {
            return e.Result.succeed({ ...selection, organization: "games", gitIdentity: first });
          },
        },
      });
      expect(e.Result.isFailure(result)).toBe(true);
    });

    const child = { repo: gadgetRepo, path: "gadget", commit: pin };
    test.each([
      { name: "truncated metadata", complete: false, gitlinks: [] },
      { name: "an unpinned child", complete: true, gitlinks: [{ ...child, commit: "HEAD" }] },
      { name: "a path escaping the checkout", complete: true, gitlinks: [{ ...child, path: "../outside" }] },
      { name: "an absolute path", complete: true, gitlinks: [{ ...child, path: "/outside" }] },
      { name: "a drive path", complete: true, gitlinks: [{ ...child, path: "C:\\outside" }] },
      { name: "a Git directory", complete: true, gitlinks: [{ ...child, path: "child/.GIT/config" }] },
      { name: "a Git directory alias", complete: true, gitlinks: [{ ...child, path: ".git./config" }] },
      { name: "a control character", complete: true, gitlinks: [{ ...child, path: "foo\tbar" }] },
      { name: "duplicate destinations", complete: true, gitlinks: [child, { ...child, path: "Gadget" }] },
      { name: "overlapping destinations", complete: true, gitlinks: [child, { ...child, path: "gadget/nested" }] },
    ])("pkg load refuses $name before reading the child", async ({ complete, gitlinks }) => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: scratch, repo: widgetRepo },
        source: {
          ...reader,
          *checkoutTree({ repo, organization }) {
            expect(repo).toEqual(widgetRepo);
            return { repo, organization, complete, commit: tip, gitlinks };
          },
        },
      });
      expect(e.Result.isFailure(result)).toBe(true);
      expect(existsSync(path.join(scratch, "widget"))).toBe(false);
    });

    test("pkg load refuses a mismatched commit before creating a checkout outside a workspace", async () => {
      const { result } = await preflight({
        ...scenario,
        request: { _tag: "Load", directory: scratch, repo: widgetRepo },
        source: {
          ...reader,
          *checkoutTree(selection) {
            return { ...(yield* reader.checkoutTree(selection)), commit: tip };
          },
        },
      });
      expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining("acme/gadget") } });
      expect(existsSync(path.join(scratch, "widget"))).toBe(false);
    });
  });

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
