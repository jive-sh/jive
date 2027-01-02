import { afterAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { findIncumbent, mayBeRunning } from "./daemon-pid-file";
import { probeUnixSocket } from "./daemon-pid-file-posix";
import { unrelatedWindowsProcess } from "./daemon-pid-file-windows";
import { jiveHomePaths } from "./jive-home";

/** How a daemon keeps to one per person, each case in a process of its own, since standing down ends the process. */

// Short: unix socket paths must stay under macOS's 104-byte limit.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jp-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const module = JSON.stringify(path.join(import.meta.dir, "daemon-pid-file.ts"));
const daemonEntrypoint = path.join(import.meta.dir, "daemons", "jive-daemon.ts");

let nextShortId = 0;
const shortPath = (prefix: string, suffix = "") => path.join(scratch, `${prefix}${++nextShortId}${suffix}`);

/** Runs `code` with everything the module exports in scope; `after` is printed when it gets to the end. */
async function run(code: string) {
  const program = shortPath("p", ".ts");
  writeFileSync(program, `import * as pid from ${module};\n${code}\nconsole.log("after");\n`);
  const started = Date.now();
  const child = Bun.spawn([process.execPath, program], { env: currentEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim(), tookMs: Date.now() - started };
}

const pidFile = (contents: string) => {
  const file = shortPath("f", ".pid");
  writeFileSync(file, contents);
  return file;
};
const standDown = (file: string, served = "/the.sock") =>
  `pid.standDownIfAnotherServes({ daemonName: "a-daemon", pidFile: ${JSON.stringify(file)}, served: ${JSON.stringify(served)} });`;

/** A pid nothing runs under any more. */
async function exitedPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await child.exited;
  return child.pid;
}

/** Sends one line to a unix echo listener and reads back the echoed line. */
async function echoUnix(socketPath: string, message: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = createConnection(socketPath);
    let received = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${message}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      const newline = received.indexOf("\n");
      if (newline < 0) return;
      socket.destroy();
      resolve(received.slice(0, newline));
    });
    socket.on("error", reject);
  });
}

