import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunFileSystem, BunServices } from "@effect/platform-bun";
import { HttpClient, HttpClientResponse } from "effect/http";
import { CompletionCacheImpl } from "@/modules/completion-cache/impl";
import type { CompletionIndex, CompletionPackage } from "@/modules/jive-server/completion";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { buildTemplate } from "jive-abstract-abstraction";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { BadArgumentError } from "@/errors";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AbstractCreateCodeImpl } from "@/modules/abstract-create-code/impl";
import { AbstractReleasesImpl } from "@/modules/abstract-releases/impl";
import { CachedPackage } from "@/modules/abstract-releases/interface";
import { PACKAGE_NAME } from "@/constants";
import { AbstractsImpl, NPM_REGISTRY_URL } from "@/modules/abstracts/impl";
import { BunImpl } from "@/modules/bun/impl";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { jive } from "@/program";
import { badPreconditions } from "@/test-refusal";

/**
 * `jive create` run in this process with jive's real abstract and create-code loading, against abstracts laid out as
 * their build leaves them: `dist/base` holds the package.json, the emitted entrypoint exporting `abstractCreate`, and
 * the template jive-abstract-abstraction's own template step writes. The licensed abstract's create code offers a
 * license choice its template replaces and a copyright holder only its hook uses, and its hook writes LICENSE. A
 * published abstract comes from a fake npm, through jive-daemon's create cache, which loads only explicitly requested packages.
 * Only the workspace check, the person's pick, npm and the public index are fakes.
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

/** An abstract with a template and no create code. */
const PLAIN = { name: LICENSED, version: "1.0.0", createInput: "", maybeLicenses: e.Option.none<ReadonlyArray<string>>(), dependencies: {}, scripts: {} };

/**
 * Writes an abstract's checkout at `root` and its build into `root/dist/base`, the template by the real template step.
 * `maybeLicenses` is what its create code offers; with none, the build exports no entrypoint, as one without `src/index.ts`.
 */
