import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { currentEnvironment, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { BunImpl } from "@/modules/bun/impl";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import type { ShellCommand } from "@/modules/command-echo/shell-command";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { repoOfGitHubRemote } from "./github-remote";
import { GitImpl } from "./impl";
import type { IGit } from "./interface";

/** What jive reads from real repositories in a scratch folder, and the git commands it would run against GitHub, which are only recorded. */

setDefaultTimeout(30_000);
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jg-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const root = path.join(scratch, "workspace");
beforeEach(() => {
  for (const list of [echoed, ran]) list.length = 0;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  git(root, "init", "-q");
});

function git(directory: string, ...args: ReadonlyArray<string>): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
    { cwd: directory, env: currentEnvironment(), stdout: "pipe", stderr: "pipe" },
  );
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

const echoed = e.Array.empty<ShellCommand>();
const ran = e.Array.empty<{ readonly args: ReadonlyArray<string>; readonly directory: string }>();
const layerOn = (platform: ReturnType<typeof OSPlatformImpl.mockLayer>) =>
  e.pipe(
    GitImpl.Layer,
    e.Layer.provide(
      ToolStateImpl.mockLayer({
        *assertInWorkspace() {
          return { workspaceRoot: root };
        },
      }),
    ),
    e.Layer.provide(BunImpl.mockLayer({})),
    e.Layer.provide(
      CommandEchoImpl.mockLayer({
        *show(command) {
          echoed.push(command);
        },
      }),
    ),
    e.Layer.provide(platform),
    e.Layer.provide(BunServices.layer),
  );
const host = e.Effect.runSync(
  e.pipe(
    e.Effect.gen(function* () {
      return yield* OSPlatform;
    }),
    e.Effect.provide(OSPlatformImpl.Layer),
  ),
);
const installed = {
  *getCurrentDirectory() {
    return root;
  },
  *getExecutablePath() {
    return "/opt/a b/bin/jive";
  },
};
/** Git as it is. */
const real = layerOn(
  OSPlatformImpl.mockLayer({
    ...installed,
    *spawnProcess(input) {
      return yield* host.spawnProcess(input);
    },
  }),
);
/** Git that runs nothing: each command is recorded, and answers with nothing. */
const recorded = layerOn(
  OSPlatformImpl.mockLayer({
    ...installed,
    *spawnProcess({ args, maybeCwd }) {
      ran.push({ args, directory: e.Option.getOrElse(maybeCwd, () => "none") });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  }),
);
const use = <A, E>(ask: (git: IGit) => EffectGen<A, E>, layer = real) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* ask(yield* modules.git);
      }),
      e.Effect.provide(layer),
    ),
  );

const GITMODULES = `[submodule "packages/@acme/widget"]
	path = packages/@acme/widget
	url = https://github.com/acme/widget
[submodule "a.path b"]
	path = packages/other name
	url = git@github.com:zoo/other.git
[submodule "elsewhere"]
	path = packages/elsewhere
	url = https://gitlab.com/acme/elsewhere
[submodule "no-path"]
	url = https://github.com/acme/no-path
[submodule "no-url"]
	path = packages/no-url
[submodule "ssh"]
	path = packages/ssh
	url = ssh://git@github.com/acme/ssh/
`;
const TWICE = `[submodule "twice"]
	path = packages/first
	url = https://github.com/acme/first
	path = packages/twice
	url = https://github.com/acme/twice
`;

