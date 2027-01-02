import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { EffectGen } from "effective-modules";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AbstractCreateCodeImpl } from "@/modules/abstract-create-code/impl";
import { AbstractSource, type Abstract } from "@/modules/abstracts/interface";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import { BunImpl } from "./impl";
import type { IBun } from "./interface";

const scratchRoot = path.join(import.meta.dir, "..", "..", "..", "node_modules", ".cache", "jive-test-scratch");
mkdirSync(scratchRoot, { recursive: true });
const scratch = realpathSync(mkdtempSync(path.join(scratchRoot, "install-published-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface RecordedSpawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly maybeCwd: e.Option.Option<string>;
  readonly maybeEnv: e.Option.Option<Readonly<Record<string, string>>>;
  readonly cacheDirectoryExistedDuringSpawn: boolean;
}

const CACHE_DIR_FLAG_PREFIX = "--cache-dir=";

function cacheDirectoryFromArgs(args: ReadonlyArray<string>): e.Option.Option<string> {
  return e.pipe(
    e.Array.findFirst(args, (arg) => arg.startsWith(CACHE_DIR_FLAG_PREFIX)),
    e.Option.map((arg) => arg.slice(CACHE_DIR_FLAG_PREFIX.length)),
  );
}

function withIsolatedCacheEnv<A>(cacheDirectory: string, run: () => Promise<A>): Promise<A> {
  const maybeOriginal = e.Option.fromUndefinedOr(process.env["BUN_INSTALL_CACHE_DIR"]);
  process.env["BUN_INSTALL_CACHE_DIR"] = cacheDirectory;
  return run().finally(() => {
    if (e.Option.isSome(maybeOriginal)) process.env["BUN_INSTALL_CACHE_DIR"] = maybeOriginal.value;
    else delete process.env["BUN_INSTALL_CACHE_DIR"];
  });
}

async function packPackage(files: Readonly<Record<string, string>>): Promise<Uint8Array> {
  const archiveEntries = Object.fromEntries(Object.entries(files).map(([filePath, contents]) => [`package/${filePath}`, new TextEncoder().encode(contents)]));
  return new Bun.Archive(archiveEntries, { compress: "gzip" }).bytes();
}

describe("BunImpl.installPublishedDependencies", () => {
  let runRoot = "";
  let packageDirectory = "";
  const spawned: Array<RecordedSpawn> = [];
  let spawnBehavior: "succeed" | "exit-nonzero" | "fail-spawn" = "succeed";

  beforeEach(() => {
    runRoot = mkdtempSync(path.join(scratch, "run-"));
    packageDirectory = path.join(runRoot, "package");
    mkdirSync(packageDirectory, { recursive: true });
    spawned.length = 0;
    spawnBehavior = "succeed";
  });

  const recordingHost = e.Layer.effect(
    OSPlatform,
    e.Effect.gen(function* () {
      const real = yield* OSPlatform;
      return Object.assign(Object.create(real), {
        *spawnProcess(input: SpawnProcessInput) {
          const maybeCacheDir = cacheDirectoryFromArgs(input.args);
          spawned.push({
            command: input.command,
            args: input.args,
            maybeCwd: input.maybeCwd,
            maybeEnv: input.maybeEnv,
            cacheDirectoryExistedDuringSpawn: e.Option.exists(maybeCacheDir, (dir) => existsSync(dir)),
          });
          if (spawnBehavior === "fail-spawn") return yield* e.Effect.fail("bun executable not found");
          return { exitCode: spawnBehavior === "exit-nonzero" ? 1 : 0, stdout: "", stderr: "" };
        },
      });
    }),
  ).pipe(e.Layer.provide(OSPlatformImpl.Layer));

  function runWithMockHost<A>(use: (bun: IBun) => EffectGen<A, unknown>): Promise<e.Exit.Exit<A, unknown>> {
    return e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* use(yield* modules.bun);
        }),
        e.Effect.provide(BunImpl.Layer),
        e.Effect.provide(CommandEchoImpl.Layer),
        e.Effect.provide(recordingHost),
        e.Effect.provide(BunServices.layer),
        e.Effect.exit,
      ),
    );
  }

  test("passes --production, --ignore-scripts, --omit=optional, --no-cache, and an ephemeral cache dir that overrides BUN_INSTALL_CACHE_DIR and is removed afterwards", async () => {
    const inheritedCache = path.join(runRoot, "inherited-global-cache");
    mkdirSync(inheritedCache, { recursive: true });

    const exit = await withIsolatedCacheEnv(inheritedCache, () =>
      runWithMockHost((bun) => bun.installPublishedDependencies({ directory: packageDirectory, packageName: "jive-abstract-example@1.2.3" })),
    );

    expect(exit).toEqual(e.Exit.void);
    expect(spawned).toHaveLength(1);
    const call = e.Option.getOrThrow(e.Array.head(spawned));
    expect(call.command).toBe("bun");
    expect(call.maybeCwd).toEqual(e.Option.some(packageDirectory));
    expect(call.args.slice(0, 5)).toEqual(["install", "--production", "--ignore-scripts", "--omit=optional", "--no-cache"]);
    expect(call.args).toHaveLength(6);

    const cacheDirectory = e.Option.getOrThrow(cacheDirectoryFromArgs(call.args));
    expect(path.dirname(cacheDirectory)).toBe(runRoot);
    expect(path.basename(cacheDirectory).startsWith(".bun-cache-")).toBe(true);
    expect(call.cacheDirectoryExistedDuringSpawn).toBe(true);
    expect(existsSync(cacheDirectory)).toBe(false);

    const env = e.Option.getOrThrow(call.maybeEnv);
    expect(e.Record.get(env, "BUN_INSTALL_CACHE_DIR")).toEqual(e.Option.some(cacheDirectory));
    expect(e.Record.get(env, "BUN_INSTALL_CACHE_DIR")).not.toEqual(e.Option.some(inheritedCache));
  });

  test("removes the temporary Bun cache directory when bun install exits nonzero", async () => {
    spawnBehavior = "exit-nonzero";

    const exit = await runWithMockHost((bun) => bun.installPublishedDependencies({ directory: packageDirectory, packageName: "jive-abstract-example@1.2.3" }));

    expect(e.Exit.isFailure(exit)).toBe(true);
    expect(spawned).toHaveLength(1);
    const call = e.Option.getOrThrow(e.Array.head(spawned));
    const cacheDirectory = e.Option.getOrThrow(cacheDirectoryFromArgs(call.args));
    expect(call.cacheDirectoryExistedDuringSpawn).toBe(true);
    expect(existsSync(cacheDirectory)).toBe(false);
  });

  test("removes the temporary Bun cache directory when spawning bun fails", async () => {
    spawnBehavior = "fail-spawn";

    const exit = await runWithMockHost((bun) => bun.installPublishedDependencies({ directory: packageDirectory, packageName: "jive-abstract-example@1.2.3" }));

    expect(e.Exit.isFailure(exit)).toBe(true);
    expect(spawned).toHaveLength(1);
    const call = e.Option.getOrThrow(e.Array.head(spawned));
    const cacheDirectory = e.Option.getOrThrow(cacheDirectoryFromArgs(call.args));
    expect(call.cacheDirectoryExistedDuringSpawn).toBe(true);
    expect(existsSync(cacheDirectory)).toBe(false);
  });

  test("real temporary abstract unpack omits optional platform binaries and leaves an isolated BUN_INSTALL_CACHE_DIR empty", async () => {
    const depTarball = await packPackage({
      "package.json": JSON.stringify({ name: "tiny-runtime-dep", version: "1.0.0", type: "module", main: "./index.js" }),
      "index.js": 'export const choices = ["managed", "self-hosted"];\n',
    });
    const optionalTarball = await packPackage({
      "package.json": JSON.stringify({ name: "fake-multi-call-binary", version: "1.0.0" }),
      "multi-call-binary": "placeholder",
    });
    const devTarball = await packPackage({
      "package.json": JSON.stringify({ name: "never-installed-dev", version: "1.0.0" }),
      "index.js": "export const unused = true;\n",
    });

    const requestedPaths: Array<string> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request): Response {
        const url = new URL(request.url);
        const { origin, pathname } = url;
        requestedPaths.push(pathname);
        if (pathname === "/tiny-runtime-dep") {
          return Response.json({
            name: "tiny-runtime-dep",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "tiny-runtime-dep",
                version: "1.0.0",
                type: "module",
                main: "./index.js",
                dist: { tarball: `${origin}/tiny-runtime-dep-1.0.0.tgz` },
              },
            },
          });
        }
        if (pathname === "/fake-multi-call-binary") {
          return Response.json({
            name: "fake-multi-call-binary",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "fake-multi-call-binary",
                version: "1.0.0",
                dist: { tarball: `${origin}/fake-multi-call-binary-1.0.0.tgz` },
              },
            },
          });
        }
        if (pathname === "/never-installed-dev") {
          return Response.json({
            name: "never-installed-dev",
            "dist-tags": { latest: "1.0.0" },
            versions: {
              "1.0.0": {
                name: "never-installed-dev",
                version: "1.0.0",
                dist: { tarball: `${origin}/never-installed-dev-1.0.0.tgz` },
              },
            },
          });
        }
        if (pathname === "/tiny-runtime-dep-1.0.0.tgz") return new Response(depTarball);
        if (pathname === "/fake-multi-call-binary-1.0.0.tgz") return new Response(optionalTarball);
        if (pathname === "/never-installed-dev-1.0.0.tgz") return new Response(devTarball);
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const port = e.Option.getOrThrow(e.Option.fromUndefinedOr(server.port));
      const home = mkdtempSync(path.join(runRoot, "home-"));
      const isolatedGlobalCache = mkdtempSync(path.join(runRoot, "global-bun-cache-"));
      const postinstallMarker = path.join(runRoot, "postinstall-ran");
      const abstractTarball = await packPackage({
        "package.json": JSON.stringify({
          name: "jive-abstract-cache-check",
          version: "1.0.0",
          type: "module",
          main: "./dist/index.js",
          exports: { ".": { import: "./dist/index.js" } },
          dependencies: { "tiny-runtime-dep": "1.0.0" },
          optionalDependencies: { "fake-multi-call-binary": "1.0.0" },
          devDependencies: { "never-installed-dev": "1.0.0" },
          scripts: { postinstall: `echo ran > ${JSON.stringify(postinstallMarker)}` },
        }),
        ".npmrc": `registry=http://127.0.0.1:${port}/\n`,
        "dist/index.js": [
          'import { choices } from "tiny-runtime-dep";',
          "export const abstractCreate = {",
          "  inputs: {",
          '    hosting: { _tag: "Choice", *options() { return choices; } },',
          "  },",
          "  *afterTemplate() {},",
          "};",
          "",
        ].join("\n"),
      });

      const abstract: Abstract = {
        name: "jive-abstract-cache-check",
        version: "1.0.0",
        replacements: { "example-name": "packageName" },
        templateFiles: [],
        hasEntrypoint: true,
        source: AbstractSource.Registry({ tarballUrl: `http://127.0.0.1:${port}/abstract.tgz`, tarball: abstractTarball }),
      };

      const scratchHost = e.Layer.effect(
        OSPlatform,
        e.Effect.gen(function* () {
          const real = yield* OSPlatform;
          return Object.assign(Object.create(real), {
            *getHomeDirectory() {
              return home;
            },
          });
        }),
      ).pipe(e.Layer.provide(OSPlatformImpl.Layer));

      const options = await withIsolatedCacheEnv(isolatedGlobalCache, () =>
        e.Effect.runPromise(
          e.pipe(
            e.Effect.scoped(
              e.Effect.gen(function* () {
                const createCode = yield* modules.abstractCreateCode;
                const maybeCreate = yield* createCode.load(abstract);
                const loaded = e.Option.getOrThrow(maybeCreate);
                const hosting = e.Option.getOrThrow(e.Record.get(loaded.inputs, "hosting"));
                if (hosting._tag !== "Choice") return yield* e.Effect.fail("expected Choice input");
                return yield* hosting.options();
              }),
            ),
            e.Effect.provide(AbstractCreateCodeImpl.Layer),
            e.Effect.provide(BunImpl.Layer),
            e.Effect.provide(CommandEchoImpl.Layer),
            e.Effect.provide(scratchHost),
            e.Effect.provide(BunServices.layer),
          ),
        ),
      );

      expect(options).toEqual(["managed", "self-hosted"]);
      expect(requestedPaths).toContain("/tiny-runtime-dep-1.0.0.tgz");
      expect(requestedPaths).not.toContain("/fake-multi-call-binary-1.0.0.tgz");
      expect(requestedPaths).not.toContain("/never-installed-dev-1.0.0.tgz");
      expect(readdirSync(isolatedGlobalCache)).toEqual([]);
      expect(existsSync(postinstallMarker)).toBe(false);
      expect(readdirSync(jiveHomePaths(home).abstractsDirectory)).toEqual([]);
    } finally {
      await server.stop(true);
    }
  }, 30_000);
});
