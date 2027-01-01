import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { version } from "../package.json";

/** The `jive` entrypoint run as a process, as a person runs it; none of these commands reaches a network. */

// Each test starts programs, which takes long on a busy machine.
setDefaultTimeout(30_000);

const entrypoint = path.join(import.meta.dir, "entrypoints", "jive.ts");
const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "jive-entrypoint-test-")));
// A workspace, a git repository whose .gitmodules lists one repo, not checked out.
writeFileSync(
  path.join(workspace, ".gitmodules"),
  `[submodule "packages/@acme/widget"]\n\tpath = packages/@acme/widget\n\turl = https://github.com/acme/widget\n`,
);
Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

async function jiveWithEnv(extraEnv: Readonly<Record<string, string>>, ...args: ReadonlyArray<string>) {
  // Each test decides whether the CLI runs as a person or as a job, independent of the runner.
  const env = { ...currentEnvironment() };
  delete env["GITHUB_ACTIONS"];
  delete env["ACTIONS_ID_TOKEN_REQUEST_URL"];
  delete env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
  // Async spawn, so the test process stays responsive while the child runs.
  const proc = Bun.spawn(["bun", entrypoint, ...args], {
    cwd: workspace,
    env: { ...env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

async function jive(...args: ReadonlyArray<string>) {
  return await jiveWithEnv({}, ...args);
}

test("--version prints the package's version", async () => {
  expect(await jive("--version")).toEqual({ exitCode: 0, stdout: `${version}\n`, stderr: "" });
});

async function menu(path: ReadonlyArray<string>, commands: ReadonlyArray<string>) {
  const { exitCode, stdout } = await jive(...path, "--help");
  expect(exitCode).toBe(0);
  const rows = stdout.slice(stdout.indexOf("Commands:\n") + "Commands:\n".length, stdout.indexOf("\n\nFlags:")).split("\n");
  expect(stdout).toStartWith(`Usage: ${["jive", ...path].join(" ")} <command>\n\nCommands:\n`);
  expect(rows.map((row) => e.Option.getOrThrow(e.Array.head(row.trim().split(" "))))).toEqual([...commands]);
  for (const row of rows) {
    expect(row).toMatch(/^ {2}\S+ {2,}\S/);
    expect(row.length).toBeLessThanOrEqual(64);
  }
  const completion = await jive("--compgen", ...path, "");
  expect(completion.stdout).toBe(rows.map((row) => row.trim().replace(/ {2,}/, "\t") + "\n").join(""));
  return stdout;
}

test("the overview shows the v2 groups and keeps compatibility spellings out of help and Tab", async () => {
  const root = await menu([], ["daemons", "init", "org", "pkg", "upgrade", "user"]);
  expect(root).toContain("List Jive-based daemons registered on this machine");
  expect(root).toContain("Initialize a Jive repo here (Git and submodules)");
  expect(root).toContain("Manage your organizations");
});

test("package and user menus keep summaries separate from instructions", async () => {
  const pkg = await menu(["pkg"], ["create", "load", "on", "unload"]);
  expect(pkg).toContain("Create a package from an abstraction");
  expect(pkg).toContain("Load a package or repository into this workspace");
  const user = await menu(["user"], ["login", "logout", "whoami"]);
  expect(user).toContain("Show your handle, organizations and teams");
});

test("org offers init, SSH and lists connectors without a subcommand", async () => {
  await menu(["org", "acme"], ["connect", "connectors", "disconnect", "on", "ssh", "two-factor", "workflows"]);
  await menu(["org", "acme", "two-factor"], ["deny", "list"]);
  const orgHelp = await jive("org", "--help");
  expect(orgHelp.exitCode).toBe(0);
  expect(orgHelp.stdout).toContain("jive org init [--connector <system>]");
  expect(orgHelp.stdout).toContain("jive org <organization> two-factor list");
  expect(orgHelp.stdout).toContain("jive org <organization> two-factor deny <challenge-id>");
  const initHelp = await jive("org", "init", "--help");
  expect(initHelp.exitCode).toBe(0);
  expect(initHelp.stdout).toContain("--connector <value>");
  expect(initHelp.stdout).toContain("--repo <value>");
  expect(initHelp.stdout).toContain("--name <value>");
  expect(initHelp.stdout).toContain("--hosting <value>");
  expect(initHelp.stdout).toContain("--self-hosted-url <value>");
  expect(initHelp.stdout).toContain("--admin-key <value>");
  const help = await jive("org", "acme", "ssh", "--help");
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("jive org acme ssh user@host");
});

test("the overview stays compact with no arguments, -h and unknown commands", async () => {
  const help = await jive("--help");
  expect(await jive()).toEqual(help);
  expect(await jive("-h")).toEqual(help);
  const unknown = await jive("unknown-command");
  expect(unknown.exitCode).toBe(2);
  expect(unknown.stderr).toEndWith(help.stdout);
});

test("grouped help keeps package examples and the CI sign-in flag", async () => {
  expect((await jive("pkg", "create", "--help")).stdout).toContain("jive pkg create [<kind>] [--repository <owner>/<name>]");
  for (const command of [["user", "login"], ["login"]]) {
    const help = await jive(...command, "--help");
    expect(help.stdout).toMatch(/--ci\b/);
    expect(help.stdout).toContain("--cicd");
    const mixed = await jive(...command, "--ci", "--cicd");
    expect(mixed.exitCode).toBe(2);
    expect(mixed.stderr).toContain("separately");
  }
});

test("provision is no longer a command, even with valid arguments", async () => {
  const result = await jive("provision", "convex-deployment", "example");
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toStartWith("Unknown command 'provision' for 'jive'.");
});

test("init and pkg load require no organization flag or environment selection", async () => {
  for (const command of [["init"], ["pkg", "load"]]) {
    const help = await jive(...command, "--help");
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("GitHub owner");
    expect(help.stdout).not.toContain("--organization");
    expect(help.stdout).not.toContain("JIVE_SSH_ORGANIZATION");
  }
  const rejected = await jive("init", "--organization", "acme");
  expect(rejected.exitCode).toBe(2);
  expect(rejected.stderr).toContain("Unknown flag '--organization'");
});

test("workspace setup rejects both kinds of CI job before contacting the daemon or changing login state", async () => {
  const home = mkdtempSync(path.join(workspace, "ci-home-"));
  const { sessionFile } = jiveHomePaths(home);
  mkdirSync(path.dirname(sessionFile), { recursive: true, mode: 0o700 });
  for (const pipeline of [true, false]) {
    const saved = JSON.stringify({ sessionToken: "saved-session", expiresAt: Date.now() + 60_000, ...(pipeline ? { pipeline: true } : {}) }) + "\n";
    writeFileSync(sessionFile, saved, { mode: 0o600 });
    const env = { HOME: home, GITHUB_ACTIONS: pipeline ? "false" : "true" };
    for (const command of [["init"], ["load", "acme", "widget"], ["pkg", "load", "acme", "widget"]]) {
      const result = await jiveWithEnv(env, ...command);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("cannot run in a CI job");
      expect(result.stderr).not.toContain("git clone");
      expect(result.stderr).not.toContain("daemon");
      expect(result.stderr).not.toContain("saved-session");
      expect(readFileSync(sessionFile, "utf8")).toBe(saved);
    }
  }
});

test("pkg load refuses before cloning when the daemon cannot resolve the GitHub owner", async () => {
  const result = await jive("pkg", "load", "acme", "widget");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("daemon");
  expect(result.stderr).not.toContain("JIVE_SSH_ORGANIZATION");
  expect(result.stderr).not.toContain("git clone");
});

test("Tab answers from the workspace the shell is in", async () => {
  expect(await jive("--compgen", "on", "")).toEqual({ exitCode: 0, stdout: "acme\n", stderr: "" });
});

test("no test can open a browser: the openers a sign-in would run refuse", () => {
  // jive spawns with `process.env` (jive-abstract-library's spawnProcess), so this is the PATH its opener is found on.
  for (const opener of ["open", "xdg-open"]) {
    const { PATH, HOME } = e.Schema.decodeUnknownSync(e.Schema.Struct({ PATH: e.Schema.String, HOME: e.Schema.String }))(process.env);
    expect(e.Option.exists(e.Option.fromNullOr(Bun.which(opener, { PATH })), (resolved) => resolved.startsWith(HOME))).toBe(true);
    const run = Bun.spawnSync([opener, "https://jive.sh/login"], {
      env: currentEnvironment(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect({ exitCode: run.exitCode, stderr: run.stderr.toString() }).toEqual({ exitCode: 1, stderr: "tests never open a browser\n" });
  }
});

test("a refused command prints its cause and fix, without a stack, and exits 1", async () => {
  expect(await jive("on", "acme", "widget", "--", "ls")).toEqual({
    exitCode: 1,
    stdout: "",
    stderr:
      "ERROR: @acme/widget is a submodule at packages/@acme/widget, but it isn't checked out\nERROR: Fix: Run `jive init`, which checks out every submodule\n",
  });
});

test("load given anything but an org and one repo prints load's help on stderr, says when GitHub has no such org, and exits 2", async () => {
  const help = await jive("load", "--help");
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toStartWith("Usage: jive load <choice>\n\nLoad a package or repository into this workspace\n\njive load <org> <repo>");
  expect(help.stdout).toContain("Outside a repository, Jive clones it into ./<repo>.");
  expect(help.stdout).toContain("Choices:\n  acme\n");
  expect(await jive("load", "ozyman42/workspace")).toEqual({
    exitCode: 2,
    stdout: "",
    stderr: `${help.stdout}ERROR: No access to an org named ozyman42/workspace\n`,
  });
});

test("whoami with no daemon running says so, with the fix", async () => {
  // Short: the daemon's socket path must stay under macOS's 104-byte and Linux's 108-byte sun_path limit.
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jh-")));
  try {
    expect(await jiveWithEnv({ HOME: home }, "whoami")).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        "ERROR: jive's daemon is not running\nERROR: Fix: run `jive daemons` to see why; `jive upgrade` registers and starts it again, and so does logging in again\n",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