describe("the workspace's .gitmodules", () => {
  test("names the GitHub repositories that have a path and a URL, the last of each counting", async () => {
    writeFileSync(path.join(root, ".gitmodules"), GITMODULES + TWICE);
    expect(await use((git) => git.localOrgs())).toEqual(["acme", "zoo"]);
    expect((await use((git) => git.localRepos("acme"))).map(String)).toEqual(["@acme/ssh", "@acme/twice", "@acme/widget"]);
    for (const { repo, submoduleName, relativePath } of [
      { repo: new RepoIdentifier("zoo", "other"), submoduleName: "a.path b", relativePath: "packages/other name" },
      { repo: new RepoIdentifier("acme", "twice"), submoduleName: "twice", relativePath: "packages/twice" },
    ]) {
      const absolutePath = path.join(root, relativePath);
      mkdirSync(path.join(absolutePath, ".git"), { recursive: true });
      expect(await use((git) => git.loadedRepository(repo))).toEqual({ repo, submoduleName, location: { relativePath, absolutePath } });
    }
  });

  test("names one that isn't checked out, which nothing can be done in yet", async () => {
    writeFileSync(path.join(root, ".gitmodules"), GITMODULES);
    const outcome = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.loadedRepository(new RepoIdentifier("acme", "widget"))));
    });
    expect(outcome).toEqual(
      new BadPreconditionsError({
        cause: "@acme/widget is a submodule at packages/@acme/widget, but it isn't checked out",
        fix: "Run `jive init`, which checks out every submodule",
      }),
    );
  });

  test("that isn't there names none", async () => {
    expect(await use((git) => git.localOrgs())).toEqual([]);
    expect(await use((git) => git.useHttpsSubmoduleUrls(root))).toBe(0);
  });

  test("has its GitHub URLs moved to https, and nothing else changed", async () => {
    writeFileSync(path.join(root, ".gitmodules"), GITMODULES);
    expect(await use((git) => git.useHttpsSubmoduleUrls(root))).toBe(2);
    expect(readFileSync(path.join(root, ".gitmodules"), "utf8")).toBe(
      GITMODULES.replace("git@github.com:zoo/other.git", "https://github.com/zoo/other").replace(
        "ssh://git@github.com/acme/ssh/",
        "https://github.com/acme/ssh",
      ),
    );
    expect(await use((git) => git.useHttpsSubmoduleUrls(root))).toBe(0);
  });
});

describe("the GitHub owner of a repository", () => {
  test("uses the repository's own origin, ignoring other remotes and inherited configuration", async () => {
    const config = path.join(scratch, "shared.gitconfig");
    writeFileSync(config, '[remote "origin"]\n\turl = https://github.com/shared/widget\n');
    const maybeOriginal = e.Option.fromUndefinedOr(process.env["GIT_CONFIG_GLOBAL"]);
    process.env["GIT_CONFIG_GLOBAL"] = config;
    try {
      git(root, "config", "--local", "remote.upstream.url", "git@github.com:upstream/widget");
      git(root, "config", "--local", "include.path", config);
      expect(await use((git) => git.gitHostOrganization(root))).toEqual(e.Option.none());
      git(root, "config", "--local", "remote.origin.url", "git@github.com:owner/widget.git");
      expect(await use((git) => git.gitHostOrganization(root))).toEqual(e.Option.some("owner"));
    } finally {
      if (e.Option.isSome(maybeOriginal)) process.env["GIT_CONFIG_GLOBAL"] = maybeOriginal.value;
      else delete process.env["GIT_CONFIG_GLOBAL"];
    }
  });

  test.each([
    { urls: [""] },
    { urls: ["https://gitlab.com/acme/widget"] },
    { urls: ["https://github.com/acme"] },
    { urls: ["https://github.com/owner/name?token=hidden"] },
    { urls: ["git@github.com:one/widget", "git@github.com:two/widget"] },
    { urls: ["git@github.com:one/widget", "git@github.com:one/widget"] },
  ])("refuses invalid or repeated origin URLs $urls", async ({ urls }) => {
    for (const url of urls) git(root, "config", "--local", "--add", "remote.origin.url", url);
    const failure = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.gitHostOrganization(root)));
    });
    expect(failure.cause).toBe(`The origin in ${root} must name one GitHub repository`);
  });

  test("a Git failure cannot look like an empty repository", async () => {
    const failure = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.gitHostOrganization(scratch)));
    });
    expect(failure.cause).toContain("Git could not read the origin");
  });

  test("a repository without an origin gets only the local author identity", async () => {
    const identity = { name: "Ada", email: "ada@example.com" };
    const before = git(root, "config", "--local", "--list");
    await use((git) => git.configureIdentity(root, identity));
    expect(await use((git) => git.localIdentity(root))).toEqual(e.Option.some(identity));
    expect(git(root, "config", "--local", "--list")).toBe(`${before}\nuser.name=Ada\nuser.email=ada@example.com`);
  });
});