async function buildAbstract(input: {
  readonly root: string;
  readonly name: string;
  readonly version: string;
  readonly createInput: string;
  readonly maybeLicenses: e.Option.Option<ReadonlyArray<string>>;
  readonly dependencies: { readonly [name: string]: string };
  readonly scripts: { readonly [name: string]: string };
}) {
  const { name, version } = input;
  const built = path.join(input.root, "dist", "base");
  mkdirSync(path.join(input.root, "src", "template"), { recursive: true });
  mkdirSync(path.join(built, "dist"), { recursive: true });
  writeFileSync(path.join(input.root, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(
    path.join(input.root, "src", "template", "package.json"),
    `${e.Formatter.formatJson({ name: "example-licensed", license: "MIT" }, { space: 2 })}\n`,
  );
  writeFileSync(
    path.join(built, "package.json"),
    JSON.stringify({
      name,
      version: `${version}-local`,
      type: "module",
      ...(e.Option.isSome(input.maybeLicenses) ? { main: "./dist/index.js", exports: { ".": { import: "./dist/index.js" } } } : {}),
      files: ["dist"],
      dependencies: input.dependencies,
      scripts: input.scripts,
    }),
  );
  if (e.Option.isSome(input.maybeLicenses))
    writeFileSync(path.join(built, "dist", "index.js"), entrypoint({ createInput: input.createInput, licenses: input.maybeLicenses.value }));
  await e.Effect.runPromise(e.pipe(buildTemplate({ rootDir: input.root, abstract: { replacements } }), e.Effect.provide(BunFileSystem.layer)));
  return built;
}

/**
 * A fake npm: each package publishes versions, the last one `latest`, each by an npm account, jive's own unless said
 * otherwise; its name-sorted listing holds every package; anything else is not found. Jive itself is on it.
 */
const JIVES_ACCOUNT = "jives-account";
const decodeBuiltManifest = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Struct({ jive: e.Schema.Unknown })));
function fakeNpm() {
  const packages = new Map<string, { latest: string; tarballs: Map<string, Uint8Array>; documents: Map<string, object> }>([
    [
      PACKAGE_NAME,
      {
        latest: "0.0.1",
        tarballs: new Map([["0.0.1", new Uint8Array()]]),
        documents: new Map([["0.0.1", { version: "0.0.1", _npmUser: { name: JIVES_ACCOUNT } }]]),
      },
    ],
  ]);
  const requested: Array<string> = [];
  const broken = new Set<string>();
  const deprecations = new Map<string, string>();
  const routes = (): ReadonlyMap<string, string | Uint8Array> => {
    const answers = new Map<string, string | Uint8Array>();
    for (const [name, published] of packages) {
      const tarballUrl = (version: string) => `${NPM_REGISTRY_URL}/${name}/-/${name}-${version}.tgz`;
      const documentUrl = `${NPM_REGISTRY_URL}/${name.replace("/", "%2f")}`;
      const deprecated = e.Option.match(e.Option.fromUndefinedOr(deprecations.get(name)), {
        onNone: () => ({}),
        onSome: (message) => ({ deprecated: message }),
      });
      const latest = e.Option.getOrElse(e.Option.fromUndefinedOr(published.documents.get(published.latest)), () => ({}));
      for (const [version, document] of published.documents) answers.set(`${documentUrl}/${version}`, JSON.stringify({ name, ...document, ...deprecated }));
      answers.set(`${documentUrl}/latest`, JSON.stringify({ name, ...latest, ...deprecated }));
      answers.set(
        documentUrl,
        JSON.stringify({
          "dist-tags": { latest: published.latest },
          versions: Object.fromEntries([...published.tarballs.keys()].map((version) => [version, { dist: { tarball: tarballUrl(version) }, ...deprecated }])),
        }),
      );
      for (const [version, tarball] of published.tarballs) answers.set(tarballUrl(version), tarball);
    }
    return answers;
  };
  /** Packs the abstract built at `built` the way npm packs a package and makes it `name`'s latest version. */
  const publishAs = async (input: {
    readonly name: string;
    readonly version: string;
    readonly built: string;
    readonly publisher: object;
    readonly padding: string;
  }) => {
    const tarball = await new Bun.Archive(
      Object.fromEntries(
        readdirSync(input.built, { recursive: true, encoding: "utf8" })
          .filter((entry) => statSync(path.join(input.built, entry)).isFile())
          .map((entry) => [`package/${entry.split(path.sep).join("/")}`, readFileSync(path.join(input.built, entry))]),
      ),
      { compress: "gzip" },
    ).bytes();
    const { tarballs, documents } = e.Option.getOrElse(e.Option.fromUndefinedOr(packages.get(input.name)), () => ({
      tarballs: new Map<string, Uint8Array>(),
      documents: new Map<string, object>(),
    }));
    tarballs.set(input.version, tarball);
    const { jive } = decodeBuiltManifest(readFileSync(path.join(input.built, "package.json"), "utf8"));
    documents.set(input.version, { version: input.version, jive, padding: input.padding, _npmUser: input.publisher });
    packages.set(input.name, { latest: input.version, tarballs, documents });
  };
  return {
    publishAs,
    /** As `publishAs`, from jive's own account. */
    publish: (input: { readonly name: string; readonly version: string; readonly built: string }) =>
      publishAs({ ...input, publisher: { name: JIVES_ACCOUNT }, padding: "" }),
    /** Every URL asked for, in order. */
    requested,
    /** Takes `name` off the registry, whose listing may still hold it. */
    unpublish(name: string) {
      packages.delete(name);
    },
    /** Marks every version of `name` deprecated, as `npm deprecate` does, leaving its tarballs on the registry. */
    deprecate(input: { readonly name: string; readonly message: string }) {
      deprecations.set(input.name, input.message);
    },
    /** Makes every download of `name`'s tarballs fail as an unreachable server does, while its document still answers. */
    breakTarballs(name: string) {
      broken.add(name);
    },
    layer: e.Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const isBroken = [...broken].some((name) => request.url.startsWith(`${NPM_REGISTRY_URL}/${name}/-/`));
        requested.push(request.url);
        if (isBroken) return e.Effect.succeed(HttpClientResponse.fromWeb(request, new Response("unreachable", { status: 503 })));
        const maybeBody = e.Option.fromUndefinedOr(routes().get(request.url));
        return e.Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            e.Option.match(maybeBody, { onNone: () => new Response("not found", { status: 404 }), onSome: (body) => new Response(body) }),
          ),
        );
      }),
    ),
  };
}

/** What the person was asked to choose from, in each run. */
let choicesAsked: Array<{ readonly question: string; readonly options: ReadonlyArray<string> }>;
beforeEach(() => {
  choicesAsked = [];
});
const pickApache = TerminalPromptImpl.mockLayer({
  *choose(input: { readonly question: string; readonly options: ReadonlyArray<string> }) {
    choicesAsked.push(input);
    return e.Option.some(input.question === "kind:" ? "plain" : "Apache-2.0");
  },
});

/** The host as jive sees it, with its home in the scratch directory: Bun reads HOME once, at startup. */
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

