import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { DAEMON_NAME, PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { fileIdentity } from "@/modules/caller-chain/peer-program";

const root = path.resolve(import.meta.dir, "../../..");
const skip = process.env["CI"] !== "true" || process.platform === "win32";

test.skipIf(skip)("installed user whoami reports live memberships and refreshes published organization keys", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    // Keep the socket path short and the installation, session and keys inside one disposable home.
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({
      directory: path.join(root, "node_modules"), prefix: "jw-",
    }));
    const env = { HOME: home, TMPDIR: home, CI: "true", PATH: process.env["PATH"] };
    const platform = process.platform + "-" + process.arch;
    const dependency = path.join(home, "node_modules", PACKAGE_NAME + "-" + platform);
    yield* fs.copy(path.join(root, "dist", "base"), home);
    yield* fs.chmod(home, 0o700);
    yield* fs.makeDirectory(path.dirname(dependency), { recursive: true });
    yield* fs.copy(path.join(root, "dist", platform), dependency);
    const install = yield* os.spawnProcess({
      command: process.execPath, args: [path.join(home, "postinstall.cjs"), "--repair-only"],
      cwd: home, env, timeoutMs: 15_000,
    });
    expect(install.exitCode, install.stderr).toBe(0);
    const bin = path.join(home, "bin");
    expect(fileIdentity(path.join(bin, TOOL_NAME))).toEqual(fileIdentity(path.join(bin, DAEMON_NAME)));

    // The production socket checks the peer against the jive installed beside its own executable.
    const runtime = path.join(bin, "bun");
    yield* fs.copyFile(process.execPath, runtime);
    yield* fs.chmod(runtime, 0o755);
    const result = yield* os.spawnProcess({
      command: runtime, args: [path.join(import.meta.dir, "installed-whoami.fixture.ts")],
      cwd: home, env, timeoutMs: 45_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  }), e.Effect.scoped, e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 75_000);
