import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as e from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { canonicalJson, withDependency } from "./server-text";

const registry = "https://registry.npmjs.org";
const lockLimit = 700_000;

/** Whom each of the action's requests asks, as a failure names it. */
type Step = "npm's registry" | "GitHub's token service" | "Jive" | "the organization's server";

/**
 * Sends one request through Effect's HTTP client, following no redirect, adding no header and giving up after 10 seconds, and answers with
 * whether its status is a success and the body as text.
 */
function send(step: Step, request: HttpClientRequest.HttpClientRequest): Promise<{ readonly ok: boolean; readonly text: string }> {
  return e.Effect.runPromise(
    e.pipe(
      HttpClient.execute(request),
      e.Effect.flatMap((response) => e.Effect.map(response.text, (text) => ({ ok: response.status >= 200 && response.status < 300, text }))),
      e.Effect.timeout(e.Duration.seconds(10)),
      e.Effect.provide(FetchHttpClient.layer),
      e.Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      // Sends only the headers each request sets: GitHub, npm, Jive and the organization's server get no trace headers.
      e.Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // A failed request's own error keeps the request, whose text holds its body: the manifest and the lock. Only the step is told.
      e.Effect.catchCause(() => e.Effect.fail(new Error(`No answer from ${step}`))),
    ),
  );
}

/** A JSON request body, as the servers here read it. */
const jsonBody = (body: unknown) => HttpClientRequest.bodyText(JSON.stringify(body), "application/json");

/** One package of a bun.lock that npm serves: its name and version, then where it is from, which is empty for npm's own address. */
const RegistryPackage = e.Schema.TupleWithRest(
  e.Schema.Tuple([
    e.Schema.String.check(e.Schema.isPattern(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/i)),
    e.Schema.String.check(e.Schema.makeFilter((source: string) => source === "" || source.startsWith(registry + "/"))),
  ]),
  [e.Schema.Unknown],
);
const RegistryLock = e.Schema.Struct({ packages: e.Schema.Record(e.Schema.String, RegistryPackage) });

function registryLock(text: string): void {
  if (!e.Schema.is(RegistryLock)(Bun.JSONC.parse(text))) throw new Error("Expected a registry-only Bun lockfile");
}

/** The parts of the organization's package.json that decide whether its lock can be made here. */
const RegistryVersions = e.Schema.OptionFromOptionalNullOr(
  e.Schema.Record(e.Schema.String, e.Schema.String.check(e.Schema.isPattern(/^(?:latest|[\d.xX*~^<>=|+ -]+(?:-[0-9A-Za-z.-]+)?)$/))),
);
const RegistryDependencies = e.Schema.Struct({
  dependencies: RegistryVersions,
  devDependencies: RegistryVersions,
  peerDependencies: RegistryVersions,
  optionalDependencies: RegistryVersions,
});
const JsonObject = e.Schema.Record(e.Schema.String, e.Schema.Unknown);
const OrganizationManifest = e.Schema.Struct({
  jive: e.Schema.Struct({
    organization: e.Schema.Struct({
      name: e.Schema.String.check(e.Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,62}$/)),
    }),
  }),
});

/** What the run was dispatched with, one package at one version for one commit. */
const Inputs = e.Schema.Struct({
  ADD_PACKAGE: e.Schema.String.check(e.Schema.isMaxLength(214), e.Schema.isPattern(/^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/)),
  ADD_VERSION: e.Schema.String.check(
    e.Schema.isMaxLength(128),
    e.Schema.isPattern(
      /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    ),
  ),
  ADD_EXPECTED_HEAD: e.Schema.String.check(e.Schema.isPattern(/^[0-9a-f]{40}$/)),
});

async function regular(path: string, limit: number): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > limit) throw new Error("Expected a bounded regular input file");
  return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
}

