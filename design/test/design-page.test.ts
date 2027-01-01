import { pathToFileURL } from "node:url";
import { BunServices } from "@effect/platform-bun";
import { test as buntest, expect } from "bun:test";
import { Array as Arrays, Effect, Layer, Option, Path, Record, Result, pipe } from "effect";
import { DesignDataFileLive } from "../src/modules/design-data/impl";
import { DesignDataFile, type DesignData } from "../src/modules/design-data/interface";
import { deriveDesignPage } from "../src/modules/design-page/derive";
import { DesignPageGeneratorLive } from "../src/modules/design-page/impl";
import { DesignPageGenerator } from "../src/modules/design-page/interface";
import { renderDesignPage } from "../src/modules/design-page/render";
import { parseHelp } from "../src/modules/jive-cli/help";
import { JiveCli, type CliCommand, type IJiveCli } from "../src/modules/jive-cli/interface";
import { NpmRegistry, type INpmRegistry } from "../src/modules/npm-registry/interface";
import { cicdCommands } from "../src/modules/package-folders/cicd-commands";
import { FolderContents, PackageFolders, type PackageFolder } from "../src/modules/package-folders/interface";
import { PackageFoldersLive } from "../src/modules/package-folders/impl";

const publishedVersions = {
  "@other/unrelated": "0.0.1",
  "jive-abstract-base": "2.0.0",
  "@acme/server-client": "0.1.0",
  "@acme/building": "1.2.0",
};

const fakeNpmRegistry: INpmRegistry = {
  *latestVersion(packageName) {
    return Record.get<string, string>(publishedVersions, packageName);
  },
};

const cliCommand = (words: ReadonlyArray<string>, maybeDescription: Option.Option<string>, subcommands: ReadonlyArray<CliCommand> = []): CliCommand => ({
  words,
  maybeDescription,
  subcommands,
});

const fakeJiveCli: IJiveCli = {
  *commands() {
    return [
      cliCommand(["make"], Option.some("make a <repo>")),
      cliCommand(["git"], Option.none(), [cliCommand(["git", "setup"], Option.some("set up git"))]),
      cliCommand(["whoami"], Option.some("print the account")),
    ];
  },
};

const layer = pipe(
  DesignPageGeneratorLive,
  Layer.provideMerge(Layer.mergeAll(DesignDataFileLive, PackageFoldersLive, Layer.succeed(NpmRegistry, fakeNpmRegistry), Layer.succeed(JiveCli, fakeJiveCli))),
  Layer.provideMerge(BunServices.layer),
);

function test(name: string, body: () => Effect.fn.Return<void, unknown, DesignPageGenerator | DesignDataFile | PackageFolders | Path.Path>) {
  buntest(name, async () => {
    await Effect.runPromise(Effect.provide(Effect.gen(body), layer));
  });
}

/** Each row as "name | badge | text", the way it reads on the page. */
const rowsOf = (html: string) =>
  [
    ...html.matchAll(
      /<div class="row"><span class="name[^"]*">(.*?)<\/span>(?:<span><span class="b [a-z]+">(.*?)<\/span><\/span>|<span><\/span>)<span[^>]*>(.*?)<\/span><\/div>/g,
    ),
  ].map(([, name = "", badge = "", text = ""]) => `${name} | ${badge} | ${text}`);

function* fixtureInputs() {
  const path = yield* Path.Path;
  const fixture = path.join(import.meta.dir, "fixture");
  return {
    designDataPath: path.join(fixture, "design.json"),
    packagesRoot: path.join(fixture, "packages"),
    repoRoot: fixture,
    jiveCliEntrypoint: "cli.ts",
  };
}

