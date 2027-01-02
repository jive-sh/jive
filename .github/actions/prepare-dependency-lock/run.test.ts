import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * The action's script, run as the pipeline runs it, in a repository of the test's own. test/stand-ins.ts answers for npm, GitHub, Jive and
 * the organization's server, and `bun install` is a program that writes the lock the test gives it.
 */

setDefaultTimeout(30_000);
const scratch = mkdtempSync(join(tmpdir(), "prepare-lock-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CONNECTOR = "jive-connector-example";
const VERSION = "1.2.3";
const PINNED = `https://registry.npmjs.org/${CONNECTOR}/${VERSION}`;
const GITHUB = "https://token.actions.example/id?api-version=2.0";
const askGitHub = (audience: string) => `${GITHUB}&audience=${encodeURIComponent(audience)}`;
const JIVE = "https://api.jive.sh/api/query";
const LOCK_ROUTE = "https://happy-otter-1.convex.site/ci/dependencies/lock";
const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const json = (value: unknown) => `${JSON.stringify(value)}\n`;

interface Answer {
  readonly url: string;
  readonly status: number;
  readonly body: string;
}
const answer = (url: string, body: unknown, status = 200): Answer => ({ url, status, body: json(body) });

const manifest = { name: "acme-org", dependencies: { "jive-abstract-organization": "0.43.0" }, jive: { organization: { name: "acme" } } };
const published = {
  name: CONNECTOR,
  version: VERSION,
  dependencies: { "jive-abstract-connector": "0.11.0", "jive-resource-provider-git-host": "0.1.0" },
  jive: { connector: { identity: "exampleConnector", component: "example", environment: [] } },
};
const lockOf = (packages: Record<string, ReadonlyArray<unknown>>) => json({ lockfileVersion: 1, packages });
const BASE_LOCK = lockOf({ "jive-abstract-organization": ["jive-abstract-organization@0.43.0", "", {}, "sha512-x"] });
const NEW_LOCK = lockOf({ [CONNECTOR]: [`${CONNECTOR}@${VERSION}`, "https://registry.npmjs.org/x.tgz", {}, "sha512-y"] });

interface Setting {
  readonly files: Readonly<Record<string, string>>;
  /** What the stand-in for `bun install --lockfile-only` leaves as bun.lock. */
  readonly resolved: string;
  /** The shell command that stands in for `bun install --frozen-lockfile`. */
  readonly frozen: string;
  readonly inputs: { readonly ADD_PACKAGE: string; readonly ADD_VERSION: string };
  /** The commit the run was dispatched for, given the repository's. */
  readonly expectedHead: (head: string) => string;
  readonly environment: Readonly<Record<string, string>>;
  /** Runs in the repository after its commit. */
  readonly prepare: (repository: string) => void;
  readonly registry: Answer;
  readonly tokens: ReadonlyArray<Answer>;
  readonly directory: Answer;
  readonly server: ReadonlyArray<Answer>;
  /** Addresses whose requests fail as a dropped connection does, with the reason given. */
  readonly rejected: ReadonlyArray<{ readonly url: string; readonly reason: string }>;
}

/** Everything goes well: the lock is made and the organization's server accepts it. Each test changes what it is about. */
const wellBehaved: Setting = {
  files: {
    "package.json": `${e.Formatter.formatJson(manifest, { space: 2 })}\n`,
    "bun.lock": BASE_LOCK,
  },
  resolved: NEW_LOCK,
  frozen: ":",
  inputs: { ADD_PACKAGE: CONNECTOR, ADD_VERSION: VERSION },
  expectedHead: (head) => head,
  environment: { ACTIONS_ID_TOKEN_REQUEST_URL: GITHUB, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" },
  prepare: () => {},
  registry: answer(PINNED, published),
  tokens: [answer(askGitHub("https://api.jive.sh"), { value: "token-for-jive" }), answer(askGitHub("jive-organization:acme"), { value: "token-for-acme" })],
  directory: answer(JIVE, { status: "success", value: "https://happy-otter-1.convex.cloud" }),
  server: [answer(LOCK_ROUTE, { status: "accepted" })],
  rejected: [],
};

const Request = e.Schema.Struct({
  method: e.Schema.String,
  url: e.Schema.String,
  headers: e.Schema.Record(e.Schema.String, e.Schema.String),
  redirect: e.Schema.String,
  body: e.Schema.String,
});
const Prepared = e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown));

async function run(setting: Setting) {
  const root = mkdtempSync(join(scratch, "run-"));
  const repository = join(root, "repository");
  const file = (name: string) => join(root, name);
  for (const [path, text] of Object.entries(setting.files)) {
    mkdirSync(dirname(join(repository, path)), { recursive: true });
    writeFileSync(join(repository, path), text);
  }
  const git = (...args: ReadonlyArray<string>) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repository });
    if (exitCode !== 0) throw new Error(stderr.toString());
    return stdout.toString().trim();
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  setting.prepare(repository);
  writeFileSync(file("resolved"), setting.resolved);
  writeFileSync(
    file("bun"),
    [
      "#!/bin/sh",
      `[ "$HOME" -ef "$PWD" ] || exit 1`,
      `echo "$*" | sed "s|$HOME|FOLDER|" >> ${file("installs")}`,
      `env | cut -d= -f1 | grep -v -e '^_$' -e '^PWD$' -e '^OLDPWD$' -e '^SHLVL$' | sort | tr '\\n' ' ' >> ${file("installs")}`,
      `echo "$HOME" >> ${file("folder")}`,
      `case "$2" in`,
      `  --lockfile-only) cp package.json ${file("installed-manifest")}; cp bun.lock ${file("installed-lock")}; cp ${file("resolved")} bun.lock;;`,
      `  --frozen-lockfile) ${setting.frozen};;`,
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(file("bun"), 0o755);
  writeFileSync(
    file("settings.json"),
    json({
      requests: file("requests"),
      bun: file("bun"),
      answers: [setting.registry, ...setting.tokens, setting.directory, ...setting.server],
      rejected: setting.rejected,
    }),
  );
  const { PATH = "", HOME = "" } = process.env;
  const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "test", "stand-ins.ts"), join(import.meta.dir, "run.ts")], {
    cwd: repository,
    env: { PATH, HOME, ...setting.environment, ...setting.inputs, ADD_EXPECTED_HEAD: setting.expectedHead(git("rev-parse", "HEAD")) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const written = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");
  const requests = written("requests")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => e.Schema.decodeSync(e.Schema.fromJsonString(Request))(line));
  return { head: git("rev-parse", "HEAD"), stdout, stderr, exitCode, requests, asked: requests.map(({ url }) => url), written };
}

