import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { TOOL_NAME } from "@/constants";

const root = path.resolve(import.meta.dir, "../..");
const skip = process.env["CI"] !== "true" || process.platform === "win32";
const host = e.Layer.provideMerge(OSPlatformImpl.Layer, BunServices.layer);

function* install() {
  const fs = yield* e.FileSystem.FileSystem;
  const os = yield* OSPlatform;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({
    directory: path.join(root, "node_modules"), prefix: ".jo-",
  }));
  const command = path.join(home, TOOL_NAME);
  const platform = process.platform + "-" + process.arch;
  yield* fs.copyFile(path.join(root, "dist", platform, "multi-call-binary"), command);
  yield* fs.chmod(command, 0o755);
  return { home, command, os, fs };
}

test.skipIf(skip)("the built jive sets up and removes completion only in its private zsh profile", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const { home, command, os, fs } = yield* install();
    // The launcher checks PATH and skips automatic setup when CI is present.
    const env = { HOME: home, ZDOTDIR: home, TMPDIR: home, PATH: home, SHELL: "/bin/zsh" };
    const run = function* (flag: string) {
      const result = yield* os.spawnProcess({ command, args: [flag], cwd: home, env, timeoutMs: 10_000 });
      expect(result.exitCode).toBe(0);
      return result;
    };
    const profile = path.join(home, ".zshrc");
    const original = "# Existing shell settings\n";
    yield* fs.writeFileString(profile, original, { flag: "wx", mode: 0o600 });
    const automatic = yield* run("--setup-completion-if-missing");
    expect(automatic.stdout).toBe("");
    expect(automatic.stderr).toContain(profile);
    const installed = yield* fs.readFileString(profile);
    expect(installed).toStartWith(original);
    expect(installed).toContain("'jive' --completion zsh");
    expect((yield* run("--setup-completion")).stdout).toContain(profile);
    expect(yield* fs.readFileString(profile)).toBe(installed);
    expect((yield* run("--remove-completion")).stdout).toContain(profile);
    expect(yield* fs.readFileString(profile)).toBe(original);
    yield* run("--setup-completion-if-missing");
    expect(yield* fs.readFileString(profile)).toBe(original);
    yield* run("--setup-completion");
    expect(yield* fs.readFileString(profile)).toBe(installed);
  }), e.Effect.scoped, e.Effect.provide(host))), 60_000);

function runOperators(scenario: "operators" | "object-store") {
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const { home, os, fs } = yield* install();
    // The daemon identifies its installed peer beside its own executable.
    const runtime = path.join(home, "bun");
    yield* fs.copyFile(process.execPath, runtime);
    yield* fs.chmod(runtime, 0o755);
    const result = yield* os.spawnProcess({
      command: runtime, args: [path.join(import.meta.dir, "installed-operators.fixture.ts"), scenario],
      cwd: home, env: { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] }, timeoutMs: 90_000,
    });
    expect(/fixture-private-session|membershipCheck|private diagnostic|eyJ[\w-]+\.|private-download|X-Amz-Signature/.test(result.stderr)).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.length).toBe(0);
  }), e.Effect.scoped, e.Effect.provide(host)));
}

test.skipIf(skip)("the built jive discovers connector and resource operations independently of checkout and task writes",
  () => runOperators("operators"), 100_000);

test.skipIf(skip)("the built jive offers only listObjects on a registered bucket and prints one page per invocation",
  () => runOperators("object-store"), 100_000);
