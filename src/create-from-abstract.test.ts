import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunFileSystem, BunServices } from "@effect/platform-bun";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { buildTemplate } from "jive-abstract-abstraction";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError } from "@/errors";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AbstractCreateCodeImpl } from "@/modules/abstract-create-code/impl";
import { AbstractReleasesImpl, RELEASE_CHECK_INTERVAL } from "@/modules/abstract-releases/impl";
import { PACKAGE_NAME } from "@/constants";
import { AbstractsImpl, NPM_LISTING_URL, NPM_REGISTRY_URL } from "@/modules/abstracts/impl";
import { BunImpl } from "@/modules/bun/impl";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { jive } from "@/program";

/**
 * `jive create` run in this process with jive's real abstract and create-code loading, against abstracts laid out as
 * their build leaves them: `dist/base` holds the package.json, the emitted entrypoint exporting `abstractCreate`, and
 * the template jive-abstract-abstraction's own template step writes. The licensed abstract's create code offers a
 * license choice its template replaces and a copyright holder only its hook uses, and its hook writes LICENSE. A
 * published abstract comes from a fake npm, through jive-daemon's create cache, whose watch runs here on a test clock.
 * Only the workspace check, the person's pick, npm and the clock are fakes.
 */

const scratch = path.join(import.meta.dir, "..", "node_modules", ".cache", "create-from-abstract-test");
mkdirSync(scratch, { recursive: true });
const workspaceRoot = mkdtempSync(path.join(scratch, "workspace-"));
const home = mkdtempSync(path.join(scratch, "home-"));
afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const LICENSED = "jive-abstract-licensed";
const replacements = { "example-licensed": "packageName", MIT: "license" };

/**
 * The abstract's emitted entrypoint, offering `licenses`. Its hook reaches `licenseText` through `this`, so it only
 * works when jive calls the object the abstract exports. `createInput` is how it makes its `CreateInput`s.
 */
const entrypoint = (input: { readonly createInput: string; readonly licenses: ReadonlyArray<string> }) => `import { Effect, FileSystem, Path } from "effect";
${input.createInput}
export const abstractCreate = {
  inputs: {
    license: CreateInput.Choice({ *options() { return yield* Effect.sync(() => ${JSON.stringify(input.licenses)}); } }),
    holder: CreateInput.FreeText(),
  },
  licenseText(inputs) { return inputs.license + " License, Copyright " + inputs.holder + "\\n"; },
  *afterTemplate({ inputs, packageDirectory }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* Effect.mapError(fs.writeFileString(path.join(packageDirectory, "LICENSE"), this.licenseText(inputs)), (error) => error.message);
  },
};
`;

/** In an abstract published to the fake npm, which installs effect for it from the real npm: a copy of its own, not jive's. */
const OWN_EFFECT = { createInput: 'import { Data } from "effect";\nconst CreateInput = Data.taggedEnum();', dependencies: { effect: "4.1.4" } };

/**
 * Writes an abstract's checkout at `root` and its build into `root/dist/base`, the template by the real template step.
 * `licenses` is what its create code offers; with none, the build exports no entrypoint, as one without `src/index.ts`.
 */
