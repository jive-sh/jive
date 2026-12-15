import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { TOOL_NAME } from "@/constants";

const root = path.resolve(import.meta.dir, "../..");
const skip = process.env["CI"] !== "true" || process.platform === "win32";

test.skipIf(skip)("compiled organization login publishes keys for user whoami and logout, and fails closed without a directory", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({
      directory: path.join(root, "node_modules"), prefix: "jv2-",
    }));
    const command = path.join(home, TOOL_NAME);
    yield* os.compileExecutable({
      root, entrypoint: path.join(import.meta.dir, "organization-login.ts"), outfile: command,
      target: "bun-" + process.platform + "-" + process.arch,
    });
    yield* fs.chmod(command, 0o755);
    // The CLI sees only this directory on PATH. Never launch a browser on the runner.
    for (const opener of ["open", "xdg-open"]) yield* fs.symlink("/usr/bin/true", path.join(home, opener));

    // The real socket checks the peer against the jive beside its own executable.
    const runtime = path.join(home, "bun");
    yield* fs.copyFile(process.execPath, runtime);
    yield* fs.chmod(runtime, 0o755);
    const result = yield* os.spawnProcess({
      command: runtime, args: [path.join(import.meta.dir, "organization-login.fixture.ts")],
      cwd: home, env: { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] }, timeoutMs: 90_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  }), e.Effect.scoped, e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 180_000);
