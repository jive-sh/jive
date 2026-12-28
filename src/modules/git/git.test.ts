import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { currentEnvironment, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

  test("have every submodule that is missing checked out, and those that are there left as they are", async () => {
    const inner = path.join(scratch, "inner");
    const outer = path.join(scratch, "outer");
    commitIn(inner);
    commitIn(outer);
    git(outer, "submodule", "add", "-q", inner, "nested one");
    git(outer, "commit", "-q", "-m", "second");
    git(root, "submodule", "add", "-q", outer, "here");
    git(root, "submodule", "add", "-q", inner, "gone");
    git(root, "submodule", "deinit", "-f", "gone");
    const allowed = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
    Object.assign(process.env, allowed);
    try {
      expect(await use((git) => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }))).toEqual({ rewritten: 0, checkedOut: 2 });
      expect(await use((git) => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }))).toEqual({ rewritten: 0, checkedOut: 0 });
    } finally {
      for (const name of Object.keys(allowed)) delete process.env[name];
    }
    expect(git(path.join(root, "here/nested one"), "rev-parse", "HEAD")).toBe(git(inner, "rev-parse", "HEAD"));
  });
});

test("repository settings retain the selected organization for SSH and signing when the command path has spaces", async () => {
  const publicKeyFile = path.join(scratch, ".jive", "ssh", "orgs", "acme.pub");
  await use((git) =>
    git.configureRepository({
      repository: root,
      settings: {
        accountKey: { organization: "acme", publicKey: "ssh-ed25519 AAAA jive.sh", publicKeyFile },
        gitIdentity: { name: "Ada", email: "ada@example.com" },
      },
    }),
  );
  expect(git(root, "config", "--local", "--get", "core.sshCommand")).toBe("JIVE_SSH_ORGANIZATION=acme '/opt/a b/bin/jive-ssh'");
  expect(git(root, "config", "--local", "--get", "gpg.ssh.program")).toBe("/opt/a b/bin/jive-ssh-sign");
  expect(git(root, "config", "--local", "--get", "user.signingKey")).toBe(publicKeyFile);
});

test("a clone inherits the selected organization and quotes the SSH command path", async () => {
  await use((git) => git.clone({ repo: new RepoIdentifier("acme", "widget"), directory: path.join(scratch, "elsewhere", "widget") }), recorded);
  const settings = ["core.sshCommand='/opt/a b/bin/jive-ssh'", "ssh.variant=ssh", "url.git@github.com:.insteadOf=https://github.com/"];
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
  { url: "https://github.com/acme/widget/tree", names: "none" },
  { url: "https://github.com.example/acme/widget", names: "none" },
  { url: "http://github.com/acme/widget", names: "none" },
  { url: "", names: "none" },
])("the GitHub repository $url names", ({ url, names }) => {
  expect(e.Option.match(repoOfGitHubRemote(url), { onNone: () => "none", onSome: String })).toBe(names);
});