async function buildAbstract(input: {
  readonly root: string;
  readonly name?: string;
  readonly version?: string;
  readonly createInput: string;
  readonly licenses?: ReadonlyArray<string>;
  readonly dependencies: { readonly [name: string]: string };
  readonly scripts?: { readonly [name: string]: string };
}) {
  const name = input.name !== undefined ? input.name : LICENSED;
  const version = input.version !== undefined ? input.version : "1.0.0";
  const built = path.join(input.root, "dist", "base");
  mkdirSync(path.join(input.root, "src", "template"), { recursive: true });
  mkdirSync(path.join(built, "dist"), { recursive: true });
  writeFileSync(path.join(input.root, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(path.join(input.root, "src", "template", "package.json"), `${JSON.stringify({ name: "example-licensed", license: "MIT" }, null, 2)}\n`);
  writeFileSync(path.join(built, "package.json"), JSON.stringify({
    name,
    version: `${version}-local`,
    type: "module",
    ...(input.licenses !== undefined ? { main: "./dist/index.js", exports: { ".": { import: "./dist/index.js" } } } : {}),
    files: ["dist"],
    dependencies: input.dependencies,
    ...(input.scripts !== undefined ? { scripts: input.scripts } : {}),
  }));
  if (input.licenses !== undefined) writeFileSync(path.join(built, "dist", "index.js"), entrypoint({ createInput: input.createInput, licenses: input.licenses }));
  await e.Effect.runPromise(e.pipe(buildTemplate({ rootDir: input.root, abstract: { replacements } }), e.Effect.provide(BunFileSystem.layer)));
  return built;
}

/**
 * A fake npm: each package publishes versions, the last one `latest`, each by an npm account, jive's own unless said
 * otherwise; its name-sorted listing holds every package; anything else is not found. Jive itself is on it.
 */
const JIVES_ACCOUNT = "jives-account";
function fakeNpm() {
  const packages = new Map<string, { latest: string; tarballs: Map<string, Uint8Array>; documents: Map<string, object> }>([
    [PACKAGE_NAME, { latest: "0.0.1", tarballs: new Map([["0.0.1", new Uint8Array()]]), documents: new Map([["0.0.1", { version: "0.0.1", _npmUser: { name: JIVES_ACCOUNT } }]]) }],
  ]);
  const requested: Array<string> = [];
  const listed = new Set<string>();
  const broken = new Set<string>();
  const deprecations = new Map<string, string>();
  const routes = (): ReadonlyMap<string, string | Uint8Array> => {
    const answers = new Map<string, string | Uint8Array>();
    for (const [name, published] of packages) {
      const tarballUrl = (version: string) => `${NPM_REGISTRY_URL}/${name}/-/${name}-${version}.tgz`;
      const documentUrl = `${NPM_REGISTRY_URL}/${name.replace("/", "%2f")}`;
      const deprecated = deprecations.has(name) ? { deprecated: deprecations.get(name) } : {};
      for (const [version, document] of published.documents) answers.set(`${documentUrl}/${version}`, JSON.stringify({ name, ...document, ...deprecated }));
      answers.set(`${documentUrl}/latest`, JSON.stringify({ name, ...published.documents.get(published.latest), ...deprecated }));
      answers.set(documentUrl, JSON.stringify({
        "dist-tags": { latest: published.latest },
        versions: Object.fromEntries([...published.tarballs.keys()].map((version) => [version, { dist: { tarball: tarballUrl(version) }, ...deprecated }])),
      }));
      for (const [version, tarball] of published.tarballs) answers.set(tarballUrl(version), tarball);
    }
    return answers;
  };
  return {
    /** Packs the abstract built at `built` the way npm packs a package and makes it `name`'s latest version. */
    async publish(input: { readonly name: string; readonly version: string; readonly built: string; readonly publisher?: object; readonly padding?: string }) {
      const tarball = await new Bun.Archive(Object.fromEntries(
        readdirSync(input.built, { recursive: true, encoding: "utf8" })
          .filter((entry) => statSync(path.join(input.built, entry)).isFile())
          .map((entry) => [`package/${entry.split(path.sep).join("/")}`, readFileSync(path.join(input.built, entry))]),
      ), { compress: "gzip" }).bytes();
      const existing = packages.get(input.name);
      const tarballs = existing !== undefined ? existing.tarballs : new Map<string, Uint8Array>();
      const documents = existing !== undefined ? existing.documents : new Map<string, object>();
      tarballs.set(input.version, tarball);
      const { jive } = JSON.parse(readFileSync(path.join(input.built, "package.json"), "utf8"));
      documents.set(input.version, { version: input.version, jive, padding: input.padding, _npmUser: input.publisher !== undefined ? input.publisher : { name: JIVES_ACCOUNT } });
      packages.set(input.name, { latest: input.version, tarballs, documents });
    },
    /** Puts a name in the listing that is on no registry, as anyone can publish any name. */
    list(name: string) { listed.add(name); },
    /** Every URL asked for, in order. */
    requested,
    /** Takes `name` off the registry, whose listing may still hold it. */
    unpublish(name: string) { packages.delete(name); },
    /** Marks every version of `name` deprecated, as `npm deprecate` does, leaving its tarballs on the registry. */
    deprecate(input: { readonly name: string; readonly message: string }) { deprecations.set(input.name, input.message); },
    /** Makes every download of `name`'s tarballs fail as an unreachable server does, while its document still answers. */
    breakTarballs(name: string) { broken.add(name); },
    layer: e.Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => {
      const isBroken = [...broken].some((name) => request.url.startsWith(`${NPM_REGISTRY_URL}/${name}/-/`));
      requested.push(request.url);
      const listing = request.url.startsWith(NPM_LISTING_URL) ? JSON.stringify({ rows: [...packages.keys(), ...listed].sort().map((id) => ({ id })) }) : undefined;
      const body = isBroken ? undefined : listing !== undefined ? listing : routes().get(request.url);
      return e.Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body === undefined ? "not found" : body, { status: isBroken ? 503 : body === undefined ? 404 : 200 })));
    })),
  };
}