/** The error a run ended with, without the lines of source Bun prints around it, which name other errors. */
const errorIn = (stderr: string) =>
  stderr
    .split("\n")
    .filter((line) => /^\w*error: /i.test(line))
    .join("\n");

/** What the run is refused for, and which systems were asked before that. */
async function refusal(setting: Setting) {
  const { exitCode, stdout, stderr, asked, written } = await run(setting);
  return { exitCode, stdout, stderr, asked, installed: written("installs") !== "" };
}

const ASKED_FOR_THE_SERVER = [PINNED, askGitHub("https://api.jive.sh"), JIVE];

/** `setting` is refused for `reason` once `asked` were asked, and no server is sent a lock. */
async function expectRefusal(
  setting: Setting,
  { reason, asked, installed }: { readonly reason: string; readonly asked: ReadonlyArray<string>; readonly installed: boolean },
) {
  const outcome = await refusal(setting);
  expect(errorIn(outcome.stderr)).toContain(reason);
  expect({ exitCode: outcome.exitCode, stdout: outcome.stdout, asked: outcome.asked, installed: outcome.installed }).toEqual({
    exitCode: 1,
    stdout: "",
    asked: [...asked],
    installed,
  });
}
const withManifest = (change: Record<string, unknown>): Setting => ({
  ...wellBehaved,
  files: { ...wellBehaved.files, "package.json": json({ ...manifest, ...change }) },
});
const withFile = (path: string, text: string): Setting => ({ ...wellBehaved, files: { ...wellBehaved.files, [path]: text } });