test("derives the tree, statuses and npm versions from the fixture packages", function* () {
  const { html, staleNotes } = yield* (yield* DesignPageGenerator).generate(yield* fixtureInputs());
  expect(rowsOf(html)).toEqual([
    "1. Pick one | open | Context first. <b>a.</b> First &lt;option&gt; (recommended). <b>b.</b> Second option.",
    "@other/unrelated | delete | Unused. Left: npm 0.0.1, folder packages/@other/unrelated.",
    "@acme/ |  | Acme itself",
    "├─ @acme/server | built | Backend.",
    "│  └─ @acme/server-client | 0.1.0 | Its client.",
    "├─ @acme/building | building | Work (1.2.0 on npm). Next: ship it.",
    "└─ @acme/unlisted | built | ",
    "jive-abstract-* |  | ",
    "├─ jive-abstract-base | 2.0.0 | Base.",
    "│  ├─ jive-abstract-proposed | proposed | Planned.",
    "│  └─ jive-abstract-child | built | ",
    "│     └─ jive-abstract-grandchild | built | ",
    "├─ jive-abstract-docs | docs only | ",
    "├─ jive-abstract-empty | empty | ",
    "└─ jive-abstract-stub | stub | ",
    "elsewhere |  | ",
    "└─ @other/consumer | built | ",
    "├─ jive make | stub | make a &lt;repo&gt;",
    "├─ jive git |  | ",
    "│  └─ jive git setup | implemented | set up git",
    "└─ jive whoami | implemented | print the account",
    `<a href="${pathToFileURL((yield* Path.Path).join(import.meta.dir, "fixture", "docs", "cli.md")).href}">docs/cli.md</a> | doc | `,
    "docs/not-yet.md | not written | ",
  ]);
  expect(staleNotes).toEqual([
    "@acme/gone has no package folder: delete its entry or mark it proposed",
    `jive-abstract-docs has a package folder now: delete "proposed" from its entry`,
    "@other/already-gone is gone from npm and packages/: delete its packagesToDelete entry",
    `jiveCli.stubs: "jive gone" is not in the CLI's help: delete it`,
  ]);
});

