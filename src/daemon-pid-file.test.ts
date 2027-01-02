import { afterAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { mayBeRunning } from "./daemon-pid-file";
import { unrelatedWindowsProcess } from "./daemon-pid-file-windows";

/** How a daemon keeps to one per person, each case in a process of its own, since standing down ends the process. */

const scratch = mkdtempSync(path.join(tmpdir(), "jive-pid-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const module = JSON.stringify(path.join(import.meta.dir, "daemon-pid-file.ts"));

/** Runs `code` with everything the module exports in scope; `after` is printed when it gets to the end. */
async function run(code: string) {
  const program = path.join(scratch, `${crypto.randomUUID()}.ts`);
  writeFileSync(program, `import * as pid from ${module};\n${code}\nconsole.log("after");\n`);
  const started = Date.now();
  const child = Bun.spawn([process.execPath, program], { env: currentEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim(), tookMs: Date.now() - started };
}

const pidFile = (contents: string) => {
  const file = path.join(scratch, crypto.randomUUID());
  writeFileSync(file, contents);
  return file;
};
const standDown = (file: string) => `pid.standDownIfAnotherServes({ daemonName: "a-daemon", pidFile: ${JSON.stringify(file)}, served: "/the.sock" });`;

/** A pid nothing runs under any more. */
async function exitedPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await child.exited;
  return child.pid;
}

test("a daemon stands down, exiting zero, when the pidfile may name a running source daemon", async () => {
  const { exitCode, stdout, stderr } = await run(standDown(pidFile(`${process.pid}\n`)));
  expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: `a-daemon ${process.pid} already serves /the.sock; standing down` });
});

test("only a missing process lets a second daemon take over after a failed probe", () => {
  const failed = (code: string) => () => {
    throw Object.assign(new Error("probe failed"), { code });
  };
  expect(mayBeRunning(123, failed("ESRCH"))).toBe(false);
  expect(mayBeRunning(123, failed("EPERM"))).toBe(true);
  expect(mayBeRunning(123, failed("EIO"))).toBe(true);
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("a live PID in a freshly written file", () => {
  test.each([
    { command: "/bin/sleep", serves: false },
    { command: "/another install/bin/a-daemon", serves: true },
  ])("checks the command $command before standing down", async ({ command, serves }) => {
    const child = Bun.spawn(["/bin/sleep", "60"], { argv0: command, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      const result = await run(standDown(pidFile(String(child.pid))));
      const stderr = serves ? `a-daemon ${child.pid} already serves /the.sock; standing down` : "";
      expect(result).toMatchObject({ exitCode: 0, stdout: serves ? "" : "after", stderr });
      expect(child.killed).toBe(false);
    } finally {
      child.kill();
      await child.exited;
    }
  });
});

describe.skipIf(process.platform !== "win32")("Windows daemon startup", () => {
  test.each([
    { scenario: "reused", proceed: true },
    { scenario: "inaccessible", proceed: false },
    { scenario: "replaced during inspection", proceed: false },
  ])("a PID that is $scenario leaves the unrelated process running", async ({ scenario, proceed }) => {
    const child = Bun.spawn(["cmd.exe", "/d", "/q"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    try {
      const file = pidFile(String(child.pid));
      // Only the contender's signal-zero probe changes. The process and image lookup are native.
      let setup = "";
      if (scenario === "inaccessible") setup = `process.kill = () => { throw Object.assign(new Error("access denied"), { code: "EPERM" }); };`;
      if (scenario === "replaced during inspection") {
        setup = `const probe = process.kill;
          process.kill = (id, signal) => {
            const result = probe(id, signal);
            require("node:fs").writeFileSync(${JSON.stringify(file)}, "${process.pid}");
            return result;
          };`;
      }
      const stderr = proceed ? "" : `a-daemon ${child.pid} already serves /the.sock; standing down`;
      expect(await run(setup + standDown(file))).toMatchObject({ exitCode: 0, stdout: proceed ? "after" : "", stderr });
      expect(readFileSync(file, "utf8")).toBe(String(scenario === "replaced during inspection" ? process.pid : child.pid));
      await child.stdin.write("echo still-running\r\nexit 0\r\n");
      await child.stdin.end();
      expect(await new Response(child.stdout).text()).toContain("still-running");
      expect(await child.exited).toBe(0);
    } finally {
      if (e.Option.isNone(e.Option.fromNullOr(child.exitCode))) child.kill();
      await child.exited;
    }
  });

  test("a failed Windows process lookup cannot rule out the owner", () => {
    // OpenProcess always fails for the System Idle Process.
    expect(unrelatedWindowsProcess({ pid: 0, daemonName: "a-daemon" })).toBe(false);
  });

  test("a competing startup leaves another installation serving", async () => {
    const executable = path.join(scratch, "A-DAEMON.EXE");
    copyFileSync(process.execPath, executable);
    const file = pidFile("");
    const owner = Bun.spawn(
      [
        executable,
        "-e",
        `import * as pid from ${module};
         pid.holdPidFile(${JSON.stringify(file)});
         const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(String(process.pid)) });
         console.log(server.url.href);`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
    );
    try {
      const value = e.Option.getOrThrow(e.Option.fromUndefinedOr((await owner.stdout.getReader().read()).value));
      const url = new TextDecoder().decode(value).trim();
      expect(await (await fetch(url)).text()).toBe(String(owner.pid));
      const stderr = `a-daemon ${owner.pid} already serves /the.sock; standing down`;
      expect(await run(standDown(file))).toMatchObject({ exitCode: 0, stdout: "", stderr });
      expect(readFileSync(file, "utf8")).toBe(String(owner.pid));
      expect(await (await fetch(url)).text()).toBe(String(owner.pid));
    } finally {
      owner.kill();
      await owner.exited;
    }
  });
});

describe("it goes on", () => {
  const goesOn = { exitCode: 0, stdout: "after", stderr: "" };
  test("when there is no pidfile, or it names nothing", async () => {
    for (const file of [path.join(scratch, "missing"), pidFile(""), pidFile("not a pid"), pidFile(`${process.pid}junk`)]) {
      expect(await run(standDown(file))).toMatchObject(goesOn);
    }
  });
  test("when it names a process that has exited", async () => {
    expect(await run(standDown(pidFile(String(await exitedPid()))))).toMatchObject(goesOn);
  });
  test("when it names the daemon itself", async () => {
    const file = JSON.stringify(pidFile(""));
    expect(
      await run(
        `require("node:fs").writeFileSync(${file}, String(process.pid));\npid.standDownIfAnotherServes({ daemonName: "a-daemon", pidFile: ${file}, served: "/the.sock" });`,
      ),
    ).toMatchObject(goesOn);
  });
});

describe("a daemon an older jive ran", () => {
  const afterWaiting = (file: string, waitMs: number) =>
    run(`pid.standDownIfStillServedAfter({ daemonName: "an-older-daemon", pidFile: ${JSON.stringify(file)}, served: "/the.sock", waitMs: ${waitMs} });`);

  test("is waited for, and once it has exited this one goes on", async () => {
    const older = Bun.spawn([process.execPath, "-e", "await Bun.sleep(700)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(await afterWaiting(pidFile(String(older.pid)), 20_000)).toMatchObject({ exitCode: 0, stdout: "after", stderr: "" });
  });
  test("that stays makes this one stand down once the wait is over", async () => {
    const { exitCode, stdout, stderr, tookMs } = await afterWaiting(pidFile(String(process.pid)), 400);
    expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: `an-older-daemon ${process.pid} already serves /the.sock; standing down` });
    expect(tookMs).toBeGreaterThanOrEqual(400);
  });
});

describe("the pidfile a daemon holds", () => {
  test("names it while it runs, in a folder only its owner opens, and is gone when it exits", async () => {
    const file = path.join(scratch, "held", "a.pid");
    const { stdout } = await run(
      `pid.holdPidFile(${JSON.stringify(file)});\nconsole.log(require("node:fs").readFileSync(${JSON.stringify(file)}, "utf8") === String(process.pid));`,
    );
    expect(stdout).toBe("true\nafter");
    expect(existsSync(file)).toBe(false);
    if (process.platform !== "win32") expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });
  test("is left alone when a later daemon has written its own", async () => {
    const file = path.join(scratch, "held", "b.pid");
    await run(`pid.holdPidFile(${JSON.stringify(file)});\nrequire("node:fs").writeFileSync(${JSON.stringify(file)}, "424242");`);
    expect(readFileSync(file, "utf8")).toBe("424242");
  });
  test("may be gone already", async () => {
    const file = path.join(scratch, "held", "c.pid");
    expect(await run(`pid.holdPidFile(${JSON.stringify(file)});\nrequire("node:fs").rmSync(${JSON.stringify(file)});`)).toMatchObject({
      exitCode: 0,
      stdout: "after",
      stderr: "",
    });
  });
});
