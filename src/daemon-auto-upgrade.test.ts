import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DAEMON_NAME, PACKAGE_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { platformWithHome } from "@/test-platform";

const previous = "1.0.0";
const latest = "1.0.1";
const platform = `${process.platform}-${process.arch}`;
const platformPackage = `${PACKAGE_NAME}-${platform}`;
const info = `info ${PACKAGE_NAME} dist-tags --json`;
const add = `add --no-cache -g ${PACKAGE_NAME}@${latest}`;
const isRoot = e.Option.exists(e.Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0);
const manifest = (version: string) =>
  JSON.stringify({
    name: PACKAGE_NAME,
    version,
    bin: { [DAEMON_NAME]: `./commands/${DAEMON_NAME}` },
    optionalDependencies: { [platformPackage]: `${version}-latest-${platform}` },
    jive: { daemons: [DAEMON_NAME] },
  });
const nativeManifest = (version: string) =>
  JSON.stringify({ name: platformPackage, version: `${version}-latest-${platform}`, os: [process.platform], cpu: [process.arch] });
const tags = JSON.stringify({ latest, [`latest-${platform}`]: `${latest}-latest-${platform}` });
const text = (file: string) => readFileSync(file, "utf8");

// Keep both socket paths below the macOS limit, including when the temporary directory resolves through /private.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ju-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const binary = (version: string) => join(scratch, version);
const manager = join(scratch, "manager");

/** Compile each version into the daemon itself, so updating the installed manifest alone cannot pass. */
async function buildDaemon(version: string) {
  const packageJson = realpathSync(join(import.meta.dir, "..", "package.json"));
  let isolated = false;
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "daemons", "jive-daemon.ts")],
    target: "bun",
    compile: { outfile: binary(version), autoloadPackageJson: true, autoloadDotenv: false, autoloadBunfig: false },
    plugins: [
      {
        name: "isolated daemon services",
        setup(build) {
          build.onLoad({ filter: /\/package\.json$/ }, ({ path }) => {
            if (path !== packageJson) return;
            return { loader: "json", contents: manifest(version) };
          });
          build.onResolve({ filter: /^@\/modules\/runtime$/ }, () => {
            isolated = true;
            return { path: join(import.meta.dir, "daemon-auto-upgrade.fixture.ts") };
          });
        },
      },
    ],
  });
  expect(result.success, result.logs.map(String).join("\n")).toBe(true);
  expect(isolated).toBe(true);
}

// Hold the advertised update until the test has confirmed the incumbent's session over its socket.
const fakeBun = `#!/bin/sh
set -eu
echo "$*" >> "$HOME/calls"
[ "$PWD" = "$BUN_INSTALL/install/global" ]
if [ "$1" = "$PWD/node_modules/${PACKAGE_NAME}/postinstall.cjs" ]; then exec "$RUNTIME" "$1"; fi
if [ "$*" = "${info}" ]; then
  remaining=15
  while [ "$remaining" -gt 0 ]; do
    if [ -f "$HOME/published" ]; then echo '${tags}'; exit 0; fi
    [ -d "$HOME" ] || exit 1
    remaining=$((remaining - 1))
    /bin/sleep 1
  done
  exit 1
fi
[ "$*" = "${add}" ]
pkg="$PWD/node_modules/${PACKAGE_NAME}"
program="$PWD/node_modules/${platformPackage}/multi-call-binary"
echo '${manifest(latest)}' > "$pkg/package.json"
echo '${nativeManifest(latest)}' > "$PWD/node_modules/${platformPackage}/package.json"
/bin/ln "$NEXT" "$program.next"
/bin/mv -f "$program.next" "$program"
`;

// Record the real installer's service requests without touching launchd or systemd on the runner.
const serviceManager = `#!/bin/sh
set -eu
echo "\${0##*/} $*" >> "$HOME/services"
`;
const systemdRun = `#!/bin/sh
set -eu
while [ "$#" -gt 0 ] && [ "$1" != /bin/sh ]; do shift; done
[ "$#" -eq 3 ]
exec "$@"
`;

