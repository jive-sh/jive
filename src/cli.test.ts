import { afterAll, expect, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { version } from "../package.json";

/** The `jive` entrypoint run as a process, as a person runs it; none of these commands reaches a network. */

const entrypoint = path.join(import.meta.dir, "entrypoints", "jive.ts");
const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "jive-entrypoint-test-")));
// A workspace, a git repository whose .gitmodules lists one repo, not checked out.
writeFileSync(
  path.join(workspace, ".gitmodules"),
  `[submodule "packages/@acme/widget"]\n\tpath = packages/@acme/widget\n\turl = https://github.com/acme/widget\n`,
);
Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

async function jive(...args: ReadonlyArray<string>) {
  // Async spawn, so the test process stays responsive while the child runs.
  const proc = Bun.spawn(["bun", entrypoint, ...args], { cwd: workspace, env: currentEnvironment(), stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

test("--version prints the package's version", async () => {
  expect(await jive("--version")).toEqual({ exitCode: 0, stdout: `${version}\n`, stderr: "" });
});

test("--help lists the commands", async () => {
  const { exitCode, stdout } = await jive("--help");
  expect(exitCode).toBe(0);
  for (const command of ["load", "unload", "on", "login", "whoami"]) expect(stdout).toContain(command);
  // ssh runs as `jive-ssh`, and signing as `jive-ssh-sign`.
  expect(stdout).not.toMatch(/^ {2}ssh /m);
  expect(stdout).not.toMatch(/^ {2}version/m);
  // Relinking is `jive init` run again.
  expect(stdout).not.toMatch(/^ {2}link /m);
});

test("Tab answers from the workspace the shell is in", async () => {
  expect(await jive("--compgen", "on", "")).toEqual({ exitCode: 0, stdout: "acme\n", stderr: "" });
});

test("no test can open a browser: the openers a sign-in would run refuse", () => {
  // jive spawns with `process.env` (jive-abstract-library's spawnProcess), so this is the PATH its opener is found on.
  for (const opener of ["open", "xdg-open"]) {
    const { PATH, HOME } = e.Schema.decodeUnknownSync(e.Schema.Struct({ PATH: e.Schema.String, HOME: e.Schema.String }))(process.env);
    expect(e.Option.exists(e.Option.fromNullOr(Bun.which(opener, { PATH })), (resolved) => resolved.startsWith(HOME))).toBe(true);
    const run = Bun.spawnSync([opener, "https://jive.sh/login"], { env: currentEnvironment(), stdout: "pipe", stderr: "pipe" });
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
  expect(help.stdout).toStartWith("Usage: jive load <choice>\n\n`jive load <org> <repo>`: in a git repository");
  expect(help.stdout).toContain("Choices:\n  acme\n");
  expect(await jive("load", "ozyman42/workspace")).toEqual({
    exitCode: 2,
    stdout: "",
    stderr: `${help.stdout}ERROR: No access to an org named ozyman42/workspace\n`,
  });
});

test("whoami with no daemon running says so, with the fix", async () => {
  expect(await jive("whoami")).toEqual({
    exitCode: 1,
    stdout: "",
    stderr:
      "ERROR: jive's daemon is not running\nERROR: Fix: run `jive daemons` to see why; `jive upgrade` registers and starts it again, and so does logging in again\n",
  });
});