describe("a dispatch that is in order", () => {
  test("has its lock made apart from the job, and sent to the organization's own server only", async () => {
    const { head, requests, written, ...outcome } = await run(wellBehaved);
    expect({ exitCode: outcome.exitCode, stdout: outcome.stdout }, outcome.stderr).toEqual({ exitCode: 0, stdout: "" });
    const body = e.Schema.decodeSync(Prepared)(
      requests
        .map(({ body }) => body)
        .slice(-1)
        .join(""),
    );
    const pinned = written("installed-manifest");
    expect(body).toEqual({
      package: CONNECTOR,
      version: VERSION,
      expectedHead: head,
      manifest: pinned,
      jiveSha256: digest('{"connector":{"component":"example","environment":[],"identity":"exampleConnector"}}'),
      manifestSha256: digest(pinned),
      baseLockSha256: digest(BASE_LOCK),
      lockfile: NEW_LOCK,
    });
    expect(Object.keys(body)).toEqual(["package", "version", "expectedHead", "manifest", "jiveSha256", "manifestSha256", "baseLockSha256", "lockfile"]);
    expect(pinned).toBe(`{
  "name": "acme-org",
  "dependencies": {
    "jive-abstract-organization": "0.43.0",
    "jive-connector-example": "1.2.3"
  },
  "jive": {
    "organization": {
      "name": "acme"
    }
  }
}
`);
    expect(written("installed-lock")).toBe(BASE_LOCK);
    expect(requests).toEqual([
      { method: "GET", url: PINNED, headers: {}, redirect: "error", body: "" },
      { method: "GET", url: askGitHub("https://api.jive.sh"), headers: { authorization: "Bearer request-token" }, redirect: "error", body: "" },
      {
        method: "POST",
        url: JIVE,
        headers: { authorization: "Bearer token-for-jive", "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({ path: "organizationBuildPlan:authenticatedUrl", format: "json", args: [{ name: "acme" }] }),
      },
      { method: "GET", url: askGitHub("jive-organization:acme"), headers: { authorization: "Bearer request-token" }, redirect: "error", body: "" },
      {
        method: "POST",
        url: LOCK_ROUTE,
        headers: { authorization: "Bearer token-for-acme", "content-type": "application/json" },
        redirect: "error",
        body: expect.any(String),
      },
    ]);
    // No script of a package runs, nothing of the job's environment is there, and the folder is gone afterwards.
    const variables = "BUN_INSTALL_CACHE_DIR HOME PATH XDG_CONFIG_HOME ";
    const options = "--ignore-scripts --registry=https://registry.npmjs.org --config=FOLDER/bunfig.toml";
    expect(written("installs")).toBe(`install --lockfile-only ${options}\n${variables}install --frozen-lockfile ${options}\n${variables}`);
    const [folder = ""] = written("folder").split("\n");
    expect(folder).toContain("jive-bun-lock-");
    expect(existsSync(folder)).toBe(false);
  });

  test("may be for a workflow package, whose manifest needn't have a jive block", async () => {
    const name = "jive-agentic-workflow-example";
    const url = `https://registry.npmjs.org/${name}/${VERSION}`;
    const { exitCode, stderr, requests } = await run({
      ...wellBehaved,
      inputs: { ADD_PACKAGE: name, ADD_VERSION: VERSION },
      registry: answer(url, { name, version: VERSION }),
    });
    expect(exitCode, stderr).toBe(0);
    expect(
      e.Schema.decodeSync(Prepared)(
        requests
          .map(({ body }) => body)
          .slice(-1)
          .join(""),
      ),
    ).toMatchObject({ package: name, version: VERSION, jiveSha256: digest(""), lockfile: NEW_LOCK });
  });

  test("is sent again while the server hasn't bound the run yet, eight times at most", async () => {
    const unbound = answer(LOCK_ROUTE, { status: "unbound" }, 409);
    const accepted = await run({ ...wellBehaved, server: [unbound, unbound, ...wellBehaved.server] });
    expect(accepted.exitCode, accepted.stderr).toBe(0);
    expect(accepted.asked).toEqual([...ASKED_FOR_THE_SERVER, askGitHub("jive-organization:acme"), LOCK_ROUTE, LOCK_ROUTE, LOCK_ROUTE]);
    await expectRefusal(
      { ...wellBehaved, server: Array.from({ length: 9 }, () => unbound) },
      {
        reason: "Organization server refused the prepared lock",
        asked: [...ASKED_FOR_THE_SERVER, askGitHub("jive-organization:acme"), ...Array.from({ length: 8 }, () => LOCK_ROUTE)],
        installed: true,
      },
    );
  });

  test.each([
    { name: "a refusal", server: answer(LOCK_ROUTE, { status: "refused" }, 403) },
    { name: "an acceptance that is no success", server: answer(LOCK_ROUTE, { status: "accepted" }, 500) },
    { name: "an answer with no status", server: answer(LOCK_ROUTE, {}) },
  ])("fails at once on $name", async ({ server }) => {
    await expectRefusal(
      { ...wellBehaved, server: [server] },
      {
        reason: "Organization server refused the prepared lock",
        asked: [...ASKED_FOR_THE_SERVER, askGitHub("jive-organization:acme"), LOCK_ROUTE],
        installed: true,
      },
    );
  });
});

describe("refused before anything is asked or installed", () => {
  const before = { asked: [], installed: false };

  test.each([
    ...[
      "",
      "left-pad",
      "@jive-sh/jive",
      "jive-connector-",
      "jive-connector-A",
      "jive-connector-a--b",
      "jive-connector-a/../b",
      "jive-connector-a\n",
      `jive-connector-${"a".repeat(200)}`,
    ].map((ADD_PACKAGE) => ({ ADD_PACKAGE, ADD_VERSION: VERSION })),
    ...["", "latest", "^1.2.3", "1.2", "01.2.3", "1.2.3-", "1.2.3/..", "1.2.3\n", `1.2.3-${"a".repeat(125)}`].map((ADD_VERSION) => ({
      ADD_PACKAGE: CONNECTOR,
      ADD_VERSION,
    })),
  ])("the package $ADD_PACKAGE at $ADD_VERSION", async (inputs) => {
    await expectRefusal({ ...wellBehaved, inputs }, { reason: "Invalid preparation inputs", ...before });
  });

  test("a commit that is none, or not the one checked out", async () => {
    await expectRefusal({ ...wellBehaved, expectedHead: () => "main" }, { reason: "Invalid preparation inputs", ...before });
    await expectRefusal({ ...wellBehaved, expectedHead: () => "" }, { reason: "Invalid preparation inputs", ...before });
    await expectRefusal({ ...wellBehaved, expectedHead: () => "0".repeat(40) }, { reason: "The dispatched head moved", ...before });
  });

  test.each([".npmrc", "bunfig.toml", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"])("a repository with a %s", async (file) => {
    await expectRefusal(withFile(file, ""), { reason: "Unsupported install configuration", ...before });
  });

  test("an install configuration that is a link to nothing", async () => {
    await expectRefusal(
      { ...wellBehaved, prepare: (repository) => symlinkSync("nowhere", join(repository, ".npmrc")) },
      { reason: "Unsupported install configuration", ...before },
    );
  });

  test.each(["workspaces", "patchedDependencies", "overrides", "resolutions", "catalog", "catalogs"])("a manifest with %s", async (key) => {
    await expectRefusal(withManifest({ [key]: {} }), { reason: "Unsupported project layout", ...before });
  });

  test.each([
    { field: "dependencies", range: "github:acme/x" },
    { field: "devDependencies", range: "file:../x" },
    { field: "peerDependencies", range: "https://example.com/x.tgz" },
    { field: "optionalDependencies", range: "npm:x@1.0.0" },
    { field: "dependencies", range: "workspace:*" },
    { field: "dependencies", range: 1 },
  ])("a manifest whose $field want $range", async ({ field, range }) => {
    await expectRefusal(withManifest({ [field]: { x: range } }), { reason: "Expected registry versions in the organization manifest", ...before });
  });

  test("a package the organization has already", async () => {
    await expectRefusal(withManifest({ dependencies: { [CONNECTOR]: "1.0.0" } }), { reason: `${CONNECTOR} is already a dependency`, ...before });
  });

  test("a manifest or a lock that is a link, a folder, too large or no text", async () => {
    const swapFor = (path: string, swap: (at: string) => void): Setting => ({
      ...wellBehaved,
      prepare: (repository) => {
        rmSync(join(repository, path));
        swap(join(repository, path));
      },
    });
    const elsewhere = join(scratch, "elsewhere");
    writeFileSync(elsewhere, BASE_LOCK);
    for (const path of ["package.json", "bun.lock"]) {
      for (const swap of [(at: string) => symlinkSync(elsewhere, at), (at: string) => mkdirSync(at), (at: string) => writeFileSync(at, " ".repeat(700_001))]) {
        await expectRefusal(swapFor(path, swap), { reason: "Expected a bounded regular input file", ...before });
      }
    }
    await expectRefusal(
      swapFor("package.json", (at) => writeFileSync(at, Buffer.from(json({ ...manifest, description: "\u00ff" }), "latin1"))),
      { reason: "", ...before },
    );
  });

  test.each([
    { name: "no packages", lock: json({ lockfileVersion: 1 }) },
    { name: "a package that is no list", lock: json({ packages: { x: "x@1.0.0" } }) },
    { name: "a package from git", lock: lockOf({ x: ["x@github:acme/x#abc", {}, "x"] }) },
    { name: "a package from a folder", lock: lockOf({ x: ["x@file:../x", ""] }) },
    { name: "a package with no name", lock: lockOf({ x: [1, ""] }) },
    { name: "a package from another host", lock: lockOf({ x: ["x@1.0.0", "https://registry.npmjs.org.example/x.tgz"] }) },
    { name: "a package that doesn't say from where", lock: lockOf({ x: ["x@1.0.0"] }) },
  ])("a lock with $name", async ({ lock }) => {
    await expectRefusal(withFile("bun.lock", lock), { reason: "Expected a registry-only Bun lockfile", ...before });
  });
});

describe("refused by what npm or bun install gives", () => {
  test.each([
    { name: "an error", registry: answer(PINNED, published, 404), reason: "The pinned package could not be read" },
    {
      name: "another package",
      registry: answer(PINNED, { ...published, name: "jive-connector-other" }),
      reason: "The registry returned another package or version",
    },
    { name: "another version", registry: answer(PINNED, { ...published, version: "1.2.4" }), reason: "The registry returned another package or version" },
    { name: "no name", registry: answer(PINNED, { version: VERSION }), reason: "The registry returned another package or version" },
  ])("$name from npm", async ({ registry, reason }) => {
    await expectRefusal({ ...wellBehaved, registry }, { reason, asked: [PINNED], installed: false });
  });

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly change: Pick<Setting, "resolved" | "frozen">;
    readonly files: Setting["files"];
    readonly reason: string;
  }> = [
    {
      name: "a lock with a package from elsewhere",
      change: { resolved: lockOf({ x: ["x@1.0.0", "https://example.com/x.tgz"] }), frozen: ":" },
      files: {},
      reason: "Expected a registry-only Bun lockfile",
    },
    { name: "an install that fails", change: { resolved: NEW_LOCK, frozen: "exit 1" }, files: {}, reason: "Bun preparation failed in --frozen-lockfile" },
    {
      name: "a frozen install that changes the lock",
      change: { resolved: NEW_LOCK, frozen: "echo ' ' >> bun.lock" },
      files: {},
      reason: "Frozen install changed its inputs",
    },
    {
      name: "a frozen install that changes the manifest",
      change: { resolved: NEW_LOCK, frozen: "echo ' ' >> package.json" },
      files: {},
      reason: "Frozen install changed its inputs",
    },
    {
      name: "a lock too large to send",
      change: { resolved: `${NEW_LOCK}${" ".repeat(699_000)}`, frozen: ":" },
      files: { "package.json": json({ ...manifest, description: "x".repeat(45_000) }) },
      reason: "Prepared files exceed the commit limit",
    },
    {
      name: "a manifest too large to send",
      change: { resolved: NEW_LOCK, frozen: ":" },
      files: { "package.json": json({ ...manifest, description: "x".repeat(99_820) }) },
      reason: "The prepared manifest exceeds the result limit",
    },
  ];
  test.each([...cases])("$name", async ({ change, files, reason }) => {
    const setting = { ...wellBehaved, ...change, files: { ...wellBehaved.files, ...files } };
    const { exitCode, stderr, asked, written } = await run(setting);
    expect(errorIn(stderr)).toContain(reason);
    expect({ exitCode, asked }).toEqual({ exitCode: 1, asked: [PINNED] });
    for (const folder of written("folder")
      .split("\n")
      .filter((line) => line !== ""))
      expect(existsSync(folder)).toBe(false);
  });
});

