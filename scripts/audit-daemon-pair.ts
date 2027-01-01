import { BunFileSystem } from "@effect/platform-bun";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { dirname, join } from "node:path";

const revision = "53e326a71aa65608fa2863b88a7913abdfa20a88";
const environment = (name: string) => e.Option.getOrElse(e.Option.fromUndefinedOr(process.env[name]), () => "");

const audit = e.Effect.gen(function* () {
  if (environment("GITHUB_ACTIONS") !== "true" || environment("GITHUB_REF") !== "refs/heads/check/cli-daemons-a358c99c-53e326a7-20270101") return;
  const target = environment("JIVE_BUILD_TARGET");
  if (target !== "linux-x64" && target !== "darwin-arm64") return;
  const unprivileged = e.Option.exists(e.Option.fromUndefinedOr(process.getuid), (getuid) => getuid() !== 0);
  if (target !== `${process.platform}-${process.arch}` || !unprivileged) return yield* e.Effect.fail(`Expected an unprivileged ${target} runner`);

  const fs = yield* e.FileSystem.FileSystem;
  const temp = environment("RUNNER_TEMP");
  if (temp === "") return yield* e.Effect.fail("Missing runner temporary directory");
  const root = yield* fs.makeTempDirectoryScoped({ directory: temp, prefix: "jp-" });
  const cli = join(root, "cli");
  const library = join(root, "library");
  const home = join(root, "home");
  for (const path of [cli, library, home]) yield* fs.makeDirectory(path);

  // The library emits TypeScript through node -e, which requires Node's process.argv layout.
  const maybeNode = e.Option.fromNullOr(Bun.which("node"));
  if (e.Option.isNone(maybeNode)) return yield* e.Effect.fail("The library build requires Node.js");
  // Neither the checkout credentials nor the job's token and OIDC environment belong to the pair.
  const env = {
    HOME: home,
    TMPDIR: root,
    PATH: `${dirname(maybeNode.value)}:${dirname(process.execPath)}:/usr/bin:/bin`,
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    BUN_INSTALL: join(home, ".bun"),
    JIVE_BUILD_TARGET: "base",
  };
  function* run({ cwd, cmd }: { cwd: string; cmd: [string, ...string[]] }): EffectGen<void, string> {
    yield* e.Effect.log(cmd.join(" "));
    const result = Bun.spawnSync(cmd, { cwd, env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    if (!result.success) return yield* e.Effect.fail(`${cmd.join(" ")} exited ${result.exitCode}`);
  }

  yield* run({ cwd: process.cwd(), cmd: ["git", "checkout-index", "--all", `--prefix=${cli}/`] });
  // Restore the exact release inputs before applying the standalone patch.
  const manifest = join(cli, "package.json");
  const source = yield* fs.readFileString(manifest);
  yield* fs.writeFileString(manifest, source.replace(" && bun scripts/audit-daemon-pair.ts", ""));
  yield* fs.remove(join(cli, "scripts/audit-daemon-pair.ts"));
  yield* run({ cwd: cli, cmd: ["git", "apply", "scripts/daemon-pair.patch"] });
  yield* fs.remove(join(cli, "scripts/daemon-pair.patch"));
  yield* run({ cwd: cli, cmd: ["git", "init", "--quiet"] });
  yield* run({ cwd: cli, cmd: ["git", "add", "--all"] });
  yield* run({ cwd: library, cmd: ["git", "init", "--quiet"] });
  yield* run({ cwd: library, cmd: ["git", "fetch", "--depth=1", "--no-tags", "https://github.com/jive-sh/jive-abstract-library.git", revision] });
  yield* run({ cwd: library, cmd: ["git", "checkout", "--detach", revision] });
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: library, env });
  if (!head.success || head.stdout.toString().trim() !== revision) return yield* e.Effect.fail("Wrong library revision");
  yield* e.Effect.log(`Verified jive-abstract-library ${revision} for ${target}`);
  for (const cwd of [library, cli]) yield* run({ cwd, cmd: ["bun", "install", "--frozen-lockfile", "--ignore-scripts"] });
  yield* run({ cwd: library, cmd: ["bun", "run", "jive:cicd:build"] });

  // Preserve the CLI lockfile's nested dependencies without merging stale library files into the build.
  const dependency = join(cli, "node_modules", "jive-abstract-library");
  const pinned = join(root, "pinned");
  yield* fs.rename(dependency, pinned);
  yield* fs.rename(join(library, "dist", "base"), dependency);
  const nested = join(pinned, "node_modules");
  if (yield* fs.exists(nested)) yield* fs.rename(nested, join(dependency, "node_modules"));

  const daemonAudit = Bun.spawnSync(["bun", "scripts/audit-daemons.ts"], {
    cwd: cli,
    env: { ...env, JIVE_BUILD_TARGET: target, RUNNER_TEMP: temp },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const report = daemonAudit.stdout.toString() + daemonAudit.stderr.toString();
  yield* e.Effect.log(report);
  const types = yield* e.Effect.result(
    e.Effect.gen(() => run({ cwd: cli, cmd: ["bun", "node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"] })),
  );
  yield* run({ cwd: cli, cmd: ["bun", join(library, "src/entrypoints/jive-library.ts"), "lint"] });
  if (e.Result.isFailure(types)) return yield* e.Effect.fail(types.failure);
  if (!daemonAudit.success || !/^\s*5 pass\s*$/m.test(report) || /^\s*[1-9]\d* skip/m.test(report)) {
    return yield* e.Effect.fail(`Expected five passing daemon cases on ${target}`);
  }
  yield* e.Effect.log(`${target} passed all five daemon cases, typecheck and lint`);
});

await e.Effect.runPromise(e.pipe(audit, e.Effect.scoped, e.Effect.provide(BunFileSystem.layer)));
