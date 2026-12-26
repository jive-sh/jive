import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as e from "effect";
import { preparationArtifacts, preparationSourceFiles } from "./preparation-artifacts.js";

const registry = "https://registry.npmjs.org";
const lockLimit = 700_000;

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
  // The files the organization's server reads and edits for this package's kind, so both write the same edits.
  const files: Record<string, string> = {};
  for (const path of preparationSourceFiles(input.package)) {
    files[path] = path === "package.json" ? text : await regular(join(root, path), 100_000);
  }
  const registryResponse = await fetch(`${registry}/${encodeURIComponent(input.package)}/${encodeURIComponent(input.version)}`, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!registryResponse.ok) throw new Error("The pinned package could not be read");
  // npm's document of the pinned version: its manifest's `jive` block says how a connector is installed, and its
  // `exports` whether a workflow package publishes its workflows' names.
  const published = e.Schema.decodeUnknownSync(JsonObject)(await registryResponse.json());
  if (published["name"] !== input.package || published["version"] !== input.version) throw new Error("The registry returned another package or version");
  const { dependencies: maybeDependencies } = e.Schema.decodeUnknownSync(
    e.Schema.Struct({
      dependencies: e.Schema.OptionFromOptionalNullOr(e.Schema.Record(e.Schema.String, e.Schema.String)),
    }),
  )(published);
  const artifacts = preparationArtifacts(files, {
    name: input.package,
    version: input.version,
    dependencies: e.Option.getOrElse(maybeDependencies, () => ({})),
    jive: published["jive"],
    exports: published["exports"],
  });
  const { manifest: pinned, config: editedConfig } = artifacts;
  const artifactBytes = Buffer.byteLength(pinned) + Object.values(editedConfig).reduce((count, text) => count + Buffer.byteLength(text), 0);
  if (artifactBytes > 100_000) throw new Error("Prepared manifest and config exceed the result limit");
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
    if (artifactBytes + Buffer.byteLength(lockfile) > 740_000) throw new Error("Prepared files exceed the commit limit");
    return { ...input, ...artifacts, manifestSha256: digest(pinned), baseLockSha256: digest(base), lockfile };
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
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${request.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const maybeAnswer = e.Schema.decodeUnknownOption(e.Schema.Struct({ value: e.Schema.String }))(await response.json());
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
  const directory = await fetch("https://api.jive.sh/api/query", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${await idToken("https://api.jive.sh")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "organizationBuildPlan:authenticatedUrl", format: "json", args: [{ name: organization }] }),
  });
  const maybeFound = e.Schema.decodeUnknownOption(e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.String }))(await directory.json());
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
    const response = await fetch(target, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(result),
    });
    const maybeAnswer = e.Schema.decodeUnknownOption(e.Schema.Struct({ status: e.Schema.Literals(["accepted", "unbound"]) }))(await response.json());
    const saysItIs = (status: "accepted" | "unbound") => e.Option.exists(maybeAnswer, (answer) => answer.status === status);
    if (response.ok && saysItIs("accepted")) break;
    if (!saysItIs("unbound") || attempt === 7) throw new Error("Organization server refused the prepared lock");
    await Bun.sleep(1500);
  }
}