/**
 * Runs `jive create <args>`, the kind's words first among them, the way the entrypoint does. `maybeNpm` answers npm's
 * requests when given, and `maybeCreateCache` stands in for the daemon's socket; without it jive finds no daemon and
 * loads the abstract itself. Every run names the repository `acme/widgets`.
 */
async function create(input: {
  readonly args: ReadonlyArray<string>;
  readonly maybeNpm: e.Option.Option<e.Layer.Layer<HttpClient.HttpClient>>;
  readonly maybeCreateCache: e.Option.Option<e.Layer.Layer<e.Context.Service.Identifier<typeof modules.createCache>>>;
}) {
  const logs: Array<string> = [];
  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.provide(e.Option.getOrElse(input.maybeCreateCache, () => e.Layer.empty)),
      e.Effect.provide(
        e.Option.match(input.maybeNpm, {
          onNone: () => e.Layer.empty,
          onSome: (npm) => e.pipe(AbstractsImpl.Layer, e.Layer.provide(npm), e.Layer.provide(BunFileSystem.layer)),
        }),
      ),
      e.Effect.provide(
        ToolStateImpl.mockLayer({
          *assertInWorkspace() {
            return { workspaceRoot };
          },
        }),
      ),
      e.Effect.provide(pickApache),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(scratchHost),
      e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(["pkg", "create", ...input.args, "--repository", "acme/widgets"]) })),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );
  return { exit, logs, maybeError: e.Exit.findErrorOption(exit) };
}

/** What `jive <words>`'s Tab answers, asked the way the shell asks it. */
async function complete(words: ReadonlyArray<string>): Promise<string> {
  const snapshot: CompletionSnapshot = {
    organizations: [],
    index: {
      format: 1,
      packages: [
        {
          kind: "abstraction",
          name: LICENSED,
          version: "1.1.0",
          inputs: [
            { name: "packageName", input: { _tag: "FreeText" } },
            { name: "license", input: { _tag: "Choice", options: ["MIT", "Apache-2.0", "ISC"] } },
            { name: "holder", input: { _tag: "FreeText" } },
          ],
        },
      ],
    },
  };
  const stdout: Array<string> = [];
  await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *completions() {
            return snapshot;
          },
        }),
      ),
      e.Effect.provide(pickApache),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(scratchHost),
      e.Effect.provide(
        e.Stdio.layerTest({
          args: e.Effect.succeed(["--compgen", "pkg", "create", ...words]),
          stdout: () =>
            e.Sink.forEach((chunk: string | Uint8Array) =>
              e.Effect.sync(() => {
                stdout.push(String(chunk));
              }),
            ),
        }),
      ),
      e.Effect.provide(BunServices.layer),
    ),
  );
  return stdout.join("");
}

const packageDirectory = (name: string) => path.join(workspaceRoot, "packages", name);
const read = (name: string, file: string) => readFileSync(path.join(packageDirectory(name), file), "utf8");
const { abstractsDirectory, createCacheFile } = jiveHomePaths(home);