describe("the repositories in a workspace", () => {
  const commitIn = (directory: string) => {
    mkdirSync(directory, { recursive: true });
    git(directory, "init", "-q");
    git(directory, "commit", "-q", "--allow-empty", "-m", "first");
  };

  test("are the root, its submodules, and the ones git doesn't track, nearest first", async () => {
    const source = path.join(scratch, "source");
    commitIn(source);
    git(root, "submodule", "add", "-q", source, "packages/sub");
    commitIn(path.join(root, "loose"));
    commitIn(path.join(root, "packages/sub/deep"));
    commitIn(path.join(root, "loose/deeper"));
    git(path.join(root, "loose/deeper"), "config", "--local", "gpg.ssh.program", "/opt/bin/jive-ssh-sign");
    mkdirSync(path.join(root, "plain"));
    writeFileSync(path.join(root, "plain/file"), "");
    const within = (all: ReadonlyArray<string>) => all.map((directory) => path.relative(root, directory));
    expect(within(await use((git) => git.repositoriesUnder(root, { includeUnconfiguredNested: true })))).toEqual([
      "",
      "packages/sub",
      "loose",
      "packages/sub/deep",
      "loose/deeper",
    ]);
    // One jive hasn't set up, and so what is inside it, is left alone.
    expect(within(await use((git) => git.repositoriesUnder(root, { includeUnconfiguredNested: false })))).toEqual(["", "packages/sub"]);
    git(path.join(root, "loose"), "config", "--local", "gpg.ssh.program", "/opt/bin/jive-ssh-sign");
    expect(within(await use((git) => git.repositoriesUnder(root, { includeUnconfiguredNested: false })))).toEqual([
      "",
      "packages/sub",
      "loose",
      "loose/deeper",
    ]);
  });

  test.each([
    { name: "an unsupported Git host", url: "https://gitlab.com/owner/child", owners: [] },
    { name: "an unresolved GitHub owner", url: "https://github.com/owner/child", owners: ["owner"] },
  ])("stops before fetching a missing child with $name", async ({ url, owners }) => {
    const source = path.join(scratch, "missing-source");
    rmSync(source, { recursive: true, force: true });
    commitIn(source);
    git(root, "submodule", "add", "-q", source, "child");
    git(root, "submodule", "deinit", "-f", "child");
    git(root, "config", "-f", ".gitmodules", "submodule.child.url", url);
    const asked = e.Array.empty<string>();
    function* resolve(owner: string): EffectGen<string, BadPreconditionsError> {
      asked.push(owner);
      return yield* new BadPreconditionsError({ cause: "No organization grants access", fix: "Check membership" });
    }
    const failure = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }, resolve)));
    });
    expect(failure._tag).toBe("BadPreconditionsError");
    expect(asked).toEqual([...owners]);
    expect(echoed).toEqual([]);
  });

  test("each missing child resolves its own GitHub owner, including under a checked-out submodule", async () => {
    const inner = path.join(scratch, "inner");
    const outer = path.join(scratch, "outer");
    commitIn(inner);
    commitIn(outer);
    git(outer, "submodule", "add", "-q", inner, "nested one");
    git(outer, "config", "-f", ".gitmodules", "submodule.nested one.url", "https://github.com/second-owner/inner");
    git(outer, "add", ".gitmodules");
    git(outer, "commit", "-q", "-m", "second");
    git(root, "submodule", "add", "-q", outer, "here");
    git(root, "submodule", "add", "-q", inner, "gone");
    git(root, "submodule", "deinit", "-f", "gone");
    git(root, "config", "-f", ".gitmodules", "submodule.gone.url", "https://github.com/first-owner/inner");
    const allowed = {
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "protocol.file.allow",
      GIT_CONFIG_VALUE_0: "always",
      GIT_CONFIG_KEY_1: `url.file://${scratch}/.insteadOf`,
      GIT_CONFIG_VALUE_1: "https://github.com/first-owner/",
      GIT_CONFIG_KEY_2: `url.file://${scratch}/.insteadOf`,
      GIT_CONFIG_VALUE_2: "https://github.com/second-owner/",
    };
    const owners = e.Array.empty<string>();
    function* resolve(owner: string): EffectGen<string, BadPreconditionsError> {
      owners.push(owner);
      return owner === "first-owner" ? "acme" : "second";
    }
    const original = currentEnvironment();
    Object.assign(process.env, allowed);
    try {
      expect(await use((git) => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }, resolve))).toEqual({ rewritten: 0, checkedOut: 2 });
      expect(await use((git) => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }, resolve))).toEqual({ rewritten: 0, checkedOut: 0 });
      expect(owners).toEqual(["first-owner", "second-owner"]);
    } finally {
      for (const name of Object.keys(allowed)) {
        const maybeOriginal = e.Record.get(original, name);
        if (e.Option.isSome(maybeOriginal)) process.env[name] = maybeOriginal.value;
        else delete process.env[name];
      }
    }
    expect(git(path.join(root, "here/nested one"), "rev-parse", "HEAD")).toBe(git(inner, "rev-parse", "HEAD"));
    const fetches = echoed.filter((command) => command.arguments.includes("update"));
    expect(fetches).toHaveLength(2);
    for (const { child, organization } of [
      { child: "gone", organization: "acme" },
      { child: "nested one", organization: "second" },
    ]) {
      const fetch = e.Option.getOrThrow(e.Array.findFirst(fetches, (command) => command.arguments.includes(child)));
      expect(fetch.optionLines).toContainEqual(["-c", `core.sshCommand='/opt/a b/bin/jive' org ${organization} ssh`]);
    }
  });
});