async function prepare(root: string, input: { readonly package: string; readonly version: string; readonly expectedHead: string }) {
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root });
  if (head.exitCode !== 0 || head.stdout.toString().trim() !== input.expectedHead) throw new Error("The dispatched head moved");
  for (const file of [".npmrc", "bunfig.toml", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]) {
    const exists = await lstat(join(root, file)).then(
      () => true,
      (error: unknown) => {
        if (!e.Predicate.hasProperty(error, "code") || error.code !== "ENOENT") throw error;
        return false;
      },
    );
    if (exists) throw new Error("Unsupported install configuration");
  }
  const text = await regular(join(root, "package.json"), 100_000);
  const base = await regular(join(root, "bun.lock"), lockLimit);
  registryLock(base);
  const manifest = e.Schema.decodeSync(e.Schema.fromJsonString(JsonObject))(text);
  if (["workspaces", "patchedDependencies", "overrides", "resolutions", "catalog", "catalogs"].some((key) => e.Record.has(manifest, key))) {
    throw new Error("Unsupported project layout");
  }
  if (e.Option.isNone(e.Schema.decodeUnknownOption(RegistryDependencies)(manifest))) throw new Error("Expected registry versions in the organization manifest");
  const pinned = withDependency({ manifest, text, name: input.package, version: input.version });
  const registryResponse = await send(
    "npm's registry",
    HttpClientRequest.get(`${registry}/${encodeURIComponent(input.package)}/${encodeURIComponent(input.version)}`),
  );
  if (!registryResponse.ok) throw new Error("The pinned package could not be read");
  // npm's document of the pinned version. The server installs the package by its manifest's `jive` block, and compares the
  // one it read with this one.
  const published = e.Schema.decodeSync(e.Schema.fromJsonString(JsonObject))(registryResponse.text);
  if (published["name"] !== input.package || published["version"] !== input.version) throw new Error("The registry returned another package or version");
  if (Buffer.byteLength(pinned) > 100_000) throw new Error("The prepared manifest exceeds the result limit");
  const folder = await mkdtemp(join(tmpdir(), "jive-bun-lock-"));
  try {
    const config = join(folder, "bunfig.toml");
    await Promise.all([writeFile(join(folder, "package.json"), pinned), writeFile(join(folder, "bun.lock"), base), writeFile(config, "")]);
    const env = { PATH: "/usr/bin:/bin", HOME: folder, XDG_CONFIG_HOME: folder, BUN_INSTALL_CACHE_DIR: join(folder, "cache") };
    const install = async (mode: string) => {
      const child = Bun.spawn([process.execPath, "install", mode, "--ignore-scripts", `--registry=${registry}`, `--config=${config}`], {
        cwd: folder,
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 75_000);
      try {
        if ((await child.exited) !== 0) throw new Error(`Bun preparation failed in ${mode}`);
      } finally {
        clearTimeout(timer);
      }
    };
    await install("--lockfile-only");
    const lockfile = await regular(join(folder, "bun.lock"), lockLimit);
    registryLock(lockfile);
    await install("--frozen-lockfile");
    if ((await regular(join(folder, "bun.lock"), lockLimit)) !== lockfile || (await regular(join(folder, "package.json"), 100_000)) !== pinned)
      throw new Error("Frozen install changed its inputs");
    const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    if (Buffer.byteLength(pinned) + Buffer.byteLength(lockfile) > 740_000) throw new Error("Prepared files exceed the commit limit");
    return {
      ...input,
      manifest: pinned,
      jiveSha256: digest(canonicalJson(published["jive"])),
      manifestSha256: digest(pinned),
      baseLockSha256: digest(base),
      lockfile,
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** How a job with `id-token: write` asks GitHub for a token. */
const IdTokenRequest = e.Schema.Struct({ ACTIONS_ID_TOKEN_REQUEST_URL: e.Schema.String, ACTIONS_ID_TOKEN_REQUEST_TOKEN: e.Schema.String });

async function idToken(audience: string): Promise<string> {
  const request = e.Schema.decodeUnknownSync(IdTokenRequest)(process.env);
  const url = new URL(request.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (url.protocol !== "https:") throw new Error("Expected GitHub's HTTPS token endpoint");
  url.searchParams.set("audience", audience);
  const response = await send("GitHub's token service", HttpClientRequest.bearerToken(HttpClientRequest.get(url), request.ACTIONS_ID_TOKEN_REQUEST_TOKEN));
  const maybeAnswer = e.Schema.decodeOption(e.Schema.fromJsonString(e.Schema.Struct({ value: e.Schema.String })))(response.text);
  if (!response.ok || e.Option.isNone(maybeAnswer)) throw new Error("GitHub did not issue a job token");
  return maybeAnswer.value.value;
}

if (import.meta.main) {
  const root = process.cwd();
  const maybeInputs = e.Schema.decodeUnknownOption(Inputs)(process.env);
  if (e.Option.isNone(maybeInputs)) throw new Error("Invalid preparation inputs");
  const { ADD_PACKAGE, ADD_VERSION, ADD_EXPECTED_HEAD } = maybeInputs.value;
  const result = await prepare(root, { package: ADD_PACKAGE, version: ADD_VERSION, expectedHead: ADD_EXPECTED_HEAD });
  const maybeManifest = e.Schema.decodeOption(e.Schema.fromJsonString(OrganizationManifest))(await regular(join(root, "package.json"), 100_000));
  if (e.Option.isNone(maybeManifest)) throw new Error("Invalid organization name");
  const organization = maybeManifest.value.jive.organization.name;
  const directory = await send(
    "Jive",
    e.pipe(
      HttpClientRequest.post("https://api.jive.sh/api/query"),
      HttpClientRequest.bearerToken(await idToken("https://api.jive.sh")),
      jsonBody({ path: "organizationBuildPlan:authenticatedUrl", format: "json", args: [{ name: organization }] }),
    ),
  );
  const maybeFound = e.Schema.decodeOption(e.Schema.fromJsonString(e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.String })))(
    directory.text,
  );
  if (!directory.ok || e.Option.isNone(maybeFound)) throw new Error("Organization server lookup failed");
  const target = new URL(maybeFound.value.value);
  if (
    target.protocol !== "https:" ||
    !target.hostname.endsWith(".convex.cloud") ||
    target.username ||
    target.password ||
    target.port ||
    target.pathname !== "/" ||
    target.search ||
    target.hash
  )
    throw new Error("Expected a managed organization server");
  target.hostname = target.hostname.replace(/\.convex\.cloud$/, ".convex.site");
  target.pathname = "/ci/dependencies/lock";
  const token = await idToken(`jive-organization:${organization}`);
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await send("the organization's server", e.pipe(HttpClientRequest.post(target), HttpClientRequest.bearerToken(token), jsonBody(result)));
    const maybeAnswer = e.Schema.decodeOption(e.Schema.fromJsonString(e.Schema.Struct({ status: e.Schema.Literals(["accepted", "unbound"]) })))(response.text);
    const saysItIs = (status: "accepted" | "unbound") => e.Option.exists(maybeAnswer, (answer) => answer.status === status);
    if (response.ok && saysItIs("accepted")) break;
    if (!saysItIs("unbound") || attempt === 7) throw new Error("Organization server refused the prepared lock");
    await Bun.sleep(1500);
  }
}