async function waitFor(input: { readonly probe: () => boolean; readonly what: string; readonly timeoutMs?: number }): Promise<void> {
  const timeoutMs = input.timeoutMs !== undefined ? input.timeoutMs : 20_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (input.probe()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${input.what}`);
}

/** Reads the first line written to a child process's stdout. */
async function readFirstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
      const newline = text.indexOf("\n");
      if (newline >= 0) return text.slice(0, newline).trim();
    }
    return text.trim();
  } finally {
    reader.releaseLock();
  }
}

test("only a missing process lets a second daemon take over after a failed probe", () => {
  const failed = (code: string) => () => {
    throw Object.assign(new Error("probe failed"), { code });
  };
  expect(mayBeRunning(123, failed("ESRCH"))).toBe(false);
  expect(mayBeRunning(123, failed("EPERM"))).toBe(true);
  expect(mayBeRunning(123, failed("EIO"))).toBe(true);
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("POSIX single-instance startup", () => {
  test("probeUnixSocket detects a live listener with peer PID and rejects missing or stale sockets", async () => {
    const missing = shortPath("m", ".sock");
    expect(probeUnixSocket(missing)).toEqual({ _tag: "NotListening" });

    const live = shortPath("l", ".sock");
    const listener = Bun.listen({ unix: live, socket: {} });
    try {
      expect(probeUnixSocket(live)).toEqual({ _tag: "Listening", maybePeerPid: e.Option.some(process.pid) });
    } finally {
      listener.stop(true);
    }

    // Leave a dead socket file on disk by killing its owner with SIGKILL.
    const stale = shortPath("st", ".sock");
    const doomed = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Bun.listen({ unix: ${JSON.stringify(stale)}, socket: {} }); console.log("ready"); setInterval(() => {}, 1000);`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    try {
      expect(await readFirstLine(doomed.stdout)).toBe("ready");
      expect(probeUnixSocket(stale)).toEqual({ _tag: "Listening", maybePeerPid: e.Option.some(doomed.pid) });
    } finally {
      doomed.kill("SIGKILL");
      await doomed.exited;
    }
    expect(existsSync(stale)).toBe(true);
    expect(probeUnixSocket(stale)).toEqual({ _tag: "NotListening" });
  });

  test.each([
    { command: "/bin/sleep", serves: false },
    { command: "/another install/bin/a-daemon", serves: true },
  ])("checks the command $command before standing down when no socket listens", async ({ command, serves }) => {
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

  test("an unrelated Bun executable in the pidfile does not cause stand-down when nothing serves the socket", async () => {
    const unrelatedBun = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const staleSocket = shortPath("sb", ".sock");
    const doomed = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Bun.listen({ unix: ${JSON.stringify(staleSocket)}, socket: {} }); console.log("ready"); setInterval(() => {}, 1000);`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    try {
      expect(await readFirstLine(doomed.stdout)).toBe("ready");
      doomed.kill("SIGKILL");
      await doomed.exited;
      expect(existsSync(staleSocket)).toBe(true);

      const file = pidFile(`${unrelatedBun.pid}\n`);
      const result = await run(standDown(file, staleSocket));
      expect(result).toMatchObject({ exitCode: 0, stdout: "after", stderr: "" });
      expect(mayBeRunning(unrelatedBun.pid)).toBe(true);
    } finally {
      unrelatedBun.kill();
      await unrelatedBun.exited;
    }
  });

  test("an unknown process (EPERM or unreadable program) does not cause stand-down when nothing serves the socket", async () => {
    const file = pidFile("999999");
    expect(
      findIncumbent(
        { daemonName: "a-daemon", pidFile: file, served: "/the.sock" },
        {
          probePid: () => {
            throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
          },
          readProgram: () => e.Option.none(),
          probeSocket: () => ({ _tag: "NotListening" }),
        },
      ),
    ).toEqual(e.Option.none());

    expect(
      findIncumbent(
        { daemonName: "a-daemon", pidFile: file, served: "/the.sock" },
        {
          probePid: () => undefined,
          readProgram: () => e.Option.none(),
          probeSocket: () => ({ _tag: "NotListening" }),
        },
      ),
    ).toEqual(e.Option.none());

    const unrelated = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      const childFile = pidFile(String(unrelated.pid));
      const setup = `process.kill = () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); };\n`;
      const result = await run(setup + standDown(childFile));
      expect(result).toMatchObject({ exitCode: 0, stdout: "after", stderr: "" });
      expect(mayBeRunning(unrelated.pid)).toBe(true);
    } finally {
      unrelated.kill();
      await unrelated.exited;
    }

    if (process.getuid !== undefined && process.getuid() !== 0) {
      const rootPidResult = await run(standDown(pidFile("1")));
      expect(rootPidResult).toMatchObject({ exitCode: 0, stdout: "after", stderr: "" });
    }
  });

  test("a live serving Bun daemon is preserved regardless of whether the pidfile names it, an unrelated process, or is missing", async () => {
    const sock = shortPath("sv", ".sock");
    const server = Bun.spawn(
      [
        process.execPath,
        "-e",
        `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data(s, d) { s.write(d); } } }); console.log("ready"); setInterval(() => {}, 1000);`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    const unrelatedBun = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const unrelatedSleep = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      expect(await readFirstLine(server.stdout)).toBe("ready");
      const expected = {
        exitCode: 0,
        stdout: "",
        stderr: `a-daemon ${server.pid} already serves ${sock}; standing down`,
      };
      for (const file of [
        pidFile(String(server.pid)),
        pidFile(String(unrelatedBun.pid)),
        pidFile(String(unrelatedSleep.pid)),
        pidFile("1"),
        shortPath("absent", ".pid"),
      ]) {
        expect(await run(standDown(file, sock))).toMatchObject(expected);
        expect(await echoUnix(sock, "ping")).toBe("ping");
      }
      expect(mayBeRunning(unrelatedBun.pid)).toBe(true);
      expect(mayBeRunning(unrelatedSleep.pid)).toBe(true);
    } finally {
      server.kill();
      unrelatedBun.kill();
      unrelatedSleep.kill();
      await Promise.all([server.exited, unrelatedBun.exited, unrelatedSleep.exited]);
    }
  });

  test("re-evaluates a changing PID file during inspection without clobbering a new owner or touching unrelated processes", async () => {
    const sleep1 = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const sleep2 = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const realDaemon = Bun.spawn(["/bin/sleep", "60"], { argv0: "/another install/bin/a-daemon", stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      // 1. Replaced mid-inspection with a live daemon -> stands down reporting the new owner's PID.
      const replacedWithDaemon = pidFile(String(sleep1.pid));
      let replaced = false;
      expect(
        findIncumbent(
          { daemonName: "a-daemon", pidFile: replacedWithDaemon, served: "/the.sock" },
          {
            probePid: (id) => {
              process.kill(id, 0);
              if (!replaced && id === sleep1.pid) {
                replaced = true;
                writeFileSync(replacedWithDaemon, String(realDaemon.pid));
              }
            },
          },
        ),
      ).toEqual(e.Option.some({ _tag: "Pid", pid: realDaemon.pid }));

      // 2. Deleted mid-inspection -> re-evaluates and proceeds cleanly.
      const deletedMidCheck = pidFile(String(sleep1.pid));
      let deleted = false;
      expect(
        findIncumbent(
          { daemonName: "a-daemon", pidFile: deletedMidCheck, served: "/the.sock" },
          {
            probePid: (id) => {
              process.kill(id, 0);
              if (!deleted && id === sleep1.pid) {
                deleted = true;
                rmSync(deletedMidCheck);
              }
            },
          },
        ),
      ).toEqual(e.Option.none());

      // 3. Replaced once with another unrelated process -> stabilizes and proceeds cleanly.
      const replacedWithUnrelated = pidFile(String(sleep1.pid));
      let swapped = false;
      expect(
        findIncumbent(
          { daemonName: "a-daemon", pidFile: replacedWithUnrelated, served: "/the.sock" },
          {
            probePid: (id) => {
              process.kill(id, 0);
              if (!swapped && id === sleep1.pid) {
                swapped = true;
                writeFileSync(replacedWithUnrelated, String(sleep2.pid));
              }
            },
          },
        ),
      ).toEqual(e.Option.none());

      // 4. Continuously mutated on every check -> stands down conservatively with the latest PID.
      const churning = pidFile("100001");
      let counter = 100001;
      expect(
        findIncumbent(
          { daemonName: "a-daemon", pidFile: churning, served: "/the.sock" },
          {
            probePid: () => {
              counter += 1;
              writeFileSync(churning, String(counter));
              throw Object.assign(new Error("missing"), { code: "ESRCH" });
            },
            probeSocket: () => ({ _tag: "NotListening" }),
          },
        ),
      ).toEqual(e.Option.some({ _tag: "Pid", pid: counter }));

      expect(mayBeRunning(sleep1.pid)).toBe(true);
      expect(mayBeRunning(sleep2.pid)).toBe(true);
      expect(mayBeRunning(realDaemon.pid)).toBe(true);
    } finally {
      sleep1.kill();
      sleep2.kill();
      realDaemon.kill();
      await Promise.all([sleep1.exited, sleep2.exited, realDaemon.exited]);
    }
  });

  test(
    "simultaneous starts elect exactly one serving daemon even with a stale unrelated Bun PID",
    { timeout: 30_000 },
    async () => {
      const unrelatedBun = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const sock = shortPath("rc", ".sock");
      const file = pidFile(String(unrelatedBun.pid));
      const contenderProgram = shortPath("contend", ".ts");
      writeFileSync(
        contenderProgram,
        [
          `import * as pid from ${module};`,
          `import { rmSync } from "node:fs";`,
          `pid.standDownIfAnotherServes({ daemonName: "a-daemon", pidFile: ${JSON.stringify(file)}, served: ${JSON.stringify(sock)} });`,
          `pid.holdPidFile(${JSON.stringify(file)});`,
          `rmSync(${JSON.stringify(sock)}, { force: true });`,
          `Bun.listen({ unix: ${JSON.stringify(sock)}, socket: { data(s, d) { s.write(d); } } });`,
          `console.log(\`SERVING:\${process.pid}\`);`,
          `setInterval(() => {}, 1000);`,
        ].join("\n"),
      );
      const contenders = Array.from({ length: 5 }, () =>
        Bun.spawn([process.execPath, contenderProgram], {
          env: currentEnvironment(),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      try {
        await waitFor({
          probe: () => {
            const exitedCount = contenders.filter((child) => child.exitCode !== null).length;
            return exitedCount === contenders.length - 1 && probeUnixSocket(sock)._tag === "Listening";
          },
          what: "four contenders to stand down and one winner to serve",
        });

        const alive = contenders.filter((child) => child.exitCode === null);
        const losers = contenders.filter((child) => child.exitCode !== null);
        expect(alive).toHaveLength(1);
        expect(losers).toHaveLength(4);
        const winner = e.Option.getOrThrow(e.Array.head(alive));
        expect(await readFirstLine(winner.stdout)).toBe(`SERVING:${winner.pid}`);
        expect(readFileSync(file, "utf8")).toBe(String(winner.pid));
        expect(await echoUnix(sock, "hello")).toBe("hello");

        for (const loser of losers) {
          expect(await loser.exited).toBe(0);
          expect(await new Response(loser.stderr).text()).toContain("standing down");
        }
        expect(mayBeRunning(unrelatedBun.pid)).toBe(true);
      } finally {
        unrelatedBun.kill();
        for (const child of contenders) child.kill();
        await Promise.all([unrelatedBun.exited, ...contenders.map((child) => child.exited)]);
      }
    },
  );

  test(
    "simultaneous jive-daemon starts and subsequent PID-file tampering preserve one live serving daemon",
    { timeout: 30_000 },
    async () => {
      const home = shortPath("h");
      const paths = jiveHomePaths(home);
      mkdirSync(paths.jiveHome, { recursive: true, mode: 0o700 });
      const unrelatedBun = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      writeFileSync(paths.daemonPidFile, String(unrelatedBun.pid));

      const env = { ...currentEnvironment(), HOME: home };
      const contenders = Array.from({ length: 3 }, () =>
        Bun.spawn([process.execPath, daemonEntrypoint], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" }),
      );
      try {
        await waitFor({
          probe: () => {
            const exitedCount = contenders.filter((child) => child.exitCode !== null).length;
            return (
              exitedCount === contenders.length - 1 &&
              probeUnixSocket(paths.agentSocket)._tag === "Listening" &&
              probeUnixSocket(paths.daemonSocket)._tag === "Listening"
            );
          },
          what: "one jive-daemon to serve both sockets while two stand down",
        });

        const alive = contenders.filter((child) => child.exitCode === null);
        const losers = contenders.filter((child) => child.exitCode !== null);
        expect(alive).toHaveLength(1);
        expect(losers).toHaveLength(2);
        const winner = e.Option.getOrThrow(e.Array.head(alive));
        expect(readFileSync(paths.daemonPidFile, "utf8")).toBe(String(winner.pid));
        expect(probeUnixSocket(paths.agentSocket)).toEqual({ _tag: "Listening", maybePeerPid: e.Option.some(winner.pid) });
        expect(probeUnixSocket(paths.daemonSocket)).toEqual({ _tag: "Listening", maybePeerPid: e.Option.some(winner.pid) });
        for (const loser of losers) {
          expect(await loser.exited).toBe(0);
          expect(await new Response(loser.stderr).text()).toContain("standing down");
        }

        // Tamper with the PID file while the winner serves: overwrite with unrelated Bun PID, then delete it.
        writeFileSync(paths.daemonPidFile, String(unrelatedBun.pid));
        const afterOverwrite = Bun.spawn([process.execPath, daemonEntrypoint], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        expect(await afterOverwrite.exited).toBe(0);
        expect(await new Response(afterOverwrite.stderr).text()).toContain("standing down");

        rmSync(paths.daemonPidFile, { force: true });
        rmSync(`${paths.daemonPidFile}.lock`, { force: true });
        const afterDelete = Bun.spawn([process.execPath, daemonEntrypoint], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        expect(await afterDelete.exited).toBe(0);
        expect(await new Response(afterDelete.stderr).text()).toContain("standing down");

        expect(winner.exitCode).toBeNull();
        expect(probeUnixSocket(paths.agentSocket)).toEqual({ _tag: "Listening", maybePeerPid: e.Option.some(winner.pid) });
        expect(probeUnixSocket(paths.daemonSocket)).toEqual({ _tag: "Listening", maybePeerPid: e.Option.some(winner.pid) });
        expect(mayBeRunning(unrelatedBun.pid)).toBe(true);
      } finally {
        unrelatedBun.kill();
        for (const child of contenders) child.kill();
        await Promise.all([unrelatedBun.exited, ...contenders.map((child) => child.exited)]);
      }
    },
  );
});

describe.skipIf(process.platform !== "win32")("Windows daemon startup", () => {
  test("a daemon stands down, exiting zero, when the pidfile may name a running source daemon", async () => {
    const { exitCode, stdout, stderr } = await run(standDown(pidFile(`${process.pid}\n`)));
    expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: `a-daemon ${process.pid} already serves /the.sock; standing down` });
  });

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
  const afterWaiting = (file: string, served: string, waitMs: number) =>
    run(
      `pid.standDownIfStillServedAfter({ daemonName: "an-older-daemon", pidFile: ${JSON.stringify(file)}, served: ${JSON.stringify(served)}, waitMs: ${waitMs} });`,
    );

  test("is waited for, and once it has exited this one goes on", async () => {
    if (process.platform === "win32") {
      const older = Bun.spawn([process.execPath, "-e", "await Bun.sleep(700)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      expect(await afterWaiting(pidFile(String(older.pid)), "/the.sock", 20_000)).toMatchObject({ exitCode: 0, stdout: "after", stderr: "" });
      return;
    }
    const sock = shortPath("old", ".sock");
    const older = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const listener = Bun.listen({ unix: ${JSON.stringify(sock)}, socket: {} }); console.log("ready"); await Bun.sleep(700); listener.stop(true);`,
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    expect(await readFirstLine(older.stdout)).toBe("ready");
    const result = await afterWaiting(pidFile(String(older.pid)), sock, 20_000);
    expect(result).toMatchObject({ exitCode: 0, stdout: "after", stderr: "" });
    expect(result.tookMs).toBeGreaterThanOrEqual(400);
  });

  test("that stays makes this one stand down once the wait is over", async () => {
    if (process.platform === "win32") {
      const { exitCode, stdout, stderr, tookMs } = await afterWaiting(pidFile(String(process.pid)), "/the.sock", 400);
      expect({ exitCode, stdout, stderr }).toEqual({ exitCode: 0, stdout: "", stderr: `an-older-daemon ${process.pid} already serves /the.sock; standing down` });
      expect(tookMs).toBeGreaterThanOrEqual(400);
      return;
    }
    const sock = shortPath("stay", ".sock");
    const listener = Bun.listen({ unix: sock, socket: {} });
    try {
      const { exitCode, stdout, stderr, tookMs } = await afterWaiting(pidFile(String(process.pid)), sock, 400);
      expect({ exitCode, stdout, stderr }).toEqual({
        exitCode: 0,
        stdout: "",
        stderr: `an-older-daemon ${process.pid} already serves ${sock}; standing down`,
      });
      expect(tookMs).toBeGreaterThanOrEqual(400);
    } finally {
      listener.stop(true);
    }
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
