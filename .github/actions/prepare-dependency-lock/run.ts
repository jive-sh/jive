import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { preparationArtifacts, preparationSourceFiles } from "./preparation-artifacts.js"

const registry = "https://registry.npmjs.org"
const lockLimit = 700_000

function registryLock(text: string): void {
  const lock = Bun.JSONC.parse(text) as { packages?: Record<string, unknown> }
  if (lock.packages === undefined || Object.values(lock.packages).some((entry) => !Array.isArray(entry) ||
    typeof entry[0] !== "string" || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/i.test(entry[0]) ||
    (entry[1] !== "" && (typeof entry[1] !== "string" || !entry[1].startsWith(registry + "/"))))) {
    throw new Error("Expected a registry-only Bun lockfile")
  }
}

async function regular(path: string, limit: number): Promise<string> {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > limit) throw new Error("Expected a bounded regular input file")
  return new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path))
}

export async function prepare(root: string, input: { package: string; version: string; expectedHead: string }) {
  if (input.package.length > 214 || !/^jive-(?:connector|agentic-workflow)-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.package) ||
      input.version.length > 128 || !/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(input.version) ||
      !/^[0-9a-f]{40}$/.test(input.expectedHead)) throw new Error("Invalid preparation inputs")
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root })
  if (head.exitCode !== 0 || head.stdout.toString().trim() !== input.expectedHead) throw new Error("The dispatched head moved")
  for (const file of [".npmrc", "bunfig.toml", "bun.lockb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml"]) {
    const exists = await lstat(join(root, file)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return false
    })
    if (exists) throw new Error("Unsupported install configuration")
  }
  const text = await regular(join(root, "package.json"), 100_000)
  const base = await regular(join(root, "bun.lock"), lockLimit)
  registryLock(base)
  const manifest = JSON.parse(text)
  if (["workspaces", "patchedDependencies", "overrides", "resolutions", "catalog", "catalogs"].some((key) => Object.hasOwn(manifest, key))) {
    throw new Error("Unsupported project layout")
  }
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    if (Object.values(manifest[field] ?? {}).some((range) => typeof range !== "string" ||
      !/^(?:latest|[\d.xX*~^<>=|+ -]+(?:-[0-9A-Za-z.-]+)?)$/.test(range))) {
      throw new Error("Expected registry versions in the organization manifest")
    }
  }
  // The files the organization's server reads and edits for this package's kind, so both write the same edits.
  const files: Record<string, string> = {}
  for (const path of preparationSourceFiles(input.package)) {
    files[path] = path === "package.json" ? text : await regular(join(root, path), 100_000)
  }
  const registryResponse = await fetch(`${registry}/${encodeURIComponent(input.package)}/${encodeURIComponent(input.version)}`, {
    redirect: "error", signal: AbortSignal.timeout(10_000),
  })
  if (!registryResponse.ok) throw new Error("The pinned package could not be read")
  // npm's document of the pinned version: its manifest's `jive` block says how a connector is installed, and its
  // `exports` whether a workflow package publishes its workflows' names.
  const published = await registryResponse.json() as { name?: string; version?: string; dependencies?: Record<string, string>; jive?: unknown; exports?: unknown }
  if (published.name !== input.package || published.version !== input.version) throw new Error("The registry returned another package or version")
  const artifacts = preparationArtifacts(files, {
    name: input.package, version: input.version, dependencies: published.dependencies ?? {}, jive: published.jive, exports: published.exports,
  })
  const { manifest: pinned, config: editedConfig } = artifacts
  const artifactBytes = Buffer.byteLength(pinned) + Object.values(editedConfig).reduce((count, text) => count + Buffer.byteLength(text as string), 0)
  if (artifactBytes > 100_000) throw new Error("Prepared manifest and config exceed the result limit")
  const folder = await mkdtemp(join(tmpdir(), "jive-bun-lock-"))
  try {
    const config = join(folder, "bunfig.toml")
    await Promise.all([
      writeFile(join(folder, "package.json"), pinned),
      writeFile(join(folder, "bun.lock"), base),
      writeFile(config, ""),
    ])
    const env = { PATH: "/usr/bin:/bin", HOME: folder, XDG_CONFIG_HOME: folder, BUN_INSTALL_CACHE_DIR: join(folder, "cache") }
    const install = async (mode: string) => {
      const child = Bun.spawn([process.execPath, "install", mode, "--ignore-scripts", `--registry=${registry}`, `--config=${config}`], {
        cwd: folder, env, stdin: "ignore", stdout: "ignore", stderr: "ignore",
      })
      const timer = setTimeout(() => child.kill("SIGKILL"), 75_000)
      try {
        if (await child.exited !== 0) throw new Error(`Bun preparation failed in ${mode}`)
      } finally {
        clearTimeout(timer)
      }
    }
    await install("--lockfile-only")
    const lockfile = await regular(join(folder, "bun.lock"), lockLimit)
    registryLock(lockfile)
    await install("--frozen-lockfile")
    if (await regular(join(folder, "bun.lock"), lockLimit) !== lockfile ||
        await regular(join(folder, "package.json"), 100_000) !== pinned) throw new Error("Frozen install changed its inputs")
    const digest = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
    if (artifactBytes + Buffer.byteLength(lockfile) > 740_000) throw new Error("Prepared files exceed the commit limit")
    return { ...input, ...artifacts, manifestSha256: digest(pinned), baseLockSha256: digest(base), lockfile }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

async function idToken(audience: string): Promise<string> {
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL ?? "")
  if (url.protocol !== "https:") throw new Error("Expected GitHub's HTTPS token endpoint")
  url.searchParams.set("audience", audience)
  const response = await fetch(url, { headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    redirect: "error", signal: AbortSignal.timeout(10_000) })
  const data = await response.json() as { value?: string }
  if (!response.ok || typeof data.value !== "string") throw new Error("GitHub did not issue a job token")
  return data.value
}

if (import.meta.main) {
  const root = process.cwd()
  const result = await prepare(root, { package: process.env.ADD_PACKAGE ?? "", version: process.env.ADD_VERSION ?? "",
    expectedHead: process.env.ADD_EXPECTED_HEAD ?? "" })
  const manifest = JSON.parse(await regular(join(root, "package.json"), 100_000))
  const organization = manifest.jive?.organization?.name
  if (typeof organization !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(organization)) throw new Error("Invalid organization name")
  const directory = await fetch("https://api.jive.sh/api/query", { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${await idToken("https://api.jive.sh")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "organizationBuildPlan:authenticatedUrl", format: "json", args: [{ name: organization }] }) })
  const entry = await directory.json() as { status?: string; value?: string }
  if (!directory.ok || entry.status !== "success" || typeof entry.value !== "string") throw new Error("Organization server lookup failed")
  const target = new URL(entry.value)
  if (target.protocol !== "https:" || !target.hostname.endsWith(".convex.cloud") || target.username || target.password ||
      target.port || target.pathname !== "/" || target.search || target.hash) throw new Error("Expected a managed organization server")
  target.hostname = target.hostname.replace(/\.convex\.cloud$/, ".convex.site")
  target.pathname = "/ci/dependencies/lock"
  const token = await idToken(`jive-organization:${organization}`)
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await fetch(target, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(result) })
    const answer = await response.json() as { status?: string }
    if (response.ok && answer.status === "accepted") break
    if (answer.status !== "unbound" || attempt === 7) throw new Error("Organization server refused the prepared lock")
    await Bun.sleep(1500)
  }
}