test("the design page distinguishes organization SSH connections from Git commit signing", function* () {
  const path = yield* Path.Path;
  const data = yield* (yield* DesignDataFile).load(path.join(import.meta.dir, "..", "design.json"));
  const folders = data.packages.filter(({ proposed }) => Option.isNone(proposed)).map(({ name }) => ({ name, path: name, contents: FolderContents.Empty() }));
  const { page } = yield* deriveDesignPage({ data, folders, publishedVersionOf: () => Option.none() });
  const html = renderDesignPage({ ...page, cli: { source: "", commands: [], docs: [] } });
  const rows = rowsOf(html);
  const server = Option.getOrThrow(Arrays.findFirst(rows, (row) => row.includes("@jive-sh/server | ")));
  const cli = Option.getOrThrow(Arrays.findFirst(rows, (row) => row.includes("@jive-sh/jive | ")));

  expect(server).toContain("SSH private key on its own Convex server");
  expect(server).toContain("keys:sshPublicKey");
  expect(server).toContain("keys:signWithSshKey");
  expect(cli).toContain("core.sshCommand runs jive org &lt;org&gt; ssh");
  expect(cli).toContain("jive-ssh-sign (gpg.ssh.program) in -Y sign mode");
  expect(cli).toContain("exactly one -f &lt;org-key&gt;");
  expect(cli).toContain("user.signingKey, ~/.jive/ssh/orgs/&lt;org&gt;.pub");
  expect(cli).toContain("Neither command selects an organization from an environment variable or a machine default");
  expect(html).not.toMatch(/\bjive-ssh\b(?!-sign\b)|\bssh:(?:sign|publicKey)\b/);
  expect(html).not.toMatch(/account\.pub|account['’]s (?:SSH |public )?key|personal (?:account )?SSH key/i);
});

test("rejects design data that names a group that does not exist", function* () {
  const path = yield* Path.Path;
  const designDataFile = yield* DesignDataFile;
  const result = yield* Effect.result(Effect.gen(() => designDataFile.load(path.join(import.meta.dir, "fixture", "design-unknown-group.json"))));
  expect(Result.isFailure(result) && result.failure.reason).toBe(`x names group "missing", which is neither in groups nor groupForOtherPackages`);
});

const oneGroup: DesignData = {
  openDecisions: [],
  packagesToDelete: [],
  groups: [],
  groupForOtherPackages: { label: "other", description: Option.none() },
  packages: [],
  jiveCli: { stubs: [], docs: [] },
};

const first = <A>(items: ReadonlyArray<A>) => Option.getOrThrow(Arrays.head(items));

const derive = (folders: ReadonlyArray<PackageFolder>) => deriveDesignPage({ data: oneGroup, folders, publishedVersionOf: () => Option.none() });

test("uses the server's CI/CD abstract and keeps its generated client under it", function* () {
  const path = yield* Path.Path;
  const folders = yield* (yield* PackageFolders).list(path.join(import.meta.dir, "fixture", "hook-packages"));
  const { page } = yield* derive(folders);
  const rows = page.groups.flatMap((group) => group.rows);
  expect(rows.map((row) => row.name)).toEqual([
    "jive-abstract-abstraction",
    "jive-abstract-backend-convex",
    "jive-abstract-connector",
    "jive-abstract-connector-compute",
    "jive-abstract-library",
  ]);
  const backend = Option.getOrThrow(Arrays.findFirst(rows, (row) => row.name === "jive-abstract-backend-convex"));
  expect(backend.children.map((row) => row.name)).toEqual(["@jive-sh/server"]);
  expect(first(backend.children).children.map((row) => row.name)).toEqual(["@jive-sh/server-client"]);
  const compute = Option.getOrThrow(Arrays.findFirst(rows, (row) => row.name === "jive-abstract-connector-compute"));
  expect(compute.children.map((row) => row.name)).toEqual(["consumer"]);
});

test("the workspace design groups the server under its abstract and the client under the server", function* () {
  const inputs = yield* fixtureInputs();
  const path = yield* Path.Path;
  const designDataPath = path.join(import.meta.dir, "..", "design.json");
  const packagesRoot = path.join(inputs.repoRoot, "hook-packages");
  const { html } = yield* (yield* DesignPageGenerator).generate({ ...inputs, designDataPath, packagesRoot });
  const names = rowsOf(html).map((row) => row.slice(0, row.indexOf(" | ")));
  const backend = names.indexOf("├─ jive-abstract-backend-convex");
  expect(names.slice(backend, backend + 3)).toEqual(["├─ jive-abstract-backend-convex", "│  └─ @jive-sh/server", "│     └─ @jive-sh/server-client"]);
  expect(names.filter((name) => name.includes("@jive-sh/server"))).toHaveLength(2);
  const otherGroup = names.indexOf("outside the POC");
  expect(names.slice(otherGroup, otherGroup + 2)).toEqual(["outside the POC", "└─ consumer"]);
});

buntest("reads only the six hook scripts and only commands that invoke CI/CD steps", () => {
  const scripts = {
    "jive:cicd:build:plan": "plan cicd build-plan",
    "jive:cicd:build": "bun native/build.ts && 'build-tool' cicd build",
    "jive:cicd:audit": "check cicd audit && other lint-scans",
    "jive:cicd:deploy:plan": "bun run preview cicd deploy-plan",
    "jive:cicd:upload-artifacts": "env TARGET=a ./node_modules/.bin/upload cicd upload-artifacts",
    "jive:cicd:deploy": "echo 'skip && ignored cicd deploy' && release cicd deploy # ; ignored cicd deploy",
    "jive:cicd:other": "ignored cicd build",
    "jive:cicd:get-config": "ignored cicd build",
    dev: "ignored cicd build",
  };
  expect([...cicdCommands({ scripts, entrypoints: new Map() })]).toEqual(["plan", "build-tool", "check", "preview", "upload", "release"]);
});

interface TestPackage {
  readonly name: string;
  readonly dependencies: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<string>;
  readonly scripts: Readonly<Record<string, string>>;
}

const fixturePackage = ({ name, dependencies, commands, scripts }: TestPackage): PackageFolder => ({
  name,
  path: name,
  contents: FolderContents.Manifest({
    hasJiveBlock: true,
    abstractDependencies: dependencies,
    abstractCommands: commands,
    cicdCommands: cicdCommands({ scripts, entrypoints: new Map() }),
    maybeGeneratedClientName: Option.none(),
  }),
});

const base = fixturePackage({ name: "jive-abstract-base", commands: ["base"], dependencies: [], scripts: {} });
const child = fixturePackage({ name: "jive-abstract-child", commands: ["child"], dependencies: [base.name], scripts: {} });

test("rejects conflicting hooks even when one of the two abstracts extends the other", function* () {
  const consumer = fixturePackage({
    name: "consumer",
    commands: [],
    dependencies: [base.name, child.name, "jive-abstract-unused"],
    scripts: { "jive:cicd:build": "base cicd build", "jive:cicd:deploy": "child cicd deploy" },
  });
  const result = yield* Effect.result(Effect.gen(() => derive([base, child, consumer])));
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "AmbiguousExtends",
    packageName: "consumer",
    candidates: [base.name, child.name],
  });
  expect(Result.isFailure(result) && result.failure.message).toContain("jive-abstract-base, jive-abstract-child");
});