/** What the person was asked to choose from, in each run. */
let choicesAsked: Array<{ readonly question: string; readonly options: ReadonlyArray<string> }>;
beforeEach(() => { choicesAsked = []; });
const pickApache = TerminalPromptImpl.mockLayer({
  *choose(input: { readonly question: string; readonly options: ReadonlyArray<string> }) {
    choicesAsked.push(input);
    return e.Option.some(input.question === "kind:" ? "plain" : "Apache-2.0");
  },
});

/** The host as jive sees it, with its home in the scratch directory: Bun reads HOME once, at startup. */
const scratchHost = e.Layer.effect(OSPlatform, e.Effect.gen(function* () {
  const real = yield* OSPlatform;
  return Object.assign(Object.create(real), { *getHomeDirectory() { return home; } });
})).pipe(e.Layer.provide(OSPlatformImpl.Layer));

/**
 * Runs `jive create <kind> <args>` the way the entrypoint does. `npm` answers npm's requests when given, and
 * `createCache` stands in for the daemon's socket; without it jive finds no daemon and loads the abstract itself. Every
 * run names the repository `acme/widgets`.
 */
async function create(input: {
  readonly kind?: string;
  readonly args: ReadonlyArray<string>;
  readonly npm?: e.Layer.Layer<HttpClient.HttpClient>;
  readonly createCache?: e.Layer.Layer<e.Context.Service.Identifier<typeof modules.createCache>>;
}) {
  const logs: Array<string> = [];
  const exit = await e.Effect.runPromise(e.pipe(
    Cli.run(jive, { version: "0.0.0-test" }),
    e.Effect.provide(e.Logger.layer([e.Logger.make(({ message }) => {
      logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
    })])),
    e.Effect.provide(input.createCache !== undefined ? input.createCache : e.Layer.empty),
    e.Effect.provide(input.npm !== undefined ? e.pipe(AbstractsImpl.Layer, e.Layer.provide(input.npm), e.Layer.provide(BunFileSystem.layer)) : e.Layer.empty),
    e.Effect.provide(ToolStateImpl.mockLayer({ *assertInWorkspace() { return { workspaceRoot }; } })),
    e.Effect.provide(pickApache),
    e.Effect.provide(ModulesLayer),
    e.Effect.provide(scratchHost),
    e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(["pkg", "create", ...(input.kind === "" ? [] : [input.kind !== undefined ? input.kind : "licensed"]), ...input.args, "--repository", "acme/widgets"]) })),
    e.Effect.provide(BunServices.layer),
    e.Effect.exit,
  ));
  return { exit, logs, error: e.Option.getOrUndefined(e.Exit.findErrorOption(exit)) };
}

/** What `jive <words>`'s Tab answers, asked the way the shell asks it. */
async function complete(input: { readonly words: ReadonlyArray<string>; readonly createCache: e.Layer.Layer<e.Context.Service.Identifier<typeof modules.createCache>> }): Promise<string> {
  const stdout: Array<string> = [];
  await e.Effect.runPromise(e.pipe(
    Cli.run(jive, { version: "0.0.0-test" }),
    e.Effect.provide(input.createCache),
    e.Effect.provide(pickApache),
    e.Effect.provide(ModulesLayer),
    e.Effect.provide(scratchHost),
    e.Effect.provide(e.Stdio.layerTest({
      args: e.Effect.succeed(["--compgen", "pkg", "create", ...input.words]),
      stdout: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => { stdout.push(String(chunk)); })),
    })),
    e.Effect.provide(BunServices.layer),
  ));
  return stdout.join("");
}

const packageDirectory = (name: string) => path.join(workspaceRoot, "packages", name);
const read = (name: string, file: string) => readFileSync(path.join(packageDirectory(name), file), "utf8");
const { abstractsDirectory, createCacheFile } = jiveHomePaths(home);