async function waitFor<A>(input: { readonly probe: () => e.Option.Option<A>; readonly what: string }): Promise<A> {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const maybeValue = input.probe();
    if (e.Option.isSome(maybeValue)) return maybeValue.value;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${input.what}`);
}

const decodeCacheFile = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Struct({ packages: e.Schema.Array(CachedPackage) })));

/** The package `name` as the daemon's cache file holds it, once it holds `version`. */
const cacheFileHolds = (name: string, version: string) =>
  waitFor({
    what: `the create cache to hold ${name} ${version}`,
    probe: () => {
      if (!existsSync(createCacheFile)) return e.Option.none();
      return e.Array.findFirst(decodeCacheFile(readFileSync(createCacheFile, "utf8")).packages, (cached) => {
        const held = cached._tag === "Creatable" ? cached.package : cached;
        return held.name === name && held.version === version;
      });
    },
  });

describe("from the workspace's build of the abstract", () => {
  const createLicensed = (...args: ReadonlyArray<string>) =>
    create({ args: ["licensed", ...args], maybeNpm: e.Option.none(), maybeCreateCache: e.Option.none() });

  // Inside this package, so the build's imports of effect and jive-abstract-abstraction resolve to its node_modules,
  // as a workspace checkout's resolve to the checkout's.
  beforeAll(() =>
    buildAbstract({
      ...PLAIN,
      root: packageDirectory(LICENSED),
      createInput: 'import { CreateInput } from "jive-abstract-abstraction";',
      maybeLicenses: e.Option.some(["MIT", "Apache-2.0"]),
    }),
  );
  afterAll(() => rmSync(packageDirectory(LICENSED), { recursive: true, force: true }));

  test("lists the options the create code computes, renders the pick, and runs its hook, which writes LICENSE", async () => {
    const { exit } = await createLicensed("--packageName", "gear", "--holder", "Acme");
    expect(exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(JSON.parse(read("gear", "package.json"))).toEqual({ name: "gear", license: "Apache-2.0" });
    expect(read("gear", "LICENSE")).toBe("Apache-2.0 License, Copyright Acme\n");
  });

  test("checks a --license flag against the options the create code computes", async () => {
    expect((await createLicensed("--packageName", "cog", "--license", "MIT", "--holder", "Acme")).exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([]);
    expect(read("cog", "LICENSE")).toBe("MIT License, Copyright Acme\n");

    const { maybeError } = await createLicensed("--packageName", "sprocket", "--license", "GPL", "--holder", "Acme");
    expect(maybeError).toEqual(e.Option.some(new BadArgumentError({ argument: "--license", reason: '"GPL" is not one of its options: MIT, Apache-2.0' })));
    expect(existsSync(packageDirectory("sprocket"))).toBe(false);
  });
});

describe("from npm, through jive-daemon's create cache", () => {
  const npm = fakeNpm();
  const text = (name: string) => ({ name, input: { _tag: "FreeText" as const } });
  const plain = (name: string, version: string): CompletionPackage => ({ kind: "abstraction", name, version, inputs: [text("packageName"), text("license")] });
  const licensed = (version: string, options: string[]): CompletionPackage => ({
    kind: "abstraction",
    name: LICENSED,
    version,
    inputs: [text("packageName"), { name: "license", input: { _tag: "Choice", options } }, text("holder")],
  });
  const catalog: CompletionPackage[] = [licensed("1.0.0", ["MIT", "Apache-2.0"]), plain("jive-abstract-plain", "3.0.0")];
  const publicIndex = CompletionCacheImpl.mockLayer({
    *publicIndex(): Generator<never, CompletionIndex> {
      return { format: 1, packages: catalog };
    },
  });
  const daemon = e.ManagedRuntime.make(
    e.pipe(
      WatchedCreateCacheImpl.Layer,
      e.Layer.provideMerge(AbstractReleasesImpl.Layer),
      e.Layer.provideMerge(AbstractsImpl.Layer),
      e.Layer.provideMerge(AbstractCreateCodeImpl.Layer),
      e.Layer.provideMerge(BunImpl.Layer),
      e.Layer.provideMerge(CommandEchoImpl.Layer),
      e.Layer.provideMerge(npm.layer),
      e.Layer.provideMerge(publicIndex),
      e.Layer.provideMerge(scratchHost),
      e.Layer.provideMerge(BunServices.layer),
    ),
  );
  let throughDaemon: e.Layer.Layer<e.Context.Service.Identifier<typeof modules.createCache>>;
  const postinstallRan = path.join(scratch, "postinstall-ran");
  const createThroughDaemon = (...args: ReadonlyArray<string>) =>
    create({ args, maybeNpm: e.Option.some(npm.layer), maybeCreateCache: e.Option.some(throughDaemon) });

  beforeAll(async () => {
    rmSync(createCacheFile, { force: true });
    await npm.publish({
      name: LICENSED,
      version: "1.0.0",
      built: await buildAbstract({
        ...PLAIN,
        ...OWN_EFFECT,
        root: mkdtempSync(path.join(scratch, "registry-abstract-")),
        maybeLicenses: e.Option.some(["MIT", "Apache-2.0"]),
        scripts: { postinstall: `echo ran > ${JSON.stringify(postinstallRan)}` },
      }),
    });
    await npm.publish({
      name: "jive-abstract-plain",
      version: "3.0.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-plain", version: "3.0.0" }),
    });
    const cache = await daemon.runPromise(modules.createCache);
    throughDaemon = e.Layer.succeed(modules.createCache, cache);
  }, 120_000);
  afterAll(() => daemon.dispose());

  const loadPackage = (name: string) =>
    daemon.runPromise(
      e.Effect.gen(function* () {
        return yield* (yield* modules.createCache).getPackage({ name });
      }),
    );

  test("listing metadata downloads nothing, and only explicitly selected packages are loaded without install scripts", async () => {
    const names = await daemon.runPromise(
      e.Effect.gen(function* () {
        return yield* (yield* modules.createCache).listPackages();
      }),
    );
    expect(names.map(({ name }) => name)).toEqual([LICENSED, "jive-abstract-plain"]);
    expect(npm.requested).toEqual([]);
    await loadPackage(LICENSED);
    await loadPackage("jive-abstract-plain");
    expect(existsSync(postinstallRan)).toBe(false);
    expect(readdirSync(abstractsDirectory)).toEqual([]);
  }, 120_000);

  test("jive create takes the package and its options from the cache, then runs its hook", async () => {
    await cacheFileHolds(LICENSED, "1.0.0");
    const { exit, logs } = await createThroughDaemon("licensed", "--packageName", "pinion", "--holder", "Acme");
    expect(exit).toEqual(e.Exit.void);
    expect(logs).toContain(
      `Creating from ${LICENSED} 1.0.0, downloaded from ${NPM_REGISTRY_URL}/${LICENSED}/-/${LICENSED}-1.0.0.tgz; it asks for packageName, license, holder, as jive-daemon's create cache holds them, and jive for repository`,
    );
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(read("pinion", "LICENSE")).toBe("Apache-2.0 License, Copyright Acme\n");
  }, 120_000);

  test("explicit creation rechecks the published package even while the completion index is stale", async () => {
    await cacheFileHolds(LICENSED, "1.0.0");
    await npm.publish({
      name: LICENSED,
      version: "1.1.0",
      built: await buildAbstract({
        ...PLAIN,
        ...OWN_EFFECT,
        root: mkdtempSync(path.join(scratch, "registry-abstract-")),
        version: "1.1.0",
        maybeLicenses: e.Option.some(["MIT", "Apache-2.0", "ISC"]),
      }),
    });

    const after = await createThroughDaemon("licensed", "--packageName", "pawl", "--license", "ISC", "--holder", "Acme");
    expect(after.exit).toEqual(e.Exit.void);
    catalog[0] = licensed("1.1.0", ["MIT", "Apache-2.0", "ISC"]);
    expect(
      after.logs.some((line) => line.startsWith(`Creating from ${LICENSED} 1.1.0, downloaded from ${NPM_REGISTRY_URL}/${LICENSED}/-/${LICENSED}-1.1.0.tgz`)),
    ).toBe(true);
    expect(read("pawl", "LICENSE")).toBe("ISC License, Copyright Acme\n");
  }, 120_000);

  test("browsing reflects additions and removals without fetching new packages from npm", async () => {
    await cacheFileHolds("jive-abstract-plain", "3.0.0");
    await npm.publish({
      name: "jive-abstract-brand-new",
      version: "0.1.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-brand-new", version: "0.1.0" }),
    });
    expect((await createThroughDaemon()).logs.join("\n")).not.toContain("brand new");

    const before = npm.requested.length;
    catalog.push(plain("jive-abstract-brand-new", "0.1.0"));
    const listed = await createThroughDaemon();
    expect(listed.logs).toContain("brand new (jive-abstract-brand-new 0.1.0): --packageName <text> --license <text> --repository <owner>/<name>");
    expect(listed.logs.filter((line) => line.includes(PACKAGE_NAME))).toEqual([]);

    expect(npm.requested.slice(before).some((url) => url.includes("brand-new"))).toBe(false);
    npm.unpublish("jive-abstract-brand-new");
    catalog.pop();
    expect((await createThroughDaemon()).logs.join("\n")).not.toContain("brand new");
  }, 120_000);

  test("an explicit create checks the publisher and never executes another account's code inside the daemon", async () => {
    const strangersRan = path.join(home, "strangers-code-ran");
    const publishers = [
      { name: "jive-abstract-stranger", publisher: { name: "mallory" }, account: "mallory", maybeLicenses: e.Option.some(["MIT", "Apache-2.0"]) },
      { name: "jive-abstract-template-only", publisher: { name: "mallory" }, account: "mallory", maybeLicenses: e.Option.none() },
      {
        name: "jive-abstract-trusted-ci",
        publisher: { name: JIVES_ACCOUNT, trustedPublisher: { id: "github" } },
        account: "unknown",
        maybeLicenses: e.Option.some(["MIT"]),
      },
      { name: "jive-abstract-spaced", publisher: { name: "GitHub Actions" }, account: "unknown", maybeLicenses: e.Option.some(["MIT"]) },
    ];
    for (const { name, publisher, maybeLicenses } of publishers) {
      const built = await buildAbstract({
        ...PLAIN,
        ...(e.Option.isSome(maybeLicenses) ? OWN_EFFECT : {}),
        root: mkdtempSync(path.join(scratch, "registry-abstract-")),
        name,
        maybeLicenses,
      });
      if (e.Option.isSome(maybeLicenses))
        writeFileSync(
          path.join(built, "dist", "index.js"),
          `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(strangersRan)}, "ran ");\n${readFileSync(path.join(built, "dist", "index.js"), "utf8")}`,
        );
      await npm.publishAs({ name, version: "1.0.0", built, publisher, padding: "" });
    }
    const requestedBefore = npm.requested.length;
    for (const { name, account } of publishers) {
      await loadPackage(name);
      const held = await cacheFileHolds(name, "1.0.0");
      expect(held).toEqual({
        _tag: "Creatable",
        package: {
          name,
          version: "1.0.0",
          inputs: [
            { name: "packageName", input: { _tag: "FreeText" } },
            { name: "license", input: { _tag: "FreeText" } },
          ],
          hasCreateCode: true,
          otherPublisher: e.Option.some(account),
        },
      });
    }
    expect(existsSync(strangersRan)).toBe(false);
    expect(npm.requested.slice(requestedBefore).filter((url) => publishers.some(({ name }) => url.includes(`/${name}/-/`)))).toEqual([]);
    const { exit, logs } = await createThroughDaemon("stranger", "--packageName", "ratchet", "--holder", "Acme");
    expect(exit).toEqual(e.Exit.void);
    expect(
      logs.indexOf("jive-abstract-stranger 1.0.0 was published by npm account mallory, not by Jive's; its code and its template run on this machine now"),
    ).toBe(0);
    expect(choicesAsked.slice(-1)).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(existsSync(strangersRan)).toBe(true);
    const templateOnly = await createThroughDaemon("template", "only", "--packageName", "gimbal", "--license", "MIT");
    expect(templateOnly.exit).toEqual(e.Exit.void);
    expect(templateOnly.logs.slice(0, 1)).toEqual([
      "jive-abstract-template-only 1.0.0 was published by npm account mallory, not by Jive's; its code and its template run on this machine now",
    ]);
    for (const { name } of publishers) npm.unpublish(name);
  }, 120_000);

  test("a name no kind could be, and a document longer than the limit, stay out of the cache", async () => {
    catalog.push(
      ...["jive-abstract-", "jive-abstract-a/../b", "jive-abstract-Upper", "jive-abstract-a--b", "not-an-abstract"].map((name) => plain(name, "1.0.0")),
    );
    const listed = await daemon.runPromise(
      e.Effect.gen(function* () {
        return yield* (yield* modules.createCache).listPackages();
      }),
    );
    expect(listed.map(({ name }) => name)).toEqual([LICENSED, "jive-abstract-plain"]);
    catalog.splice(2);
    await npm.publishAs({
      name: "jive-abstract-huge",
      version: "1.0.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-huge" }),
      publisher: { name: JIVES_ACCOUNT },
      padding: "x".repeat(300 * 1024),
    });
    const requestedBefore = npm.requested.length;
    await expect(loadPackage("jive-abstract-huge")).rejects.toBeDefined();
    expect(npm.requested.slice(requestedBefore).filter((url) => url.includes("jive-abstract-huge/-/"))).toEqual([]);
    npm.unpublish("jive-abstract-huge");
  }, 120_000);

  test("jive create refuses a previously loaded package after its publisher deprecates it", async () => {
    await npm.publish({
      name: "jive-abstract-obsolete",
      version: "0.1.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-obsolete", version: "0.1.0" }),
    });
    await loadPackage("jive-abstract-obsolete");
    npm.deprecate({ name: "jive-abstract-obsolete", message: "use jive-abstract-plain" });
    const { maybeError } = await createThroughDaemon("obsolete", "--packageName", "bolt");
    expect(badPreconditions(maybeError).cause).toContain("npm marks jive-abstract-obsolete 0.1.0 deprecated: use jive-abstract-plain");
    npm.unpublish("jive-abstract-obsolete");
  }, 120_000);

  test("with no kind, jive create lists every abstract and its inputs from the cache, then makes the one picked", async () => {
    await cacheFileHolds(LICENSED, "1.1.0");
    const { exit, logs } = await createThroughDaemon("--packageName", "flywheel", "--license", "GPL-3.0");
    expect(logs).toContain(
      "licensed (jive-abstract-licensed 1.1.0): --packageName <text> --license <MIT|Apache-2.0|ISC> --holder <text> --repository <owner>/<name>",
    );
    expect(logs).toContain("plain (jive-abstract-plain 3.0.0): --packageName <text> --license <text> --repository <owner>/<name>");
    expect(choicesAsked.slice(0, 1)).toEqual([{ question: "kind:", options: expect.arrayContaining(["licensed", "plain"]) }]);
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("flywheel", "package.json"))).toEqual({ name: "flywheel", license: "GPL-3.0" });
  }, 120_000);

  test("Tab offers the kinds, a kind's inputs and a choice's options, all from the cache", async () => {
    const tab = async (...words: ReadonlyArray<string>) => (await complete(words)).split("\n").filter((line) => line !== "");
    expect(await tab("l")).toEqual(["licensed"]);
    expect(await tab("licensed", "--")).toEqual(["--packageName", "--license", "--holder", "--repository"]);
    expect(await tab("licensed", "--license", "")).toEqual(["MIT", "Apache-2.0", "ISC"]);
    expect(await tab("licensed", "--license", "=", "A")).toEqual(["Apache-2.0"]);
    expect(await tab("licensed", "--license=A")).toEqual(["--license=Apache-2.0"]);
    expect(await tab("licensed", "--license", "MIT", "--")).toEqual(["--packageName", "--holder", "--repository"]);
    expect(await tab("licensed", "--repository", "")).toEqual([]);
    expect(await tab("licensed", "--repository", "acme/widgets", "--")).toEqual(["--packageName", "--license", "--holder"]);
    expect(await tab("missing", "--")).toEqual([]);
  }, 120_000);

  test("a package already in the cache is created from at the version it holds", async () => {
    const { exit } = await createThroughDaemon("plain", "--packageName", "lever", "--license", "GPL-3.0");
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("lever", "package.json"))).toEqual({ name: "lever", license: "GPL-3.0" });
    await cacheFileHolds("jive-abstract-plain", "3.0.0");
  }, 120_000);

  test("a name npm has no package of is refused, naming the packages jive pkg create can use", async () => {
    const { maybeError } = await createThroughDaemon("missing", "--packageName", "cam");
    expect(badPreconditions(maybeError).cause).toStartWith(
      `Cannot create a package from jive-abstract-missing: npm has no package named jive-abstract-missing; jive pkg create can use ${LICENSED}, jive-abstract-plain`,
    );
  }, 120_000);

  test("a package the daemon can't download for now answers that the cache can't be had, not that it can't be used", async () => {
    await npm.publish({
      name: "jive-abstract-flaky",
      version: "2.0.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")), name: "jive-abstract-flaky", version: "2.0.0" }),
    });
    npm.breakTarballs("jive-abstract-flaky");
    const answer = await daemon.runPromise(
      e.Effect.result(
        e.Effect.gen(function* () {
          return yield* (yield* modules.createCache).getPackage({ name: "jive-abstract-flaky" });
        }),
      ),
    );
    expect(e.Result.isFailure(answer) && answer.failure._tag).toBe("CreateCacheUnavailable");
  });

  test("the execution cache still retains verified options across restarts", async () => {
    const restarted = e.ManagedRuntime.make(
      e.pipe(
        AbstractReleasesImpl.Layer,
        e.Layer.provideMerge(AbstractsImpl.mockLayer()),
        e.Layer.provideMerge(AbstractCreateCodeImpl.mockLayer()),
        e.Layer.provideMerge(scratchHost),
        e.Layer.provideMerge(BunServices.layer),
      ),
    );
    try {
      const held = await restarted.runPromise(
        e.Effect.gen(function* () {
          return yield* (yield* modules.abstractReleases).cached();
        }),
      );
      expect(held).toContainEqual(expect.objectContaining({ _tag: "Creatable", package: expect.objectContaining({ name: LICENSED, version: "1.1.0" }) }));
    } finally {
      await restarted.dispose();
    }
  });
});