test("a single matching hook takes precedence over a more specific dependency", function* () {
  const consumer = fixturePackage({
    name: "consumer",
    commands: [],
    dependencies: [base.name, child.name],
    scripts: { "jive:cicd:build:plan": "base cicd build-plan" },
  });
  const { page } = yield* derive([base, child, consumer]);
  const root = first(first(page.groups).rows);
  expect(root.children.map((row) => row.name).toSorted()).toEqual(["consumer", child.name]);
});

test("keeps the most specific dependency when no hook calls an abstract", function* () {
  const consumer = fixturePackage({
    name: "consumer",
    commands: [],
    dependencies: [base.name, child.name],
    scripts: { "jive:cicd:build": "echo base cicd build && base-extra cicd build" },
  });
  const { page } = yield* derive([base, child, consumer]);
  const root = first(first(page.groups).rows);
  expect(first(root.children).children.map((row) => row.name)).toEqual(["consumer"]);
});

test("rejects unrelated dependencies when no hook selects one", function* () {
  const other = fixturePackage({ name: "jive-abstract-other", commands: [], dependencies: [], scripts: {} });
  const consumer = fixturePackage({ name: "consumer", commands: [], dependencies: [base.name, other.name], scripts: {} });
  const result = yield* Effect.result(Effect.gen(() => derive([base, other, consumer])));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "AmbiguousExtends", candidates: [base.name, other.name] });
});

test("rejects a cycle between distinct abstracts selected by hooks", function* () {
  const a = fixturePackage({ name: base.name, commands: ["base"], dependencies: [child.name], scripts: { "jive:cicd:build": "child cicd build" } });
  const b = fixturePackage({ name: child.name, commands: ["child"], dependencies: [base.name], scripts: { "jive:cicd:build": "base cicd build" } });
  const result = yield* Effect.result(Effect.gen(() => derive([a, b])));
  expect(Result.isFailure(result) && result.failure).toMatchObject({ _tag: "ExtendsCycle", packageNames: [base.name, child.name] });
});

buntest("a package goes to the group the design data names for it, whatever its name starts with", async () => {
  const group = (label: string, namePrefix: string) => ({ label, namePrefix, description: Option.none() });
  const note = (name: string, maybeGroup: Option.Option<string>) => ({
    name,
    group: maybeGroup,
    purpose: Option.none(),
    building: Option.none(),
    proposed: Option.none(),
  });
  const { page } = await Effect.runPromise(
    Effect.gen(() =>
      deriveDesignPage({
        data: {
          openDecisions: [],
          packagesToDelete: [],
          groups: [group("first", "a-"), group("second", "b-")],
          groupForOtherPackages: { label: "other", description: Option.none() },
          packages: [note("a-moved", Option.some("second")), note("a-stays", Option.none())],
          jiveCli: { stubs: [], docs: [] },
        },
        folders: ["a-moved", "a-stays"].map((name) => ({ name, path: name, contents: FolderContents.Empty() })),
        publishedVersionOf: () => Option.none(),
      }),
    ),
  );
  expect(page.groups.map(({ label, rows }) => [label, ...rows.map(({ name }) => name)])).toEqual([["first", "a-stays"], ["second", "a-moved"], ["other"]]);
});

buntest("reads the command list from jive's help, including commands with no description", () => {
  const help = [
    "Usage: jive <command>",
    "",
    "Commands:",
    "  create    create a repo from a template",
    "  git",
    "  init     ",
    "",
    "Flags:",
    "  --help, -h            Show this help",
    "  --verbose             Say more",
  ].join("\n");
  expect(parseHelp(help)).toEqual(
    Option.some([
      { name: "create", maybeDescription: Option.some("create a repo from a template") },
      { name: "git", maybeDescription: Option.none() },
      { name: "init", maybeDescription: Option.none() },
    ]),
  );
  expect(parseHelp("Usage: jive init [flags]\n\nFlags:\n  --help, -h   Show this help\n")).toEqual(Option.some([]));
  expect(parseHelp("error: Cannot find module")).toEqual(Option.none());
});