test("repository settings retain the selected organization for SSH and signing when the command path has spaces", async () => {
  const publicKeyFile = path.join(scratch, ".jive", "ssh", "orgs", "acme.pub");
  await use((git) =>
    git.configureRepository({
      repository: root,
      settings: {
        organizationKey: { organization: "acme", publicKey: "ssh-ed25519 AAAA jive.sh", publicKeyFile },
        gitIdentity: { name: "Ada", email: "ada@example.com" },
      },
    }),
  );
  expect(git(root, "config", "--local", "--get", "core.sshCommand")).toBe("'/opt/a b/bin/jive' org acme ssh");
  expect(git(root, "config", "--local", "--get", "gpg.ssh.program")).toBe("/opt/a b/bin/jive-ssh-sign");
  expect(git(root, "config", "--local", "--get", "user.signingKey")).toBe(publicKeyFile);
});

test("a clone uses the resolved Jive organization even when it differs from the GitHub owner", async () => {
  await use((git) => git.clone({ repo: new RepoIdentifier("acme", "widget"), directory: path.join(scratch, "elsewhere", "widget") }, "team"), recorded);
  const settings = ["core.sshCommand='/opt/a b/bin/jive' org team ssh", "ssh.variant=ssh", "url.git@github.com:.insteadOf=https://github.com/"];
  const words = ["clone", "https://github.com/acme/widget", path.join(scratch, "elsewhere", "widget")];
  expect(ran).toEqual([{ args: [...settings.flatMap((setting) => ["-c", setting]), ...words], directory: path.join(scratch, "elsewhere") }]);
  expect(echoed).toEqual([
    { program: "git", optionLines: [["-C", path.join(scratch, "elsewhere")], ...settings.map((setting) => ["-c", setting])], arguments: words },
  ]);
});

test.each([
  { url: "https://github.com/acme/widget", names: "@acme/widget" },
  { url: " https://github.com/acme/widget.git/ \n", names: "@acme/widget" },
  { url: "git@github.com:acme/widget.git", names: "@acme/widget" },
  { url: "ssh://git@github.com/acme/wid.get", names: "@acme/wid.get" },
  { url: "https://github.com/acme", names: "none" },
  { url: "https://github.com/../widget", names: "none" },
  { url: "https://github.com/acme/..", names: "none" },
  { url: "git@github.com:bad owner/widget", names: "none" },
  { url: "https://github.com/acme/widget/tree", names: "none" },
  { url: "https://github.com.example/acme/widget", names: "none" },
  { url: "http://github.com/acme/widget", names: "none" },
  { url: "", names: "none" },
])("the GitHub repository $url names", ({ url, names }) => {
  expect(e.Option.match(repoOfGitHubRemote(url), { onNone: () => "none", onSome: String })).toBe(names);
});