describe("refused before the lock is sent", () => {
  const after = { installed: true };

  test.each(["", "Acme", "a", "acme.example", "-acme", 1])("an organization named %p", async (name) => {
    await expectRefusal(withManifest({ jive: { organization: { name } } }), { reason: "Invalid organization name", asked: [PINNED], ...after });
  });
  test("a manifest that names no organization", async () => {
    await expectRefusal(withManifest({ jive: {} }), { reason: "Invalid organization name", asked: [PINNED], ...after });
  });

  test("a job with no way to ask GitHub for a token, or one that isn't over TLS", async () => {
    await expectRefusal({ ...wellBehaved, environment: {} }, { reason: "", asked: [PINNED], ...after });
    await expectRefusal(
      { ...wellBehaved, environment: { ...wellBehaved.environment, ACTIONS_ID_TOKEN_REQUEST_URL: "http://token.actions.example/id" } },
      { reason: "Expected GitHub's HTTPS token endpoint", asked: [PINNED], ...after },
    );
  });

  test.each([
    { name: "an error", body: { value: "token" }, status: 500 },
    { name: "no token", body: {}, status: 200 },
    { name: "a token that is no text", body: { value: 1 }, status: 200 },
  ])("$name from GitHub", async ({ body, status }) => {
    const url = askGitHub("https://api.jive.sh");
    await expectRefusal(
      { ...wellBehaved, tokens: [answer(url, body, status)] },
      { reason: "GitHub did not issue a job token", asked: [PINNED, url], ...after },
    );
  });

  test.each([
    { name: "an error", directory: answer(JIVE, { status: "success", value: "https://happy-otter-1.convex.cloud" }, 500) },
    { name: "a refusal", directory: answer(JIVE, { status: "error", errorMessage: "no" }) },
    { name: "a refusal with an address", directory: answer(JIVE, { status: "error", value: "https://happy-otter-1.convex.cloud" }) },
    { name: "no address", directory: answer(JIVE, { status: "success" }) },
    { name: "an address that is no text", directory: answer(JIVE, { status: "success", value: {} }) },
  ])("$name from Jive", async ({ directory }) => {
    await expectRefusal({ ...wellBehaved, directory }, { reason: "Organization server lookup failed", asked: ASKED_FOR_THE_SERVER, ...after });
  });

  test.each([
    "http://happy-otter-1.convex.cloud",
    "https://example.com",
    "https://happy-otter-1.convex.cloud.example.com",
    "https://happyconvex.cloud",
    "https://user@happy-otter-1.convex.cloud",
    "https://:password@happy-otter-1.convex.cloud",
    "https://happy-otter-1.convex.cloud:8443",
    "https://happy-otter-1.convex.cloud/path",
    "https://happy-otter-1.convex.cloud/?a=b",
    "https://happy-otter-1.convex.cloud/#a",
  ])("a server at %s", async (value) => {
    await expectRefusal(
      { ...wellBehaved, directory: answer(JIVE, { status: "success", value }) },
      { reason: "Expected a managed organization server", asked: ASKED_FOR_THE_SERVER, ...after },
    );
  });
});