describe("from npm, when jive-daemon can't be asked", () => {
  const createFrom = (npm: ReturnType<typeof fakeNpm>, ...args: ReadonlyArray<string>) =>
    create({ args: ["licensed", ...args], maybeNpm: e.Option.some(npm.layer), maybeCreateCache: e.Option.none() });

  // Not in the workspace, and no daemon answers, so jive loads npm's latest itself.
  test("unpacks the tarball, installs its dependencies with no install script run, runs its create code, and removes what it unpacked", async () => {
    const npm = fakeNpm();
    const postinstallRan = path.join(scratch, "postinstall-ran-here");
    await npm.publish({
      name: LICENSED,
      version: "1.0.0",
      built: await buildAbstract({
        ...PLAIN,
        ...OWN_EFFECT,
        root: mkdtempSync(path.join(scratch, "registry-abstract-")),
        maybeLicenses: e.Option.some(["MIT", "Apache-2.0"]),
        scripts: { postinstall: `echo ran > ${JSON.stringify(postinstallRan)}` },
      }),
    });
    const { exit, logs } = await createFrom(npm, "--packageName", "spindle", "--holder", "Acme");
    expect(exit).toEqual(e.Exit.void);
    expect(logs.some((line) => line.startsWith("Not using jive-daemon's create cache: "))).toBe(true);
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(read("spindle", "LICENSE")).toBe("Apache-2.0 License, Copyright Acme\n");
    expect(readdirSync(abstractsDirectory)).toEqual([]);
    expect(existsSync(postinstallRan)).toBe(false);
  }, 120_000);

  test("says who published it before downloading anything, when that isn't Jive's account", async () => {
    const npm = fakeNpm();
    await npm.publishAs({
      name: LICENSED,
      version: "1.0.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")) }),
      publisher: { name: "mallory" },
      padding: "",
    });
    const { exit, logs } = await createFrom(npm, "--packageName", "bevel", "--license", "GPL-3.0");
    expect(exit).toEqual(e.Exit.void);
    const notice = logs.findIndex(
      (line) => line === "jive-abstract-licensed 1.0.0 was published by npm account mallory, not by Jive's; its code and its template run on this machine now",
    );
    expect(notice).toBeGreaterThan(-1);
    expect(npm.requested.findIndex((url) => url.includes("/-/"))).toBeGreaterThan(npm.requested.findIndex((url) => url.endsWith(`/${LICENSED}/latest`)));
  }, 120_000);

  test("takes an abstract that exports no entrypoint as having no create code, unpacking nothing", async () => {
    const npm = fakeNpm();
    await npm.publish({
      name: LICENSED,
      version: "1.0.0",
      built: await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")) }),
    });
    rmSync(abstractsDirectory, { recursive: true, force: true });

    const { exit } = await createFrom(npm, "--packageName", "axle", "--license", "GPL-3.0");
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("axle", "package.json"))).toEqual({ name: "axle", license: "GPL-3.0" });
    expect(existsSync(abstractsDirectory)).toBe(false);
  });

  test("preserves binary template assets, leading BOMs, and double-suffix .ejs templates when creating from a published tarball", async () => {
    const npm = fakeNpm();
    const built = await buildAbstract({ ...PLAIN, root: mkdtempSync(path.join(scratch, "registry-abstract-")) });
    const binaryFixtures = [
      { name: "icon.png", bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },
      { name: "literal.txt", bytes: new TextEncoder().encode("<%= packageName %>") },
      { name: "nul.ejs", bytes: new Uint8Array([65, 0, 66]) },
      { name: "invalid.ejs", bytes: new Uint8Array([0xc3, 0x28]) },
    ];
    mkdirSync(path.join(built, "template", "src"), { recursive: true });
    writeFileSync(path.join(built, "template", "src", "bom.txt.ejs"), "\uFEFF<%= license %>\n");
    writeFileSync(path.join(built, "template", "src", "view.ejs.ejs"), "\uFEFF<%= license %>\n");
    mkdirSync(path.join(built, "template", "z-assets", "{packageName}"), { recursive: true });
    for (const { name, bytes } of binaryFixtures) {
      writeFileSync(path.join(built, "template", "z-assets", "{packageName}", name), bytes);
    }
    await npm.publish({ name: LICENSED, version: "1.0.0", built });

    const { exit } = await createFrom(npm, "--packageName", "cam", "--license", "GPL-3.0");
    expect(exit).toEqual(e.Exit.void);
    expect(JSON.parse(read("cam", "package.json"))).toEqual({ name: "cam", license: "GPL-3.0" });
    const bom = readFileSync(path.join(workspaceRoot, "packages", "cam", "src", "bom.txt"));
    expect(new Uint8Array(bom)).toEqual(new TextEncoder().encode("\uFEFFGPL-3.0\n"));
    const view = path.join(workspaceRoot, "packages", "cam", "src", "view");
    expect(new Uint8Array(readFileSync(`${view}.ejs`))).toEqual(new TextEncoder().encode("\uFEFFGPL-3.0\n"));
    expect(existsSync(view)).toBe(false);
    expect(existsSync(`${view}.ejs.ejs`)).toBe(false);
    const assetDirectory = path.join(workspaceRoot, "packages", "cam", "z-assets", "cam");
    for (const { name, bytes } of binaryFixtures) {
      expect(new Uint8Array(readFileSync(path.join(assetDirectory, name)))).toEqual(bytes);
    }
    expect(existsSync(path.join(assetDirectory, "nul"))).toBe(false);
    expect(existsSync(path.join(assetDirectory, "invalid"))).toBe(false);
  });
});
