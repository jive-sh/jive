import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { EffectGen } from "effective-modules";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import { BunImpl } from "./impl";
import { LinkScope, type IBun, type WorkspaceLink } from "./interface";

/**
 * Linking on a scratch workspace inside this package's node_modules: each package is a directory with a package.json,
 * each dependent's node_modules holds a stand-in for the registry copy, and no bun runs (the host records the
 * `bun install` that unlinking asks for).
 */

const scratchRoot = path.join(import.meta.dir, "..", "..", "..", "node_modules", ".cache", "jive-test-scratch");
mkdirSync(scratchRoot, { recursive: true });
const scratch = realpathSync(mkdtempSync(path.join(scratchRoot, "link-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let workspace = "";
const directory = (name: string) => path.join(workspace, name);
const installedIn = (dependent: string, dependency: string) => path.join(directory(dependent), "node_modules", ...dependency.split("/"));
const spawned: Array<{ command: string; args: ReadonlyArray<string>; maybeCwd: e.Option.Option<string> }> = [];

const NOTHING_INSTALLED: ReadonlyArray<string> = [];
function writePackage(name: string, manifest: Record<string, unknown>, { installed = NOTHING_INSTALLED, folder = name } = {}) {
  mkdirSync(directory(folder), { recursive: true });
  writeFileSync(path.join(directory(folder), "package.json"), e.Formatter.formatJson({ name, ...manifest }, { space: 2 }));
  for (const dependency of installed) {
    mkdirSync(installedIn(folder, dependency), { recursive: true });
    writeFileSync(path.join(installedIn(folder, dependency), "package.json"), JSON.stringify({ name: dependency, version: "0.0.1" }));
  }
}

function writeBuild(folder: string, manifest: Record<string, unknown>) {
  mkdirSync(path.join(directory(folder), "dist", "base"), { recursive: true });
  writeFileSync(path.join(directory(folder), "dist", "base", "package.json"), JSON.stringify(manifest));
}

beforeEach(() => {
  workspace = mkdtempSync(path.join(scratch, "workspace-"));
  spawned.length = 0;
  // Imported from its checkout: its source package.json names an entry point.
  writePackage("@acme/source", { version: "2.0.0", exports: { ".": "./index.ts" } });
  // Built by a Jive abstract: only dist/base is importable, and it is of the checkout's version.
  writePackage("built", { version: "1.0.0" });
  writeBuild("built", { name: "built", version: "1.0.0-local" });
  writePackage("stale", { version: "1.0.0" });
  writeBuild("stale", { name: "stale", version: "0.9.0-local" });
  writePackage("unbuilt", { version: "1.0.0" });
  writePackage("peer", { version: "1.0.0", main: "index.js" });
  writePackage("twin", { version: "1.0.0", main: "index.js" }, { folder: "twin-a" });
  writePackage("twin", { version: "1.0.0", main: "index.js" }, { folder: "twin-b" });
  writePackage(
    "app",
    {
      version: "0.0.0",
      dependencies: { "@acme/source": "1.0.0", built: "^1.0.0", stale: "1.0.0", unbuilt: "1.0.0", twin: "1.0.0", "not-in-workspace": "1.0.0" },
      peerDependencies: { peer: "^1.0.0" },
    },
    { installed: ["@acme/source", "built", "stale", "unbuilt", "twin", "not-in-workspace"] },
  );
  writePackage(
    "pinned-locally",
    { version: "0.0.0", devDependencies: { "@acme/source": "link:@acme/source", built: "1.0.0" } },
    { installed: ["@acme/source", "built"] },
  );
});

const repositories = () => ["@acme/source", "built", "stale", "unbuilt", "peer", "twin-a", "twin-b", "app", "pinned-locally"].map(directory);

/** The host as the bun module sees it, except that a process it starts is recorded and exits 0. */
const recordingHost = e.Layer.effect(
  OSPlatform,
  e.Effect.gen(function* () {
    const real = yield* OSPlatform;
    return Object.assign(Object.create(real), {
      *spawnProcess(input: SpawnProcessInput) {
        spawned.push({ command: input.command, args: input.args, maybeCwd: input.maybeCwd });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
  }),
).pipe(e.Layer.provide(OSPlatformImpl.Layer));

function run<A>(use: (bun: IBun) => EffectGen<A, unknown>): Promise<A> {
  return e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* use(yield* modules.bun);
      }),
      e.Effect.provide(BunImpl.Layer),
      e.Effect.provide(CommandEchoImpl.Layer),
      e.Effect.provide(recordingHost),
      e.Effect.provide(BunServices.layer),
    ),
  );
}

const linkAll = (scope: LinkScope = LinkScope.Workspace()) => run((bun) => bun.linkWorkspace({ repositories: repositories(), scope }));
const linkOf = (links: ReadonlyArray<WorkspaceLink>, dependent: string, dependency: string) =>
  links.filter((link) => link.dependent === dependent && link.dependency === dependency);
const resultOf = (links: ReadonlyArray<WorkspaceLink>, dependent: string, dependency: string): string =>
  linkOf(links, dependent, dependency)
    .map(({ result }) => result._tag)
    .join();
const pointsAt = (dependent: string, dependency: string) =>
  lstatSync(installedIn(dependent, dependency)).isSymbolicLink() ? realpathSync(installedIn(dependent, dependency)) : "registry copy";

test("load prepares only the reachable links and substitutes the direct pin for the real checkout's install", async () => {
  writePackage("fresh", { dependencies: { "@acme/inner": "1.0.0" } });
  writePackage("@acme/inner", { version: "1.0.0", main: "index.js", dependencies: { built: "^1.0.0" } });
  writePackage("unrelated", { dependencies: { built: "^1.0.0" } });
  writePackage("built", { version: "1.0.0", dependencies: { "@acme/inner": "1.0.0" }, devDependencies: { peer: "1.0.0" } });
  const packages = ["fresh", "@acme/inner", "built", "unrelated", "peer"].map(directory);
  const load = () => run((bun) => bun.install({ directory: directory("fresh"), packageName: "fresh", workspaceRoot: workspace, repositories: packages }));
  await load();
  await load();
  expect(pointsAt("fresh", "@acme/inner")).toBe(directory("@acme/inner"));
  expect(pointsAt("@acme/inner", "built")).toBe(path.join(directory("built"), "dist", "base"));
  expect(pointsAt("built", "@acme/inner")).toBe(directory("@acme/inner"));
  expect(existsSync(installedIn("built", "peer"))).toBe(false);
  expect(existsSync(installedIn("unrelated", "built"))).toBe(false);
  const install = { command: "bun", args: ["add", "--no-save", "@acme/inner@link:./../@acme/inner"], maybeCwd: e.Option.some(directory("fresh")) };
  expect(spawned).toEqual([install, install]);
});

describe("linking the workspace's packages", () => {
  test("each dependency on a workspace package points at its checkout, or at its build when only the build is importable", async () => {
    const links = await linkAll();

    expect(resultOf(links, "app", "@acme/source")).toBe("Linked");
    expect(pointsAt("app", "@acme/source")).toBe(directory("@acme/source"));
    expect(resultOf(links, "app", "built")).toBe("Linked");
    expect(pointsAt("app", "built")).toBe(path.join(directory("built"), "dist", "base"));
    // Relative, as `bun link` writes it.
    expect(path.isAbsolute(readlinkSync(installedIn("app", "built")))).toBe(false);
  });

  test("the checkout wins over a pin it doesn't meet, and the link says so", async () => {
    const links = await linkAll();
    expect(linkOf(links, "app", "@acme/source")).toMatchObject([
      { specifier: "1.0.0", maybeCheckoutVersion: e.Option.some("2.0.0"), specifierSatisfied: false },
    ]);
    expect(linkOf(links, "app", "built")).toMatchObject([{ specifierSatisfied: true }]);
  });

  test("what isn't linked is left as installed, with the reason", async () => {
    const links = await linkAll();
    expect(resultOf(links, "app", "stale")).toBe("StaleBuild");
    expect(resultOf(links, "app", "unbuilt")).toBe("NotBuilt");
    expect(resultOf(links, "app", "peer")).toBe("NotInstalled");
    expect(resultOf(links, "app", "twin")).toBe("SameName");
    expect(resultOf(links, "pinned-locally", "@acme/source")).toBe("LocalSpecifier");
    expect(linkOf(links, "app", "not-in-workspace")).toEqual([]);
    for (const dependency of ["stale", "unbuilt", "twin", "not-in-workspace"]) expect(pointsAt("app", dependency)).toBe("registry copy");
    expect(pointsAt("pinned-locally", "@acme/source")).toBe("registry copy");
    expect(existsSync(installedIn("app", "peer"))).toBe(false);
  });

  test("init links missing required packages all the way down a fresh workspace without installing", async () => {
    writePackage("fresh", { dependencies: { "@acme/inner": "1.0.0" }, optionalDependencies: { peer: "^1.0.0" } });
    writePackage("@acme/inner", { version: "1.0.0", main: "index.js", dependencies: { built: "^1.0.0" } });
    const packages = ["fresh", "@acme/inner", "built", "peer"].map(directory);
    const link = () => run((bun) => bun.linkWorkspace({ repositories: packages, scope: LinkScope.Workspace() }));
    const first = await link();
    expect(pointsAt("fresh", "@acme/inner")).toBe(directory("@acme/inner"));
    expect(pointsAt("@acme/inner", "built")).toBe(path.join(directory("built"), "dist", "base"));
    expect(existsSync(installedIn("fresh", "peer"))).toBe(false);
    expect(await link()).toEqual(first);
    expect(spawned).toEqual([]);
  });

  test("init refuses a redirected scope even when the other directory already has the package", async () => {
    writePackage("fresh", { dependencies: { "@acme/source": "2.0.0" } });
    const target = installedIn("app", "@acme/source");
    const before = readFileSync(path.join(target, "package.json"), "utf8");
    mkdirSync(path.join(directory("fresh"), "node_modules"));
    symlinkSync(path.dirname(target), installedIn("fresh", "@acme"), "dir");
    const packages = ["fresh", "@acme/source"].map(directory);
    await expect(run((bun) => bun.linkWorkspace({ repositories: packages, scope: LinkScope.Workspace() }))).rejects.toBeDefined();
    expect(readFileSync(path.join(target, "package.json"), "utf8")).toBe(before);
    expect(pointsAt("app", "@acme/source")).toBe("registry copy");
  });

  test("init never replaces an unrelated package occupying a workspace dependency's path", async () => {
    const manifest = path.join(installedIn("app", "built"), "package.json");
    writeFileSync(manifest, '{"name":"some-other-package"}');
    await expect(linkAll()).rejects.toBeDefined();
    expect(readFileSync(manifest, "utf8")).toBe('{"name":"some-other-package"}');
  });

  test("init leaves missing incompatible, local and optional packages alone, and load keeps its installed-only scope", async () => {
    writePackage("fresh", {
      dependencies: { "@acme/source": "1.0.0", peer: "file:../peer" },
      devDependencies: { built: "^1.0.0" },
      optionalDependencies: { built: "^1.0.0" },
    });
    const packages = ["fresh", "@acme/source", "peer", "built"].map(directory);
    await run((bun) => bun.linkWorkspace({ repositories: packages, scope: LinkScope.Workspace() }));
    expect(existsSync(path.join(directory("fresh"), "node_modules"))).toBe(false);
    writePackage("fresh", { devDependencies: { built: "^1.0.0" } });
    await run((bun) => bun.linkWorkspace({ repositories: packages, scope: LinkScope.Touching({ directory: directory("fresh") }) }));
    expect(existsSync(installedIn("fresh", "built"))).toBe(false);
    await run((bun) => bun.linkWorkspace({ repositories: packages, scope: LinkScope.Workspace() }));
    expect(pointsAt("fresh", "built")).toBe(path.join(directory("built"), "dist", "base"));
  });

  test("no package.json changes, nothing runs, and linking again changes nothing", async () => {
    const manifests = () => repositories().map((repository) => readFileSync(path.join(repository, "package.json"), "utf8"));
    const before = manifests();
    const first = await linkAll();
    const second = await linkAll();
    expect(manifests()).toEqual(before);
    expect(second).toEqual(first);
    expect(spawned).toEqual([]);
  });

  test("a package that states no version links to a build that states none, and to no build that states one", async () => {
    writePackage("unversioned", {});
    writeBuild("unversioned", { name: "unversioned" });
    writePackage("unversioned-stale", {});
    writeBuild("unversioned-stale", { name: "unversioned-stale", version: "1.0.0" });
    writePackage("build-unversioned", { version: "1.0.0" });
    writeBuild("build-unversioned", { name: "build-unversioned" });
    const names = ["unversioned", "unversioned-stale", "build-unversioned"];
    writePackage("app", { dependencies: Object.fromEntries(names.map((name) => [name, "*"])) }, { installed: names });
    const links = await run((bun) => bun.linkWorkspace({ repositories: [...names, "app"].map(directory), scope: LinkScope.Workspace() }));
    expect(links.map(({ dependency, specifierSatisfied, result }) => `${dependency}: ${result._tag}, ${specifierSatisfied}`)).toEqual([
      "unversioned: Linked, false",
      "unversioned-stale: StaleBuild, false",
      "build-unversioned: StaleBuild, true",
    ]);
  });

  test("a build that names another package is no build of this one", async () => {
    writePackage("renamed", { version: "1.0.0" });
    writeBuild("renamed", { name: "its-old-name", version: "1.0.0" });
    writePackage("app", { dependencies: { renamed: "1.0.0" } }, { installed: ["renamed"] });
    const links = await run((bun) => bun.linkWorkspace({ repositories: ["renamed", "app"].map(directory), scope: LinkScope.Workspace() }));
    expect(links.map(({ result }) => result._tag)).toEqual(["NotBuilt"]);
  });

  test("a scope links into and out of one package", async () => {
    const touching = await linkAll(LinkScope.Touching({ directory: directory("built") }));
    expect(touching.map((link) => `${link.dependency} into ${link.dependent}`).sort()).toEqual(["built into app", "built into pinned-locally"]);
  });

  function* unexpectedRemoval(): EffectGen<void> {
    return yield* e.Effect.die("A failed link replacement must stop checkout removal");
  }

  test("a successful Bun exit without a replacement keeps every link to the checkout's build", async () => {
    await linkAll();
    await expect(
      run((bun) => bun.unlinkPackage({ repositories: repositories(), packageDirectory: directory("built"), removeCheckout: unexpectedRemoval })),
    ).rejects.toBeInstanceOf(BadPreconditionsError);
    for (const name of ["app", "pinned-locally"]) expect(pointsAt(name, "built")).toBe(path.join(directory("built"), "dist", "base"));
    expect(pointsAt("app", "@acme/source")).toBe(directory("@acme/source"));
    expect(spawned).toHaveLength(1);
    const install = e.Option.getOrThrow(e.Array.head(spawned));
    expect(install.args).toContain("--ignore-scripts");
    const prepared = e.Option.getOrThrow(install.maybeCwd);
    expect(path.basename(prepared)).toMatch(/^\.jive-prepare-/);
    expect(existsSync(prepared)).toBe(true);
    expect(existsSync(path.join(prepared, ".npmrc"))).toBe(false);
    expect(existsSync(path.join(prepared, "bunfig.toml"))).toBe(false);
  });

  test("unload refuses a redirected scope without touching the link behind it", async () => {
    await linkAll();
    writePackage("redirected", { dependencies: { "@acme/source": "1.0.0" } });
    mkdirSync(directory("redirected/node_modules"));
    symlinkSync(installedIn("app", "@acme"), installedIn("redirected", "@acme"), "dir");
    const packages = ["@acme/source", "redirected"].map(directory);
    await expect(
      run((bun) => bun.unlinkPackage({ repositories: packages, packageDirectory: directory("@acme/source"), removeCheckout: unexpectedRemoval })),
    ).rejects.toBeInstanceOf(BadPreconditionsError);
    expect(spawned).toEqual([]);
    expect(pointsAt("app", "@acme/source")).toBe(directory("@acme/source"));
  });
});
