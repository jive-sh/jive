import { BunFileSystem } from "@effect/platform-bun";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

const revision = "9ab0979ceec516b713a4e4e47abdac0444fa914a";
const value = (key: string) => e.Option.getOrElse(e.Option.fromUndefinedOr(process.env[key]), () => "");

const audit = e.Effect.gen(function* () {
  const target = value("JIVE_BUILD_TARGET");
  if (target !== "linux-x64" && target !== "darwin-arm64") return;
  assert.equal(value("GITHUB_REF"), "refs/heads/check/cli-daemons-042-combined-20270102");
  assert.match(revision, /^[0-9a-f]{40}$/, "Pin the reviewed 0.42.0 library revision before pairing");
  assert.equal(value("GITHUB_ACTIONS"), "true");
  assert.equal(value("GITHUB_REPOSITORY"), "jive-sh/jive");
  assert.equal(value("RUNNER_ENVIRONMENT"), "github-hosted");
  assert.equal(target, `${process.platform}-${process.arch}`);
  const cli = process.cwd();
  assert.equal(realpathSync(cli), realpathSync(value("GITHUB_WORKSPACE")));
  const { uid, homedir } = userInfo();
  assert(uid > 0 && uid === e.Option.getOrThrow(e.Option.fromUndefinedOr(process.getuid))() && value("HOME") === homedir);
  const fs = yield* e.FileSystem.FileSystem;
  const temp = realpathSync(value("RUNNER_TEMP"));
  const root = yield* fs.makeTempDirectoryScoped({ directory: temp, prefix: "combined-" });
  const library = join(root, "library");
  yield* fs.makeDirectory(library);
  const node = e.Option.getOrThrow(e.Option.fromNullOr(Bun.which("node")));
  const env: Record<string, string> = { PATH: `${dirname(node)}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, GIT_TERMINAL_PROMPT: "0" };
  for (const name of [
    "CI",
    "HOME",
    "USER",
    "LOGNAME",
    "XDG_CONFIG_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "TMPDIR",
    "GITHUB_REF",
    "GITHUB_ACTIONS",
    "GITHUB_SERVER_URL",
    "GITHUB_REPOSITORY",
    "GITHUB_RUN_ID",
    "GITHUB_WORKSPACE",
    "RUNNER_ENVIRONMENT",
    "RUNNER_TEMP",
    "RUNNER_OS",
    "RUNNER_ARCH",
    "JIVE_BUILD_TARGET",
    "JIVE_PIPELINE_CONTEXT",
  ]) {
    const maybeValue = e.Option.fromUndefinedOr(process.env[name]);
    if (e.Option.isSome(maybeValue)) env[name] = maybeValue.value;
  }
  function* run(cmd: string[], cwd = cli, context = env): EffectGen<string, string> {
    yield* e.Effect.log(cmd.join(" "));
    const result = Bun.spawnSync(cmd, { cwd, env: context, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const report = result.stdout.toString() + result.stderr.toString();
    process.stdout.write(report);
    if (!result.success) return yield* e.Effect.fail(`${cmd.join(" ")} exited ${result.exitCode}`);
    return report.trim();
  }

  const patch = join(root, "combined.patch");
  yield* fs.copyFile("scripts/combined.patch", patch);
  yield* run(["git", "rm", "scripts/combined.patch", "scripts/combined.ts"]);
  const source = yield* fs.readFileString("package.json");
  const original = '    "jive:cicd:audit": "bun run --sequential --no-exit-on-error audit:library audit:design audit:windows-pid",';
  const wrapped = original.replace('",', ' && bun run --no-env-file scripts/combined.ts",');
  const lines = source.split("\n");
  assert.equal(lines.filter((line) => line === wrapped).length, 1);
  yield* fs.writeFileString("package.json", lines.map((line) => (line === wrapped ? original : line)).join("\n"));
  assert.equal(yield* run(["git", "hash-object", "package.json"]), "163fb63021bca55736a6c557d987aed52bfd6427");
  assert.equal(yield* run(["git", "hash-object", "bun.lock"]), "97b5937ef878b41a851448e6620becff4714d4cf");
  yield* run(["git", "add", "package.json"]);
  yield* run(["git", "hash-object", patch]);
  yield* run(["git", "apply", "--index", patch]);
  const files = (yield* run(["git", "diff", "--cached", "--name-only", "--diff-filter=AM", "--", "scripts", "src"])).split("\n");
  assert.equal(files.length, 11);

  const isolated = {
    CI: value("CI"),
    HOME: homedir,
    PATH: e.Option.getOrThrow(e.Record.get(env, "PATH")),
    GIT_TERMINAL_PROMPT: "0",
    JIVE_BUILD_TARGET: "base",
  };
  yield* run(["git", "init", "--quiet"], library, isolated);
  yield* run(["git", "fetch", "--depth=1", "--no-tags", "https://github.com/jive-sh/jive-abstract-library.git", revision], library, isolated);
  yield* run(["git", "checkout", "--detach", revision], library, isolated);
  assert.equal(yield* run(["git", "rev-parse", "HEAD"], library, isolated), revision);
  yield* run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], library, isolated);
  yield* run(["bun", "run", "jive:cicd:build"], library, isolated);

  const dependency = join(cli, "node_modules", "jive-abstract-library");
  const pinned = join(root, "pinned");
  yield* fs.rename(dependency, pinned);
  yield* fs.rename(join(library, "dist", "base"), dependency);
  const nested = join(pinned, "node_modules");
  if (yield* fs.exists(nested)) yield* fs.rename(nested, join(dependency, "node_modules"));
  // A platform build clears dist, so install the base package first.
  yield* run(["bun", "src/entrypoints/jive-library.ts", "cicd", "build"], library, { ...isolated, JIVE_BUILD_TARGET: target });
  const binary = join(cli, "node_modules", ".bin", "jive-library");
  yield* fs.remove(binary);
  yield* fs.copyFile(join(library, "dist", target, "multi-call-binary"), binary);
  yield* fs.chmod(binary, 0o755);
  assert.match(yield* run([binary, "--version"]), /\b0\.42\.0\b/);
  if (target === "darwin-arm64") {
    // The base build preserves platform outputs and installs if a host build is present.
    const dist = join(cli, "dist");
    if (yield* fs.exists(dist)) yield* fs.rename(dist, join(root, "pre-pairing-dist"));
    yield* run(["bun", "run", "jive:cicd:build"], cli, isolated);
    const packed = join(root, "packed-cli");
    yield* fs.makeDirectory(packed);
    const offline = {
      ...isolated,
      HOME: root,
      npm_config_offline: "true",
      npm_config_registry: "http://127.0.0.1:1/",
      npm_config_update_notifier: "false",
    };
    yield* run(["npm", "pack", "--ignore-scripts", "--silent", "--pack-destination", packed], join(dist, "base"), offline);
    const archives = yield* fs.readDirectory(packed);
    assert.equal(archives.length, 1);
    const archive = e.Option.getOrThrow(e.Array.head(archives));
    assert.match(archive, /^[\w.-]+\.tgz$/);
    yield* run(
      [
        "tar",
        "-xzf",
        archive,
        "package/package.json",
        "package/commands/jive-daemon",
        "package/bin/jive-daemon",
        "package/commands/package.json",
        "package/bin/package.json",
        "package/postinstall.cjs",
      ],
      packed,
      offline,
    );
    const pkg = join(packed, "package");
    const published = e.Schema.fromJsonString(
      e.Schema.Struct({
        name: e.Schema.Literal("@jive-sh/jive"),
        bin: e.Schema.Struct({ "jive-daemon": e.Schema.Literal("./commands/jive-daemon") }),
        scripts: e.Schema.Struct({ postinstall: e.Schema.Literal("node ./postinstall.cjs") }),
        jive: e.Schema.Struct({ daemons: e.Schema.Array(e.Schema.String) }),
      }),
    );
    const manifest = e.Schema.decodeUnknownSync(published)(yield* fs.readFileString(join(pkg, "package.json")));
    assert.deepEqual(manifest.jive.daemons, ["jive-daemon"]);
    const common = join(library, "src", "internal", "common");
    const expected = yield* fs.readFileString(join(library, "src", "internal", "modules", "builder", "command-launcher.cjs"));
    const commonJs = e.Schema.fromJsonString(e.Schema.Struct({ type: e.Schema.Literal("commonjs") }));
    for (const folder of ["commands", "bin"]) {
      const file = join(pkg, folder, "jive-daemon");
      const info = yield* fs.lstat(file);
      assert.equal(info.type, "File");
      assert((info.mode & 0o111) !== 0);
      assert.equal(yield* fs.readFileString(file), expected);
      e.Schema.decodeUnknownSync(commonJs)(yield* fs.readFileString(join(pkg, folder, "package.json")));
    }
    assert.equal(yield* fs.readFileString(join(pkg, "postinstall.cjs")), yield* fs.readFileString(join(common, "postinstall.cjs")));
  }
  yield* run(["bun", "run", "jive:cicd:build"]);
  const result = yield* e.Effect.result(e.Effect.gen(() => run(["bun", "run", "jive:cicd:audit"])));
  const types = yield* e.Effect.result(e.Effect.gen(() => run(["bun", "node_modules/typescript/bin/tsc", "--noEmit", "-p", "tsconfig.json"])));
  const lint = yield* e.Effect.result(e.Effect.gen(() => run([binary, "lint", ...files])));
  const fmt = ["bun", `--config=${dependency}/bunfig.toml`, "fmt", "--no-script", "--no-config", "--no-editorconfig"];
  const format = yield* e.Effect.result(e.Effect.gen(() => run([...fmt, "--check", ...files])));
  if (e.Result.isFailure(format)) {
    yield* run([...fmt, ...files]);
    yield* run(["git", "diff", "--", ...files]);
    return yield* e.Effect.fail(format.failure);
  }
  if (e.Result.isFailure(types)) return yield* e.Effect.fail(types.failure);
  if (e.Result.isFailure(lint)) return yield* e.Effect.fail(lint.failure);
  if (e.Result.isFailure(result)) return yield* e.Effect.fail(result.failure);
  assert.match(result.success, /^\s*5 pass\s*$/m);
  assert.doesNotMatch(result.success, /^\s*[1-9]\d* skip/m);
  assert(result.success.includes(`Native daemon recovery and cleanup verified on ${target}`));
  assert(!(yield* fs.exists(join(homedir, ".jive"))));
  assert(!(yield* fs.readDirectory(temp)).some((name) => /^(jd|jr)-/.test(name)));
  yield* run(["git", "diff", "--exit-code", "--", ...files, "package.json", "bun.lock"]);
  yield* e.Effect.log(`${target}: five cases, native recovery, cleanup, typecheck, lint and format passed with ${revision}`);
});

await e.Effect.runPromise(e.pipe(audit, e.Effect.scoped, e.Effect.provide(BunFileSystem.layer)));
