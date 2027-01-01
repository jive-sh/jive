import { expect, test } from "bun:test";
import * as e from "effect";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DAEMON_NAME, PACKAGE_NAME, SIGNING_COMMAND_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { readPidFile } from "@/test-pid-file";

async function waitUntil(ready: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the signing daemon");
    await Bun.sleep(25);
  }
}

const exited = (child: Bun.Subprocess) => e.Option.isSome(e.Option.fromNullOr(child.exitCode)) || e.Option.isSome(e.Option.fromNullOr(child.signalCode));

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "a global signing command registers a user service and the daemon recovers after SIGKILL without another command",
  async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "jr-")));
    const home = join(scratch, "home");
    const paths = jiveHomePaths(home);
    const fakeBin = join(home, "tools");
    const env = { HOME: home, PATH: fakeBin, XDG_CONFIG_HOME: join(home, ".config") };
    const launchd = process.platform === "darwin";
    const domain = `gui/${e.Option.getOrThrow(e.Option.fromUndefinedOr(process.getuid))()}`;
    const root = join(scratch, ".bun", "install", "global");
    const pkg = join(root, "node_modules", PACKAGE_NAME);
    const bin = join(pkg, "bin");
    const command = join(bin, SIGNING_COMMAND_NAME);
    const daemon = join(bin, DAEMON_NAME);
    const calls = join(home, "calls");
    const children: Bun.Subprocess[] = [];
    const locked = [root, join(root, "node_modules"), dirname(pkg), pkg, bin];
    try {
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(bin, { recursive: true });
      // CI audits the base before platform builds finish. As in the POSIX install, both commands
      // link to one executable. This copy of Bun runs each entrypoint from its installed command path.
      copyFileSync(process.execPath, command);
      chmodSync(command, 0o555);
      const fixture = join(import.meta.dir, "registered-daemon.fixture.ts");
      linkSync(command, daemon);
      const manifest = {
        name: PACKAGE_NAME,
        bin: { [SIGNING_COMMAND_NAME]: `commands/${SIGNING_COMMAND_NAME}`, [DAEMON_NAME]: `commands/${DAEMON_NAME}` },
        jive: { daemons: [DAEMON_NAME] },
      };
      writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest), { mode: 0o444 });
      // Only the fakes are on PATH. Record exactly what the library asks the user manager to do.
      for (const tool of ["systemctl", "loginctl", "launchctl"]) {
        writeFileSync(join(fakeBin, tool), `#!/bin/sh\necho "${tool} $*" >> "$HOME/calls"\n`, { mode: 0o755 });
      }
      const sign = (executable: string, environment = env) => {
        const entrypoint = join(import.meta.dir, "..", "..", "entrypoints", "jive-ssh-sign.ts");
        const key = join(paths.organizationPublicKeyDirectory, "demo.pub");
        const child = Bun.spawn([executable, entrypoint, "-Y", "sign", "-f", key, "-n", "git"], {
          cwd: home,
          env: environment,
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
        });
        children.push(child);
        return child;
      };

      const expectNoRegistration = async (child: ReturnType<typeof sign>) => {
        expect(await child.exited).toBe(255);
        expect(await new Response(child.stderr).text()).toContain("daemon is not running");
        expect(existsSync(calls)).toBe(false);
      };
      const ci = { ...env, CI: "true" };
      await expectNoRegistration(sign(command, ci));
      const checkout = join(scratch, "project", "dist", "base", "bin", SIGNING_COMMAND_NAME);
      mkdirSync(dirname(checkout), { recursive: true });
      linkSync(command, checkout);
      await expectNoRegistration(sign(checkout));

      const nested = join(root, "node_modules", "another-tool", "node_modules", PACKAGE_NAME, "bin", SIGNING_COMMAND_NAME);
      mkdirSync(dirname(nested), { recursive: true });
      linkSync(command, nested);
      copyFileSync(join(pkg, "package.json"), join(dirname(dirname(nested)), "package.json"));
      linkSync(daemon, join(dirname(nested), DAEMON_NAME));
      await expectNoRegistration(sign(nested));

      // The command is in the global package, but neither a symlink nor a different executable is its daemon.
      rmSync(daemon);
      symlinkSync(checkout, daemon);
      await expectNoRegistration(sign(command));
      rmSync(daemon);
      writeFileSync(daemon, "#!/bin/sh\nexit 1\n", { mode: 0o555 });
      await expectNoRegistration(sign(command));
      rmSync(daemon);
      linkSync(command, daemon);

      for (const directory of locked) chmodSync(directory, 0o555);
      const first = sign(command);
      const firstStart = launchd ? `launchctl bootstrap ${domain} ` : "systemctl --user start ";
      const starts = () =>
        existsSync(calls)
          ? readFileSync(calls, "utf8")
              .split("\n")
              .filter((line) => line.startsWith(firstStart) || line.startsWith("launchctl kickstart "))
          : [];
      await waitUntil(() => starts().length > 0 || exited(first));
      if (starts().length === 0) throw new Error(`The signing command did not start the daemon: ${await new Response(first.stderr).text()}`);
      expect(starts()).toHaveLength(1);
      const target = e.Option.getOrThrow(e.Array.head(starts())).slice(firstStart.length);
      const unit = launchd ? basename(target, ".plist") : target;
      const servicePath = launchd ? join(home, "Library", "LaunchAgents", `${unit}.plist`) : join(env.XDG_CONFIG_HOME, "systemd", "user", unit);
      const service = readFileSync(servicePath, "utf8");
      if (launchd) {
        expect(target).toBe(servicePath);
        expect(service).toContain(`<key>ProgramArguments</key><array><string>${daemon}</string></array>`);
        expect(service).toContain("<key>RunAtLoad</key><true/>");
      } else {
        expect(readFileSync(calls, "utf8")).toContain(`systemctl --user enable ${unit}\n`);
        expect(service).toContain(`ExecStart=${daemon}\n`);
        expect(service).toContain("WantedBy=default.target\n");
      }
      const restartRule = launchd ? "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>" : "Restart=on-failure\n";
      expect(service).toContain(restartRule);
      // The fake manager owns both processes. Only the registered failure policy may restart the daemon.
      const start = async () => {
        const child = Bun.spawn([daemon, fixture], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
        children.push(child);
        const ready = () => e.Option.contains(readPidFile(`${paths.daemonPidFile}.ready`), child.pid);
        await waitUntil(() => ready() || exited(child));
        expect(ready()).toBe(true);
        expect(readPidFile(paths.daemonPidFile)).toEqual(e.Option.some(child.pid));
        expect(existsSync(paths.agentSocket)).toBe(true);
        expect(existsSync(paths.daemonSocket)).toBe(true);
        return child;
      };
      const running = await start();
      // A signed-out response proves the first request waited for the socket and still enforced sign-in.
      expect(await first.exited).toBe(255);
      expect(await new Response(first.stderr).text()).toContain("not signed in to Jive");
      const replacement = running.exited.then(() => {
        const killed = e.Option.contains(e.Option.fromNullOr(running.signalCode), "SIGKILL");
        if (!killed || !service.includes(restartRule)) throw new Error("Expected a supervised crash");
        return start();
      });
      running.kill("SIGKILL");
      const restarted = await replacement;
      expect(starts()).toHaveLength(1);
      const again = sign(command);
      expect(await again.exited).toBe(255);
      expect(await new Response(again.stderr).text()).toContain("not signed in to Jive");
      expect(readPidFile(paths.daemonPidFile)).toEqual(e.Option.some(restarted.pid));
      const nextStart = launchd ? `launchctl kickstart ${domain}/${unit}` : `systemctl --user start ${unit}`;
      expect(starts()).toEqual([`${firstStart}${target}`, nextStart]);
      expect(readFileSync(calls, "utf8")).not.toContain("systemctl --user restart");
    } finally {
      for (const child of children) if (!exited(child)) child.kill();
      await Promise.all(children.map((child) => child.exited));
      for (const directory of locked) if (existsSync(directory)) chmodSync(directory, 0o755);
      rmSync(scratch, { recursive: true, force: true });
    }
  },
  60_000,
);