function install(scope: "global" | "project") {
  const root = join(mkdtempSync(join(scratch, "install-")), scope === "global" ? ".bun/install/global" : "project");
  const packageDir = join(root, "node_modules", PACKAGE_NAME);
  const native = join(root, "node_modules", platformPackage);
  const program = join(native, "multi-call-binary");
  const command = join(packageDir, "bin", DAEMON_NAME);
  const packageJson = join(packageDir, "package.json");
  mkdirSync(dirname(command), { recursive: true });
  mkdirSync(join(packageDir, "commands"));
  writeFileSync(join(packageDir, "commands", DAEMON_NAME), "#!/usr/bin/env node\n");
  copyFileSync(join(import.meta.dir, "..", "node_modules", "jive-abstract-library", "postinstall.cjs"), join(packageDir, "postinstall.cjs"));
  mkdirSync(native, { recursive: true });
  const dependencies = { [PACKAGE_NAME]: previous };
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies, packageManager: `bun@${Bun.version}` }));
  writeFileSync(packageJson, manifest(previous));
  writeFileSync(join(native, "package.json"), nativeManifest(previous));
  linkSync(binary(previous), program);
  return { root, packageDir, program, command, packageJson };
}

function register(input: { readonly install: ReturnType<typeof install>; readonly username: "owner" | "reader" }) {
  const { root, packageDir, command } = input.install;
  const { username } = input;
  const home = mkdtempSync(join(scratch, "h"));
  const paths = jiveHomePaths(home);
  const env = { HOME: home, PATH: manager, NEXT: binary(latest), RUNTIME: process.execPath };
  const services = join(home, "services");
  const setup = Bun.spawnSync([process.execPath, join(packageDir, "postinstall.cjs")], { cwd: root, env });
  expect(setup.exitCode, setup.stderr.toString()).toBe(0);
  const restart = process.platform === "darwin" ? "launchctl bootstrap " : "systemctl --user restart ";
  expect(text(services)).toContain(restart);
  writeFileSync(services, "");
  const session = { sessionToken: `${username}-session`, expiresAt: Date.now() + 3_600_000, username };
  writeFileSync(paths.sessionFile, JSON.stringify(session), { mode: 0o600 });
  writeFileSync(paths.machineKeyFile, `${username}-key`, { mode: 0o600 });
  return { home, paths, session, command, env, services, restart, calls: join(home, "calls"), published: join(home, "published") };
}

type User = ReturnType<typeof register>;

function start(user: User) {
  const log = join(user.home, "output");
  const fd = openSync(log, "w");
  try {
    const child = Bun.spawn([user.command], { cwd: user.home, env: user.env, stdin: "ignore", stdout: fd, stderr: fd, timeout: 30_000, killSignal: "SIGKILL" });
    return { child, log };
  } finally {
    closeSync(fd);
  }
}

type Running = ReturnType<typeof start>;

async function waitFor(daemon: Running, message: string) {
  const until = Date.now() + 10_000;
  while (!text(daemon.log).includes(message) && Date.now() < until && e.Option.isNone(e.Option.fromNullOr(daemon.child.exitCode))) {
    await Bun.sleep(25);
  }
  expect(text(daemon.log)).toContain(message);
}

const Session = e.Schema.Struct({ sessionToken: e.Schema.NonEmptyString, username: e.Schema.NonEmptyString, expiresAt: e.Schema.Number });
const decodeSession = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(Session), { onExcessProperty: "error" });

async function confirm(input: { readonly user: User; readonly daemon: Running; readonly version: string }) {
  const { user, daemon, version } = input;
  const { paths, session } = user;
  await waitFor(daemon, `Listening on ${paths.daemonSocket}`);
  expect(text(paths.daemonPidFile)).toBe(String(daemon.child.pid));
  // A successful GetSession rewrites this file. Check what the daemon inherited first.
  expect(decodeSession(text(paths.sessionFile))).toEqual(session);
  expect(statSync(paths.sessionFile).mode & 0o777).toBe(0o600);
  const response = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.daemonClient).getSession();
      }),
      e.Effect.provide(e.pipe(DaemonClientImpl.Layer, e.Layer.provideMerge(platformWithHome(user.home)))),
    ),
  );
  expect(response).toEqual({
    _tag: "SignedIn",
    unreachableServerUrl: e.Option.none(),
    confirmedByServer: true,
    username: e.Option.some(session.username),
    expiresAt: new Date(session.expiresAt).toISOString(),
  });
  await waitFor(daemon, `Confirmed ${session.username} with daemon ${version} pid ${daemon.child.pid}`);
  expect(decodeSession(text(paths.sessionFile))).toEqual(session);
  expect(statSync(paths.sessionFile).mode & 0o777).toBe(0o600);
  expect(text(paths.machineKeyFile)).toBe(`${session.username}-key`);
}