async function waitFor<A>(input: { readonly probe: () => A | undefined; readonly what: string }): Promise<A> {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const value = input.probe();
    if (value !== undefined) return value;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${input.what}`);
}

/** The version of `name` the daemon's cache file holds, once it holds `version`. */
const cacheFileHolds = (name: string, version: string) => waitFor({
  what: `the create cache to hold ${name} ${version}`,
  probe: () => {
    if (!existsSync(createCacheFile)) return undefined;
    const held = JSON.parse(readFileSync(createCacheFile, "utf8")).packages.find((cached: any) => (cached._tag === "Creatable" ? cached.package.name : cached.name) === name);
    return held !== undefined && (held._tag === "Creatable" ? held.package.version : held.version) === version ? held : undefined;
  },
});

describe("from the workspace's build of the abstract", () => {
  // Inside this package, so the build's imports of effect and jive-abstract-abstraction resolve to its node_modules,
  // as a workspace checkout's resolve to the checkout's.
  beforeAll(() => buildAbstract({ root: packageDirectory(LICENSED), createInput: 'import { CreateInput } from "jive-abstract-abstraction";', licenses: ["MIT", "Apache-2.0"], dependencies: {} }));
  afterAll(() => rmSync(packageDirectory(LICENSED), { recursive: true, force: true }));

  test("lists the options the create code computes, renders the pick, and runs its hook, which writes LICENSE", async () => {
    const { exit } = await create({ args: ["--packageName", "gear", "--holder", "Acme"] });
    expect(exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(JSON.parse(read("gear", "package.json"))).toEqual({ name: "gear", license: "Apache-2.0" });
    expect(read("gear", "LICENSE")).toBe("Apache-2.0 License, Copyright Acme\n");
  });

  test("checks a --license flag against the options the create code computes", async () => {
    expect((await create({ args: ["--packageName", "cog", "--license", "MIT", "--holder", "Acme"] })).exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([]);
    expect(read("cog", "LICENSE")).toBe("MIT License, Copyright Acme\n");

    const { error } = await create({ args: ["--packageName", "sprocket", "--license", "GPL", "--holder", "Acme"] });
    expect(error).toEqual(new BadArgumentError({ argument: "--license", reason: '"GPL" is not one of its options: MIT, Apache-2.0' }));
    expect(existsSync(packageDirectory("sprocket"))).toBe(false);
  });
});

describe("from npm, through jive-daemon's create cache", () => {
  const npm = fakeNpm();
  /** jive-daemon's create cache and its watch over npm, as the daemon composes them, on a test clock. */
  const daemon = e.ManagedRuntime.make(e.pipe(
    WatchedCreateCacheImpl.Layer,
    e.Layer.provideMerge(AbstractReleasesImpl.Layer),
    e.Layer.provideMerge(AbstractsImpl.Layer),
    e.Layer.provideMerge(AbstractCreateCodeImpl.Layer),
    e.Layer.provideMerge(BunImpl.Layer),
    e.Layer.provideMerge(CommandEchoImpl.Layer),
    e.Layer.provideMerge(npm.layer),
    e.Layer.provideMerge(TestClock.layer()),
    e.Layer.provideMerge(scratchHost),
    e.Layer.provideMerge(BunServices.layer),
  ));
  let throughDaemon: e.Layer.Layer<e.Context.Service.Identifier<typeof modules.createCache>>;
  const postinstallRan = path.join(scratch, "postinstall-ran");

  beforeAll(async () => {
    rmSync(createCacheFile, { force: true });
    await npm.publish({
      name: LICENSED,
      version: "1.0.0",
      built: await buildAbstract({
        root: mkdtempSync(path.join(scratch, "registry-abstract-")),
        ...OWN_EFFECT,
        licenses: ["MIT", "Apache-2.0"],
        scripts: { postinstall: `echo ran > ${JSON.stringify(postinstallRan)}` },
      }),
    });
    await npm.publish({
      name: "jive-abstract-plain",
      version: "3.0.0",
      built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-plain", version: "3.0.0", createInput: "", dependencies: {} }),
    });
    const cache = await daemon.runPromise(modules.createCache);
    throughDaemon = e.Layer.succeed(modules.createCache, cache);
    daemon.runFork(e.Effect.gen(function* () { return yield* (yield* modules.abstractReleases).watch(); }));
  }, 120_000);
  afterAll(() => daemon.dispose());

  test("an abstract on npm is loaded into the cache with no one asking for it, installed with no install script run, and its folder removed", async () => {
    await cacheFileHolds(LICENSED, "1.0.0");
    await cacheFileHolds("jive-abstract-plain", "3.0.0");
    expect(existsSync(postinstallRan)).toBe(false);
    expect(readdirSync(abstractsDirectory)).toEqual([]);
  }, 120_000);

  test("jive create takes the package and its options from the cache, then runs its hook", async () => {
    await cacheFileHolds(LICENSED, "1.0.0");
    const { exit, logs } = await create({ args: ["--packageName", "pinion", "--holder", "Acme"], npm: npm.layer, createCache: throughDaemon });
    expect(exit).toEqual(e.Exit.void);
    expect(logs).toContain(`Creating from ${LICENSED} 1.0.0, downloaded from ${NPM_REGISTRY_URL}/${LICENSED}/-/${LICENSED}-1.0.0.tgz; it asks for packageName, license, holder, as jive-daemon's create cache holds them, and jive for repository`);
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(read("pinion", "LICENSE")).toBe("Apache-2.0 License, Copyright Acme\n");
  }, 120_000);

  test("a new version reaches the cache at the watch's next check, and jive create offers its options from then on", async () => {
    await cacheFileHolds(LICENSED, "1.0.0");
    await npm.publish({ name: LICENSED, version: "1.1.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), version: "1.1.0", ...OWN_EFFECT, licenses: ["MIT", "Apache-2.0", "ISC"] }) });

    // Until the next check, the cache still holds 1.0.0, and so does what jive create offers.
    const before = await create({ args: ["--packageName", "pawl", "--license", "ISC", "--holder", "Acme"], npm: npm.layer, createCache: throughDaemon });
    expect(before.error).toEqual(new BadArgumentError({ argument: "--license", reason: '"ISC" is not one of its options: MIT, Apache-2.0' }));

    await daemon.runPromise(TestClock.adjust(RELEASE_CHECK_INTERVAL));
    await cacheFileHolds(LICENSED, "1.1.0");
    const after = await create({ args: ["--packageName", "pawl", "--license", "ISC", "--holder", "Acme"], npm: npm.layer, createCache: throughDaemon });
    expect(after.exit).toEqual(e.Exit.void);
    expect(after.logs.some((line) => line.startsWith(`Creating from ${LICENSED} 1.1.0, downloaded from ${NPM_REGISTRY_URL}/${LICENSED}/-/${LICENSED}-1.1.0.tgz`))).toBe(true);
    expect(read("pawl", "LICENSE")).toBe("ISC License, Copyright Acme\n");
  }, 120_000);

  test("an abstract first published while the daemon runs reaches the cache, and jive create, at the watch's next check", async () => {
    await cacheFileHolds("jive-abstract-plain", "3.0.0");
    await npm.publish({ name: "jive-abstract-brand-new", version: "0.1.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-brand-new", version: "0.1.0", createInput: "", dependencies: {} }) });
    expect((await create({ args: [], kind: "", npm: npm.layer, createCache: throughDaemon })).logs.join("\n")).not.toContain("brand new");

    await daemon.runPromise(TestClock.adjust(RELEASE_CHECK_INTERVAL));
    await cacheFileHolds("jive-abstract-brand-new", "0.1.0");
    const listed = await create({ args: [], kind: "", npm: npm.layer, createCache: throughDaemon });
    expect(listed.logs).toContain("brand new (jive-abstract-brand-new 0.1.0): --packageName <text> --license <text> --repository <owner>/<name>");
    expect(listed.logs.filter((line) => line.includes(PACKAGE_NAME))).toEqual([]);

    npm.unpublish("jive-abstract-brand-new");
    await daemon.runPromise(TestClock.adjust(RELEASE_CHECK_INTERVAL));
    await waitFor({ what: "the unpublished abstract to leave the cache", probe: () => (readFileSync(createCacheFile, "utf8").includes("brand-new") ? undefined : true) });
  }, 120_000);

  test("an abstract another account or a CI's trusted publisher published is listed with who published it, and nothing of it is downloaded or run until jive create asks", async () => {
    const strangersRan = path.join(home, "strangers-code-ran");
    const publishers = [
      { name: "jive-abstract-stranger", publisher: { name: "mallory" }, account: "mallory", licenses: ["MIT", "Apache-2.0"] },
      { name: "jive-abstract-template-only", publisher: { name: "mallory" }, account: "mallory", licenses: undefined },
      { name: "jive-abstract-trusted-ci", publisher: { name: JIVES_ACCOUNT, trustedPublisher: { id: "github" } }, account: "unknown", licenses: ["MIT"] },
      { name: "jive-abstract-spaced", publisher: { name: "GitHub Actions" }, account: "unknown", licenses: ["MIT"] },
    ];
    for (const { name, publisher, licenses } of publishers) {
      const built = await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), name, createInput: OWN_EFFECT.createInput, dependencies: licenses === undefined ? {} : OWN_EFFECT.dependencies, ...(licenses === undefined ? {} : { licenses }) });
      if (licenses !== undefined) writeFileSync(path.join(built, "dist", "index.js"), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(strangersRan)}, "ran ");\n${readFileSync(path.join(built, "dist", "index.js"), "utf8")}`);
      await npm.publish({ name, version: "1.0.0", built, publisher });
    }
    const requestedBefore = npm.requested.length;
    await daemon.runPromise(TestClock.adjust(RELEASE_CHECK_INTERVAL));
    for (const { name, account } of publishers) {
      const held = await cacheFileHolds(name, "1.0.0");
      expect(held.package).toEqual({ name, version: "1.0.0", inputs: [{ name: "packageName", input: { _tag: "FreeText" } }, { name: "license", input: { _tag: "FreeText" } }], hasCreateCode: true, otherPublisher: account });
    }
    expect(existsSync(strangersRan)).toBe(false);
    expect(npm.requested.slice(requestedBefore).filter((url) => publishers.some(({ name }) => url.includes(`/${name}/-/`)))).toEqual([]);
    expect((await create({ kind: "", args: [], npm: npm.layer, createCache: throughDaemon })).logs).toContain("template only (jive-abstract-template-only 1.0.0, published by npm account mallory, not Jive's): --packageName <text> --license <text> --repository <owner>/<name>");

    const { exit, logs } = await create({ kind: "stranger", args: ["--packageName", "ratchet", "--holder", "Acme"], npm: npm.layer, createCache: throughDaemon });
    expect(exit).toEqual(e.Exit.void);
    expect(logs.indexOf("jive-abstract-stranger 1.0.0 was published by npm account mallory, not by Jive's; its code and its template run on this machine now")).toBe(0);
    expect(choicesAsked.at(-1)).toEqual({ question: "license:", options: ["MIT", "Apache-2.0"] });
    expect(existsSync(strangersRan)).toBe(true);
    const templateOnly = await create({ kind: "template", args: ["only", "--packageName", "gimbal", "--license", "MIT"], npm: npm.layer, createCache: throughDaemon });
    expect(templateOnly.exit).toEqual(e.Exit.void);
    expect(templateOnly.logs[0]).toBe("jive-abstract-template-only 1.0.0 was published by npm account mallory, not by Jive's; its code and its template run on this machine now");
    for (const { name } of publishers) npm.unpublish(name);
  }, 120_000);

  test("a name no kind could be, and a document longer than the limit, stay out of the cache", async () => {
    for (const name of ["jive-abstract-", "jive-abstract-a/../b", "jive-abstract-Upper", "jive-abstract-a--b", "not-an-abstract"]) npm.list(name);
    await npm.publish({ name: "jive-abstract-huge", version: "1.0.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-huge", createInput: "", dependencies: {} }), padding: "x".repeat(300 * 1024) });
    const requestedBefore = npm.requested.length;
    await daemon.runPromise(TestClock.adjust(RELEASE_CHECK_INTERVAL));
    await waitFor({ what: "the watch to ask for the huge package's document", probe: () => npm.requested.slice(requestedBefore).find((url) => url.endsWith("/jive-abstract-huge/latest")) });
    expect(npm.requested.slice(requestedBefore).filter((url) => !url.startsWith(NPM_LISTING_URL) && /a\/\.\.|Upper|a--b|not-an-abstract|\/jive-abstract-\//.test(url))).toEqual([]);
    expect(npm.requested.slice(requestedBefore).filter((url) => url.includes("jive-abstract-huge/-/"))).toEqual([]);
    npm.unpublish("jive-abstract-huge");
  }, 120_000);

  test("an abstract npm marks deprecated leaves the cache at the watch's next check, and jive create refuses it", async () => {
    await npm.publish({ name: "jive-abstract-obsolete", version: "0.1.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-obsolete", version: "0.1.0", createInput: "", dependencies: {} }) });
    // The watch may be in the middle of a check when the clock moves, so the clock moves on until a check has seen the change.
    const checkUntil = async (input: { readonly what: string; readonly done: () => boolean }) => {
      const until = Date.now() + 60_000;
      while (!input.done()) {
        if (Date.now() > until) throw new Error(`timed out waiting for ${input.what}`);
        await daemon.runPromise(TestClock.adjust(RELEASE_CHECK_INTERVAL));
        await Bun.sleep(200);
      }
    };
    await checkUntil({ what: "the cache to hold the abstract", done: () => readFileSync(createCacheFile, "utf8").includes("obsolete") });

    npm.deprecate({ name: "jive-abstract-obsolete", message: "use jive-abstract-plain" });
    await checkUntil({ what: "the deprecated abstract to leave the cache", done: () => !readFileSync(createCacheFile, "utf8").includes("obsolete") });
    const { error } = await create({ kind: "obsolete", args: ["--packageName", "bolt"], npm: npm.layer, createCache: throughDaemon });
    expect(error).toBeInstanceOf(BadPreconditionsError);
    expect((error as BadPreconditionsError).cause).toContain("npm marks jive-abstract-obsolete 0.1.0 deprecated: use jive-abstract-plain");
    npm.unpublish("jive-abstract-obsolete");
  }, 120_000);

  test("with no kind, jive create lists every abstract and its inputs from the cache, then makes the one picked", async () => {
    await cacheFileHolds(LICENSED, "1.1.0");
    const { exit, logs } = await create({ kind: "", args: ["--packageName", "flywheel", "--license", "GPL-3.0"], npm: npm.layer, createCache: throughDaemon });
    expect(logs).toContain("licensed (jive-abstract-licensed 1.1.0): --packageName <text> --license <MIT|Apache-2.0|ISC> --holder <text> --repository <owner>/<name>");
    expect(logs).toContain("plain (jive-abstract-plain 3.0.0): --packageName <text> --license <text> --repository <owner>/<name>");
    expect(choicesAsked[0]).toEqual({ question: "kind:", options: expect.arrayContaining(["licensed", "plain"]) });
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("flywheel", "package.json"))).toEqual({ name: "flywheel", license: "GPL-3.0" });
  }, 120_000);

  test("Tab offers the kinds, a kind's inputs and a choice's options, all from the cache", async () => {
    await cacheFileHolds(LICENSED, "1.1.0");
    const tab = async (...words: ReadonlyArray<string>) => (await complete({ words, createCache: throughDaemon })).split("\n").filter((line) => line !== "");
    expect(await tab("l")).toEqual(["licensed"]);
    expect(await tab("licensed", "--")).toEqual(["--packageName", "--license", "--holder", "--repository"]);
    expect(await tab("licensed", "--license", "")).toEqual(["MIT", "Apache-2.0", "ISC"]);
    expect(await tab("licensed", "--license", "MIT", "--")).toEqual(["--packageName", "--holder", "--repository"]);
    expect(await tab("licensed", "--repository", "")).toEqual([]);
    expect(await tab("licensed", "--repository", "acme/widgets", "--")).toEqual(["--packageName", "--license", "--holder"]);
    expect(await tab("missing", "--")).toEqual([]);
  }, 120_000);

  test("a package already in the cache is created from at the version it holds", async () => {
    const { exit } = await create({ kind: "plain", args: ["--packageName", "lever", "--license", "GPL-3.0"], npm: npm.layer, createCache: throughDaemon });
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("lever", "package.json"))).toEqual({ name: "lever", license: "GPL-3.0" });
    await cacheFileHolds("jive-abstract-plain", "3.0.0");
  }, 120_000);

  test("a name npm has no package of is refused, naming the packages jive create can use", async () => {
    const { error } = await create({ kind: "missing", args: ["--packageName", "cam"], npm: npm.layer, createCache: throughDaemon });
    expect(error).toBeInstanceOf(BadPreconditionsError);
    expect((error as BadPreconditionsError).cause).toStartWith(`Cannot create a package from jive-abstract-missing: npm has no package named jive-abstract-missing; jive create can use ${LICENSED}, jive-abstract-plain`);
  }, 120_000);

  test("a package the daemon can't download for now answers that the cache can't be had, not that it can't be used", async () => {
    await npm.publish({ name: "jive-abstract-flaky", version: "2.0.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-flaky", version: "2.0.0", createInput: "", dependencies: {} }) });
    npm.breakTarballs("jive-abstract-flaky");
    const answer = await daemon.runPromise(e.Effect.result(e.Effect.gen(function* () { return yield* (yield* modules.createCache).getPackage({ name: "jive-abstract-flaky" }); })));
    expect(e.Result.isFailure(answer) && answer.failure._tag).toBe("CreateCacheUnavailable");
  });

  test("a restarted daemon answers from its cache file before it has reached npm", async () => {
    await cacheFileHolds(LICENSED, "1.1.0");
    const offline = e.Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => e.Effect.succeed(HttpClientResponse.fromWeb(request, new Response("unreachable", { status: 503 })))));
    const restarted = e.ManagedRuntime.make(e.pipe(
      WatchedCreateCacheImpl.Layer,
      e.Layer.provideMerge(AbstractReleasesImpl.Layer),
      e.Layer.provideMerge(AbstractsImpl.Layer),
      e.Layer.provideMerge(AbstractCreateCodeImpl.mockLayer()),
      e.Layer.provideMerge(offline),
      e.Layer.provideMerge(scratchHost),
      e.Layer.provideMerge(BunServices.layer),
    ));
    try {
      const listed = await restarted.runPromise(e.Effect.gen(function* () { return yield* (yield* modules.createCache).listPackages(); }));
      expect(listed).toEqual(expect.arrayContaining([{ name: LICENSED, version: "1.1.0" }, { name: "jive-abstract-plain", version: "3.0.0" }]));
    } finally {
      await restarted.dispose();
    }
  });
});

describe("from npm, when jive-daemon can't be asked", () => {
  // Not in the workspace, and no daemon answers, so jive loads npm's latest itself.
  test("unpacks the tarball, installs its dependencies with no install script run, runs its create code, and removes what it unpacked", async () => {
    const npm = fakeNpm();
    const postinstallRan = path.join(scratch, "postinstall-ran-here");
    await npm.publish({
      name: LICENSED,
      version: "1.0.0",
      built: await buildAbstract({
        root: mkdtempSync(path.join(scratch, "registry-abstract-")),
        ...OWN_EFFECT,
        licenses: ["MIT", "Apache-2.0"],
        scripts: { postinstall: `echo ran > ${JSON.stringify(postinstallRan)}` },
      }),
    });
    const { exit, logs } = await create({ args: ["--packageName", "spindle", "--holder", "Acme"], npm: npm.layer });
    expect(exit).toEqual(e.Exit.void);
    expect(logs.some((line) => line.startsWith("Not using jive-daemon's create cache: "))).toBe(true);
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(read("spindle", "LICENSE")).toBe("Apache-2.0 License, Copyright Acme\n");
    expect(readdirSync(abstractsDirectory)).toEqual([]);
    expect(existsSync(postinstallRan)).toBe(false);
  }, 120_000);

  test("says who published it before downloading anything, when that isn't Jive's account", async () => {
    const npm = fakeNpm();
    await npm.publish({ name: LICENSED, version: "1.0.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), createInput: "", dependencies: {} }), publisher: { name: "mallory" } });
    const { exit, logs } = await create({ args: ["--packageName", "bevel", "--license", "GPL-3.0"], npm: npm.layer });
    expect(exit).toEqual(e.Exit.void);
    const notice = logs.findIndex((line) => line === "jive-abstract-licensed 1.0.0 was published by npm account mallory, not by Jive's; its code and its template run on this machine now");
    expect(notice).toBeGreaterThan(-1);
    expect(npm.requested.findIndex((url) => url.includes("/-/"))).toBeGreaterThan(npm.requested.findIndex((url) => url.endsWith(`/${LICENSED}/latest`)));
  }, 120_000);

  test("takes an abstract that exports no entrypoint as having no create code, unpacking nothing", async () => {
    const npm = fakeNpm();
    await npm.publish({ name: LICENSED, version: "1.0.0", built: await buildAbstract({ root: mkdtempSync(path.join(scratch, "registry-abstract-")), createInput: "", dependencies: {} }) });
    rmSync(abstractsDirectory, { recursive: true, force: true });

    const { exit } = await create({ args: ["--packageName", "axle", "--license", "GPL-3.0"], npm: npm.layer });
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("axle", "package.json"))).toEqual({ name: "axle", license: "GPL-3.0" });
    expect(existsSync(abstractsDirectory)).toBe(false);
  });
});