describe("a request that gets no answer", () => {
  test("ends the run after one attempt, naming the step and nothing of the request, its answer or the error", async () => {
    // Made up, so that any of them in the output is a leak.
    const marks = { token: "token-mark-5d1c", manifest: "manifest-mark-8e2a", lock: "lock-mark-3f7b", transport: "transport-mark-9a4e" };
    const outcome = await run({
      ...wellBehaved,
      files: { ...wellBehaved.files, "package.json": json({ ...manifest, description: marks.manifest }) },
      resolved: lockOf({ [CONNECTOR]: [`${CONNECTOR}@${VERSION}`, "https://registry.npmjs.org/x.tgz", {}, marks.lock] }),
      tokens: [answer(askGitHub("https://api.jive.sh"), { value: "token-for-jive" }), answer(askGitHub("jive-organization:acme"), { value: marks.token })],
      server: [],
      rejected: [{ url: LOCK_ROUTE, reason: marks.transport }],
    });
    // The lock was sent, with what must not be shown.
    expect(e.Option.map(e.Array.last(outcome.requests), ({ body }) => body.includes(marks.lock))).toEqual(e.Option.some(true));
    // One comparison, so that a failure shows every leak at once.
    const output = `${outcome.stdout}${outcome.stderr}`;
    expect({
      exitCode: outcome.exitCode,
      asked: outcome.asked,
      stdout: outcome.stdout,
      said: errorIn(outcome.stderr).includes("No answer from the organization's server"),
      leaked: Object.entries(marks).filter(([, mark]) => output.includes(mark)),
    }).toEqual({
      exitCode: 1,
      asked: [...ASKED_FOR_THE_SERVER, askGitHub("jive-organization:acme"), LOCK_ROUTE],
      stdout: "",
      said: true,
      leaked: [],
    });
  });
});