async function stop({ child }: Running) {
  if (e.Option.isNone(e.Option.fromNullOr(child.exitCode))) child.kill("SIGKILL");
  await child.exited;
}

describe.skipIf(process.platform === "win32")("automatic global daemon upgrades", () => {
  beforeAll(async () => {
    mkdirSync(manager);
    writeFileSync(join(manager, "bun"), fakeBun, { mode: 0o755 });
    for (const name of ["launchctl", "systemctl", "loginctl"]) writeFileSync(join(manager, name), serviceManager, { mode: 0o755 });
    writeFileSync(join(manager, "systemd-run"), systemdRun, { mode: 0o755 });
    await buildDaemon(previous);
    await buildDaemon(latest);
  }, 60_000);

  test("only the incumbent upgrades and its replacement confirms the same session in the same home", async () => {
    const installed = install("global");
    const user = register({ install: installed, username: "owner" });
    const { paths } = user;
    const homeInode = statSync(paths.jiveHome).ino;
    const incumbent = start(user);
    try {
      await confirm({ user, daemon: incumbent, version: previous });
      const saved = text(paths.sessionFile);
      const duplicate = Bun.spawn([user.command], { cwd: user.home, env: user.env, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 5_000 });
      const [code, stderr] = await Promise.all([duplicate.exited, new Response(duplicate.stderr).text()]);
      expect(code, stderr).toBe(0);
      expect(stderr).toContain("standing down");
      expect(text(paths.daemonPidFile)).toBe(String(incumbent.child.pid));

      writeFileSync(user.published, "");
      const exit = await incumbent.child.exited;
      expect(exit, text(incumbent.log)).toBe(75);
      expect(text(user.calls).trim().split("\n")).toEqual([info, add, join(installed.packageDir, "postinstall.cjs")]);
      expect(text(user.services)).toContain(user.restart);
      expect(text(installed.packageJson).trim()).toBe(manifest(latest));
      expect(statSync(installed.command).ino).toBe(statSync(binary(latest)).ino);
      expect(statSync(installed.program).ino).toBe(statSync(installed.command).ino);
      expect(text(paths.sessionFile)).toBe(saved);
      expect(existsSync(paths.daemonPidFile)).toBe(false);
    } finally {
      await stop(incumbent);
    }

    // Honor the installer's recorded restart request after the incumbent exits.
    const replacement = start(user);
    try {
      await confirm({ user, daemon: replacement, version: latest });
      expect(statSync(paths.jiveHome).ino).toBe(homeInode);
      await waitFor(replacement, `Keeping ${PACKAGE_NAME} ${latest} up to date`);
    } finally {
      await stop(replacement);
    }
  }, 60_000);

  test("a project dependency never asks the package manager for an upgrade", async () => {
    const installed = install("project");
    const user = register({ install: installed, username: "owner" });
    const daemon = start(user);
    try {
      await waitFor(daemon, `${installed.packageDir} is not a direct global installation`);
      expect(existsSync(user.calls)).toBe(false);
    } finally {
      await stop(daemon);
    }
  }, 15_000);

  // Root can write through 0555. Exercise the real access check under an unprivileged CI account.
  test.skipIf(isRoot)(
    "a second user can use a read-only shared install without trying to update it",
    async () => {
      const installed = install("global");
      const owner = register({ install: installed, username: "owner" });
      const reader = register({ install: installed, username: "reader" });
      const ownerSession = text(owner.paths.sessionFile);
      writeFileSync(reader.published, "");
      chmodSync(installed.root, 0o555);
      try {
        const daemon = start(reader);
        try {
          await waitFor(daemon, `cannot write ${installed.root}`);
          await confirm({ user: reader, daemon, version: previous });
        } finally {
          await stop(daemon);
        }
        expect(text(reader.calls).trim().split("\n")).toEqual([info]);
        expect(existsSync(owner.calls)).toBe(false);
        expect(text(owner.paths.sessionFile)).toBe(ownerSession);
        expect(text(installed.packageJson)).toBe(manifest(previous));
        expect(statSync(installed.command).ino).toBe(statSync(binary(previous)).ino);
      } finally {
        chmodSync(installed.root, 0o755);
      }
    },
    35_000,
  );
});