describe("unloading a submodule", () => {
  const repo = new RepoIdentifier("acme", "widget");
  const relative = "packages/@acme/widget";
  const checkout = path.join(root, relative);
  const loaded = { repo, submoduleName: relative, location: { absolutePath: checkout, relativePath: relative } };
  const database = path.join(root, ".git", "modules", relative);
  const source = path.join(scratch, "widget-source");
  const manifest = path.join(checkout, "package.json");
  const metadata = path.join(root, ".gitmodules");
  const workspaceLock = path.join(root, ".git", "index.lock");

  beforeEach(() => {
    if (!existsSync(source)) {
      mkdirSync(source);
      git(source, "init", "-q");
      writeFileSync(path.join(source, "package.json"), '{"name":"@acme/widget"}\n');
      writeFileSync(path.join(source, ".gitignore"), ".private/\n");
      mkdirSync(path.join(source, "src"));
      writeFileSync(path.join(source, "src", "index.ts"), "export {}\n");
      git(source, "add", ".");
      git(source, "commit", "-qm", "original");
    }
    git(root, "submodule", "add", "-q", source, relative);
    git(root, "config", "-f", ".gitmodules", `submodule.${relative}.url`, "https://github.com/acme/widget");
    git(root, "add", ".gitmodules");
    git(root, "commit", "-qm", "workspace");
  });

  const snapshot = () =>
    [
      metadata,
      path.join(root, ".git", "index"),
      path.join(root, ".git", "config"),
      path.join(checkout, ".git"),
      manifest,
      ...["HEAD", "config", "index"].map((name) => path.join(database, name)),
    ].map((file) => readFileSync(file));

  async function refused() {
    const before = snapshot();
    const operations: ReadonlyArray<"checkSubmoduleRemoval" | "removeSubmodule"> = ["checkSubmoduleRemoval", "removeSubmodule"];
    for (const operation of operations) {
      const failure = await use(function* (service) {
        return yield* e.Effect.flip(e.Effect.gen(() => service[operation](loaded)));
      });
      expect(failure).toBeInstanceOf(BadPreconditionsError);
      expect(snapshot()).toEqual(before);
    }
    expect(echoed).toEqual([]);
  }

  test.each([
    { change: "tracked", prepare: () => writeFileSync(manifest, "edit") },
    {
      change: "staged",
      prepare: () => {
        writeFileSync(manifest, "staged");
        git(checkout, "add", "package.json");
      },
    },
    {
      change: "assume-unchanged",
      prepare: () => {
        git(checkout, "update-index", "--assume-unchanged", "package.json");
        writeFileSync(manifest, "hidden");
      },
    },
    {
      change: "skip-worktree",
      prepare: () => {
        git(checkout, "update-index", "--skip-worktree", "package.json");
        writeFileSync(manifest, "hidden");
      },
    },
    { change: "a checkout lock", prepare: () => writeFileSync(path.join(database, "index.lock"), "busy") },
    { change: "a .gitmodules lock", prepare: () => writeFileSync(metadata + ".lock", "busy") },
    { change: "an uncommitted registration", prepare: () => git(root, "config", "-f", ".gitmodules", "submodule.extra.path", "packages/new") },
    {
      change: "a second path",
      prepare: () => {
        git(root, "config", "-f", ".gitmodules", "--add", `submodule.${relative}.path`, relative);
        git(root, "commit", "-qam", "duplicate");
      },
    },
    {
      change: "a second name for the same path",
      prepare: () => {
        git(root, "config", "-f", ".gitmodules", "submodule.alias.path", "./" + relative);
        git(root, "config", "-f", ".gitmodules", "submodule.alias.url", "https://github.com/acme/alias");
        git(root, "commit", "-qam", "alias");
      },
    },
    {
      change: "an ambiguous repository",
      prepare: () => {
        git(root, "config", "-f", ".gitmodules", "submodule.other.url", "https://github.com/acme/widget.git");
        git(root, "config", "-f", ".gitmodules", "submodule.other.path", "packages/other");
        git(root, "commit", "-qam", "duplicate");
      },
    },
    { change: "a second repository embedded in a tracked directory", prepare: () => git(path.join(checkout, "src"), "init", "-q") },
  ])("refuses $change without changing either repository", async ({ prepare }) => {
    prepare();
    await refused();
  });

  test("a locked workspace and a retry after a new edit both preserve the checkout", async () => {
    writeFileSync(workspaceLock, "busy");
    await refused();
    expect(readFileSync(workspaceLock, "utf8")).toBe("busy");
    rmSync(workspaceLock);
    const edit = path.join(checkout, "untracked.ts");
    writeFileSync(edit, "new work");
    await refused();
    expect(readFileSync(edit, "utf8")).toBe("new work");
  });

  test("a second clean checkout cannot replace the one selected before unlinking", async () => {
    const other = "packages/other";
    git(root, "submodule", "add", "-q", source, other);
    const setUrl = (name: string, project: string) => git(root, "config", "-f", ".gitmodules", `submodule.${name}.url`, `https://github.com/acme/${project}`);
    setUrl(other, "other");
    git(root, "commit", "-qam", "second checkout");
    expect(await use((service) => service.loadedRepository(repo))).toEqual(loaded);
    await use((service) => service.checkSubmoduleRemoval(loaded));

    setUrl(relative, "other");
    setUrl(other, "widget");
    git(root, "commit", "-qam", "swap registrations");
    const replacement = await use((service) => service.loadedRepository(repo));
    expect(replacement.location.relativePath).toBe(other);
    await use((service) => service.checkSubmoduleRemoval(replacement));
    await refused();
    expect(git(path.join(root, other), "rev-parse", "HEAD")).toBe(git(checkout, "rev-parse", "HEAD"));
  });

  test("checks ignored files again after a successful preflight", async () => {
    await use((service) => service.checkSubmoduleRemoval(loaded));
    mkdirSync(path.join(checkout, ".private"));
    const edit = path.join(checkout, ".private", "notes");
    writeFileSync(edit, "local");
    await refused();
    expect(readFileSync(edit, "utf8")).toBe("local");
  });

  test("protects an ignored file inside a nested submodule even when Git ignores the submodule", async () => {
    git(checkout, "submodule", "add", "-q", source, "nested");
    git(checkout, "commit", "-qm", "nested");
    git(root, "commit", "-qam", "update link");
    git(checkout, "config", "submodule.nested.ignore", "all");
    const nested = path.join(checkout, "nested");
    await use((service) => service.checkSubmoduleRemoval(loaded));
    mkdirSync(path.join(nested, ".private"));
    const edit = path.join(nested, ".private", "notes");
    writeFileSync(edit, "nested work");
    await refused();
    expect(readFileSync(edit, "utf8")).toBe("nested work");
    expect(git(nested, "rev-parse", "HEAD")).toBe(git(source, "rev-parse", "HEAD"));
  });

  test("keeps a nested linked worktree, its Git pointer and its edits", async () => {
    const nested = path.join(checkout, ".private", "worktree");
    git(checkout, "worktree", "add", "-q", "--detach", nested, "HEAD");
    const pointer = readFileSync(path.join(nested, ".git"), "utf8");
    const file = path.join(nested, "package.json");
    writeFileSync(file, "worktree edit");
    await refused();
    expect(readFileSync(file, "utf8")).toBe("worktree edit");
    expect(readFileSync(path.join(nested, ".git"), "utf8")).toBe(pointer);
    expect(git(nested, "rev-parse", "HEAD")).toBe(git(checkout, "rev-parse", "HEAD"));
  });

  test("protects an unrecorded local commit, including a detached HEAD", async () => {
    git(checkout, "checkout", "-q", "--detach");
    git(checkout, "commit", "-qm", "only here", "--allow-empty");
    const head = git(checkout, "rev-parse", "HEAD");
    git(root, "config", `submodule.${relative}.ignore`, "all");
    await refused();
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head);
    git(root, "update-index", "--cacheinfo", `160000,${head},${relative}`);
    await refused();
  });

  test("clean removal stages only the submodule removal and keeps local-only refs, objects and unrelated work", async () => {
    git(checkout, "checkout", "-qb", "unpublished");
    git(checkout, "commit", "-qm", "local", "--allow-empty");
    const local = git(checkout, "rev-parse", "HEAD");
    git(checkout, "checkout", "-q", "-");
    writeFileSync(path.join(root, "unrelated"), "keep");
    git(root, "add", "unrelated");
    mkdirSync(path.join(checkout, "node_modules"));
    const before = snapshot();
    await use((service) => service.checkSubmoduleRemoval(loaded));
    expect(snapshot()).toEqual(before);
    await use((service) => service.removeSubmodule(loaded));
    expect(echoed.map((command) => command.arguments)).toEqual([["rm", "--", relative]]);
    expect(existsSync(checkout)).toBe(false);
    expect(readFileSync(metadata, "utf8")).not.toContain(relative);
    expect(git(root, "ls-files", "--", relative)).toBe("");
    expect(git(root, "show", ":unrelated")).toBe("keep");
    expect(git(root, `--git-dir=${database}`, `--work-tree=${root}`, "rev-parse", "--verify", "refs/heads/unpublished^{commit}")).toBe(local);
  });
});
