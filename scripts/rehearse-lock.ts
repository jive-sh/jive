import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as e from "effect";

const registry = "https://registry.npmjs.org";
const organization = "jive-abstract-organization";
const platform = "@jive-sh/workflow-platform";
const rehearsal = e.Schema.Struct({
  GITHUB_ACTIONS: e.Schema.Literal("true"),
  RUNNER_ENVIRONMENT: e.Schema.Literal("github-hosted"),
  GITHUB_REPOSITORY: e.Schema.Literal("jive-sh/jive"),
  GITHUB_EVENT_NAME: e.Schema.Literal("push"),
  GITHUB_REF: e.Schema.Literal("refs/heads/check/cli-75-lock-rehearsal-20270101"),
  JIVE_BUILD_TARGET: e.Schema.Literal("base"),
});

const RegistryPackage = e.Schema.TupleWithRest(
  e.Schema.Tuple([
    e.Schema.String.check(e.Schema.isPattern(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/i)),
    e.Schema.String.check(e.Schema.makeFilter((source: string) => source === "" || source.startsWith(registry + "/"))),
  ]),
  [e.Schema.Unknown],
);
const Lock = e.Schema.Struct({ packages: e.Schema.Record(e.Schema.String, RegistryPackage) });
const Manifest = e.Schema.Struct({
  scripts: e.Schema.Record(e.Schema.String, e.Schema.String),
  dependencies: e.Schema.Record(e.Schema.String, e.Schema.String),
});

/** Compare the inputs with the public blobs on a617100 before allowing any network access. */
function requireBlob(text: string, expected: string): void {
  const header = "blob " + Buffer.byteLength(text) + "\0";
  if (new Bun.CryptoHasher("sha1").update(header).update(text).digest("hex") !== expected) throw new Error("Unexpected rehearsal input");
}

function candidateManifest(source: string): string {
  const manifest: unknown = JSON.parse(source);
  if (!e.Schema.is(Manifest)(manifest)) throw new Error("Invalid CLI manifest");
  const scripts = { ...manifest.scripts };
  delete scripts["audit:lock-rehearsal"];
  scripts["jive:cicd:audit"] = "bun run --sequential --no-exit-on-error audit:library audit:design audit:windows-pid";
  const base = { ...manifest, scripts };
  requireBlob(e.Formatter.formatJson(base, { space: 2 }) + "\n", "508f8dc25bec010a1ae7e925335c3fe07ac6dae6");
  const dependencies = { ...base.dependencies, [organization]: "0.107.1", [platform]: "6.13.1" };
  return e.Formatter.formatJson({ ...base, dependencies }, { space: 2 }) + "\n";
}

function checkLock(text: string, sdk: string): void {
  const lock = e.Schema.decodeUnknownSync(Lock)(Bun.JSONC.parse(text));
  const maybeSdk = e.Record.get(lock.packages, organization);
  const maybePlatform = e.Record.get(lock.packages, platform);
  if (e.Option.isNone(maybeSdk) || maybeSdk.value[0] !== organization + "@" + sdk) {
    throw new Error("Unexpected organization resolution");
  }
  if (e.Option.isNone(maybePlatform) || maybePlatform.value[0] !== platform + "@6.13.1") {
    throw new Error("Unexpected workflow platform resolution");
  }
}

async function install(folder: string, mode: "--lockfile-only" | "--frozen-lockfile"): Promise<void> {
  const config = join(folder, "bunfig.toml");
  const child = Bun.spawn([process.execPath, "install", mode, "--ignore-scripts", "--registry=" + registry, "--config=" + config], {
    cwd: folder,
    env: { PATH: "/usr/bin:/bin", HOME: folder, XDG_CONFIG_HOME: folder, BUN_INSTALL_CACHE_DIR: join(folder, "cache") },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
  try {
    if ((await child.exited) !== 0) throw new Error("Bun install failed in " + mode);
  } finally {
    clearTimeout(timer);
  }
}

async function prepare(folder: string): Promise<void> {
  const manifest = candidateManifest(await readFile("package.json", "utf8"));
  const baseLock = await readFile("bun.lock", "utf8");
  requireBlob(baseLock, "793cd90e79cd607326cad779f9ad5c020d8151fe");
  checkLock(baseLock, "0.104.0");
  const manifestPath = join(folder, "package.json");
  const lockPath = join(folder, "bun.lock");
  await writeFile(manifestPath, manifest);
  await writeFile(lockPath, baseLock);
  await writeFile(join(folder, "bunfig.toml"), "");
  await install(folder, "--lockfile-only");
  const lock = await readFile(lockPath, "utf8");
  checkLock(lock, "0.107.1");
  if ((await readFile(manifestPath, "utf8")) !== manifest) throw new Error("Resolution changed package.json");
  await install(folder, "--frozen-lockfile");
  if ((await readFile(manifestPath, "utf8")) !== manifest || (await readFile(lockPath, "utf8")) !== lock) throw new Error("Frozen install changed its inputs");
  const output = join("dist", "cli-75-lock-rehearsal");
  await mkdir(output);
  await writeFile(join(output, "package.json"), manifest);
  await writeFile(join(output, "bun.lock"), lock);
  console.log("CLI #75 verified organization 0.107.1 and platform 6.13.1. Frozen install preserved package.json and bun.lock.");
}

if (import.meta.main && e.Option.isSome(e.Schema.decodeUnknownOption(rehearsal)(process.env))) {
  await e.Effect.runPromise(
    e.Effect.acquireUseRelease(
      e.Effect.tryPromise(() => mkdtemp(join(tmpdir(), "cli-75-"))),
      (folder) => e.Effect.tryPromise(() => prepare(folder)),
      (folder) => e.Effect.promise(() => rm(folder, { recursive: true, force: true })),
    ),
  );
}
