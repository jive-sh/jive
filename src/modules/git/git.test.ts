import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { currentEnvironment, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { BunImpl } from "@/modules/bun/impl";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import type { ShellCommand } from "@/modules/command-echo/shell-command";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { creationMarker, type FirstCommitRequest } from "./first-commit";
import { repoOfGitHubRemote } from "./github-remote";
import { GitImpl } from "./impl";
import type { IGit } from "./interface";

/** What jive reads from real repositories in a scratch folder, and the git commands it would run against GitHub, which are only recorded. */

setDefaultTimeout(30_000);
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jg-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const root = path.join(scratch, "workspace");
beforeEach(() => {
  for (const list of [echoed, ran]) list.length = 0;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  git(root, "init", "-q");
});

function git(directory: string, ...args: ReadonlyArray<string>): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
    { cwd: directory, env: currentEnvironment(), stdout: "pipe", stderr: "pipe" },
  );
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

const echoed = e.Array.empty<ShellCommand>();
const ran = e.Array.empty<{ readonly args: ReadonlyArray<string>; readonly directory: string }>();
const layerOn = (platform: ReturnType<typeof OSPlatformImpl.mockLayer>) =>
  e.pipe(
    GitImpl.Layer,
    e.Layer.provide(
      ToolStateImpl.mockLayer({
        *assertInWorkspace() {
          return { workspaceRoot: root };
        },
      }),
    ),
    e.Layer.provide(BunImpl.Layer),
    e.Layer.provide(
      CommandEchoImpl.mockLayer({
        *show(command) {
          echoed.push(command);
        },
      }),
    ),
    e.Layer.provide(platform),
    e.Layer.provide(BunServices.layer),
  );
const host = e.Effect.runSync(
  e.pipe(
    e.Effect.gen(function* () {
      return yield* OSPlatform;
    }),
    e.Effect.provide(OSPlatformImpl.Layer),
  ),
);
const installed = {
  *getCurrentDirectory() {
    return root;
  },
  *getExecutablePath() {
    return "/opt/a b/bin/jive";
  },
};
/** Git as it is. */
const real = layerOn(
  OSPlatformImpl.mockLayer({
    ...installed,
    *spawnProcess(input) {
      return yield* host.spawnProcess(input);
    },
  }),
);
/** Git that runs nothing: each command is recorded, and answers with nothing. */
const recorded = layerOn(
  OSPlatformImpl.mockLayer({
    ...installed,
    *spawnProcess({ args, maybeCwd }) {
      ran.push({ args, directory: e.Option.getOrElse(maybeCwd, () => "none") });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  }),
);
const use = <A, E>(ask: (git: IGit) => EffectGen<A, E>, layer = real) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* ask(yield* modules.git);
      }),
      e.Effect.provide(layer),
    ),
  );

describe("a package's first signed commit", () => {
  const repo = new RepoIdentifier("acme", "widget");
  const packageName = "@tools/local";
  const relativePath = `packages/${packageName}`;
  const directory = path.join(root, relativePath);
  const creationFile = path.join(root, ".git", "jive-created-packages");
  const key = `package.${packageName}.repository`;
  const selection = {
    organization: "team",
    organizationUuid: "00000000-0000-4000-8000-000000000001",
    owner: repo.org,
    repository: repo.repo,
    branch: "publish/first",
    visibility: "private",
  } satisfies Omit<FirstCommitRequest, "packageName">;
  const publicVisibility = { visibility: "public" } satisfies Pick<FirstCommitRequest, "visibility">;
  const ids = { ownerId: "31", repositoryId: "27" };
  const request = { packageName, ...selection };
  const target = { ...selection, ...ids };
  const setup = { repo, packageName, branch: selection.branch, visibility: selection.visibility };
  const record = (generation: string) => use((service) => service.recordCreatedPackage({ workspaceRoot: root, repo, packageName, generation }));
  const complete = (generation: string) =>
    use((service) => service.repositorySetup({ workspaceRoot: root, selection: setup, maybeGeneration: e.Option.some(generation) }));
  const retry = (input: Parameters<IGit["repositorySetup"]>[0]["selection"] = setup) =>
    use((service) => service.repositorySetup({ workspaceRoot: root, selection: input, maybeGeneration: e.Option.none() }));
  let generation: string;
  const create = async () => {
    generation = crypto.randomUUID();
    mkdirSync(path.join(directory, creationMarker(generation)));
    await record(generation);
    return complete(generation);
  };
  const intent = () => use((service) => service.firstCommitIntent(request));
  const pin = async () => {
    const initial = await intent();
    return use((service) => service.pinFirstCommit({ intent: initial, ...ids }));
  };
  const plan = () => use((service) => service.firstCommitFor(target));
  const snapshot = () => ({
    creation: readFileSync(creationFile),
    index: git(root, "ls-files", "--stage"),
    edits: readFileSync(path.join(directory, "local.bin")),
    config: readFileSync(path.join(root, ".git", "config")),
  });

  // A synthetic header exercises local object validation only. No key or signature verification runs here.
  function commitObject({ message, maybeParent, signed }: { message: string; maybeParent: e.Option.Option<string>; signed: boolean }) {
    const identity = "Test <test@example.com> 1700000000 +0000";
    const headers = [
      `tree ${git(root, "write-tree")}`,
      ...(e.Option.isSome(maybeParent) ? [`parent ${maybeParent.value}`] : []),
      `author ${identity}`,
      `committer ${identity}`,
      ...(signed ? ["gpgsig -----BEGIN SSH SIGNATURE-----", " Zml4dHVyZQ==", " -----END SSH SIGNATURE-----"] : []),
    ];
    const file = path.join(root, ".git", "fixture-commit");
    writeFileSync(file, `${headers.join("\n")}\n\n${message}\n`);
    return git(root, "hash-object", "-w", "-t", "commit", file);
  }
  const signedRootObject = (message: string) => commitObject({ message, maybeParent: e.Option.none(), signed: true });

  beforeEach(async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: packageName }));
    writeFileSync(path.join(directory, "local.bin"), Buffer.from([0, 1, 255]));
    await create();
  });

  const bind = async () => {
    const original = await pin();
    expect(original.maybeSignedRoot).toEqual(e.Option.none());
    const signedRoot = signedRootObject("first");
    await use((service) => service.recordSignedRoot({ plan: original, signedRoot }));
    return { original, signedRoot, verified: { target, verifiedRoot: signedRoot, identity: original.creation.identity } };
  };

  const pinned = () => git(root, "for-each-ref", "--format=%(refname)", "refs/jive/first-commits");

  const bindTree = async () => {
    const file = path.join(root, "first.txt");
    writeFileSync(file, "original payload");
    git(root, "add", "first.txt");
    const tree = git(root, "write-tree");
    const blob = git(root, "rev-parse", ":first.txt");
    const bound = await bind();
    git(root, "rm", "--cached", "first.txt");
    writeFileSync(file, "later uncommitted changes");
    return { ...bound, blob, tree, file };
  };

  test("signs one isolated root and pushes only that object over the organization's SSH transport", async () => {
    const publicKeyFile = path.join(scratch, ".jive", "ssh", "orgs", "team.pub");
    const settings = {
      organizationKey: { organization: "team", publicKey: "ssh-ed25519 AAAA jive.sh", publicKeyFile },
      gitIdentity: { name: "Ada", email: "ada@example.com" },
    };
    const signedRoot = signedRootObject("initial");
    const emptyTree = git(root, "rev-parse", `${signedRoot}^{tree}`);
    writeFileSync(path.join(root, "unrelated.txt"), "private workspace edit");
    git(root, "add", "--", "unrelated.txt");
    const before = snapshot();
    const signs: Array<ReadonlyArray<string>> = [];
    const pushes: Array<ReadonlyArray<string>> = [];
    const transport = layerOn(
      OSPlatformImpl.mockLayer({
        ...installed,
        *spawnProcess(input) {
          if (input.args.includes("commit-tree")) {
            signs.push(input.args);
            return { exitCode: 0, stdout: signedRoot + "\n", stderr: "" };
          }
          if (input.args.includes("push")) {
            pushes.push(input.args);
            return { exitCode: 1, stdout: "", stderr: "lost acknowledgement" };
          }
          return yield* host.spawnProcess(input);
        },
      }),
    );
    const original = await pin();
    const other = { ...settings, organizationKey: { ...settings.organizationKey, organization: "other" } };
    await expect(use((service) => service.signInitialCommit(original, other), transport)).rejects.toThrow();
    await expect(use((service) => service.pushInitialCommit(original), transport)).rejects.toThrow();
    expect(await use((service) => service.signInitialCommit(original, settings), transport)).toBe(signedRoot);
    const pinned = await plan();
    await expect(use((service) => service.pushInitialCommit(pinned), transport)).rejects.toThrow();
    const retry = await plan();
    expect(await use((service) => service.signInitialCommit(retry, settings), transport)).toBe(signedRoot);
    expect(signs).toHaveLength(1);
    const sign = e.Option.getOrThrow(e.Array.head(signs));
    expect(sign).toEqual(expect.arrayContaining(["commit-tree", emptyTree, "-S", "gpg.format=ssh", `user.signingKey=${publicKeyFile}`]));
    expect(sign).toContain("gpg.ssh.program=/opt/a b/bin/jive-ssh-sign");
    expect(sign).not.toContain("-p");
    expect(pushes).toHaveLength(1);
    const push = e.Option.getOrThrow(e.Array.head(pushes));
    expect(push).toContain("core.sshCommand='/opt/a b/bin/jive' org team ssh");
    expect(push.slice(-5)).toEqual([
      "push",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "https://github.com/acme/widget",
      `${signedRoot}:refs/heads/publish/first`,
    ]);
    const after = snapshot();
    expect(after.index).toBe(before.index);
    expect(after.config).toEqual(before.config);
    expect(after.edits).toEqual(before.edits);
  });

  const cloneDefaults = { branch: target.branch, interrupt: false, maybeFailCleanup: e.Option.none<"config" | "pin">() };
  const localClone = ({ branch, interrupt, maybeFailCleanup } = cloneDefaults) =>
    layerOn(
      OSPlatformImpl.mockLayer({
        ...installed,
        *spawnProcess(input) {
          if (input.args.includes("clone")) {
            const destination = e.Option.getOrThrow(e.Array.last(input.args));
            git(root, "clone", "-q", "--branch", branch, root, destination);
            git(destination, "remote", "set-url", "origin", "https://github.com/acme/widget");
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (interrupt && input.args.includes("update-index") && input.args.some((arg) => arg.startsWith("160000,"))) {
            return { exitCode: 1, stdout: "", stderr: "interrupted registration" };
          }
          if (
            (e.Option.contains(maybeFailCleanup, "config") && input.args.includes("--unset") && input.args.includes("jive.pendingAdoption")) ||
            (e.Option.contains(maybeFailCleanup, "pin") && input.args.includes("update-ref") && input.args.includes("-d"))
          ) {
            return { exitCode: 1, stdout: "", stderr: "cleanup stopped" };
          }
          return yield* host.spawnProcess(input);
        },
      }),
    );

  test("the original commit, tree and blob survive immediate pruning with no branch, index or reflog retaining them", async () => {
    const { signedRoot, tree, blob, file } = await bindTree();
    const ref = pinned();
    expect(ref).toMatch(/^refs\/jive\/first-commits\/[a-f0-9]{64}\/[a-f0-9]{64}$/);
    expect(git(root, "rev-parse", "--verify", ref)).toBe(signedRoot);
    expect(git(root, "ls-files")).toBe("");
    git(root, "reflog", "expire", "--expire=now", "--all");
    git(root, "gc", "--prune=now");
    expect((await plan()).maybeSignedRoot).toEqual(e.Option.some(signedRoot));
    expect(git(root, "rev-parse", `${signedRoot}^{tree}`)).toBe(tree);
    expect(git(root, "rev-parse", `${signedRoot}:first.txt`)).toBe(blob);
    expect(git(root, "cat-file", "blob", blob)).toBe("original payload");
    expect(readFileSync(file, "utf8")).toBe("later uncommitted changes");
    expect(git(root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags")).toBe("");
  });

  test.each([{ kind: "commit" }, { kind: "tree" }, { kind: "blob" }])(
    "a missing $kind prevents retry and adoption before cloning",
    async ({ kind }) => {
      const { signedRoot, tree, blob, verified } = await bindTree();
      const ref = pinned();
      const oid = kind === "commit" ? signedRoot : kind === "tree" ? tree : blob;
      const before = snapshot();
      rmSync(path.join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2)));
      await expect(plan()).rejects.toThrow();
      await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.some(verified)), localClone())).rejects.toThrow();
      expect(echoed).toEqual([]);
      expect(git(root, "rev-parse", "--verify", ref)).toBe(signedRoot);
      expect(snapshot()).toEqual(before);
    },
  );

  test.each([{ change: "missing" }, { change: "retargeted" }, { change: "symbolic" }])(
    "a $change pin is never repaired by overwriting another reference",
    async ({ change }) => {
      const { original, signedRoot, verified } = await bind();
      const ref = pinned();
      const user = "refs/heads/keep";
      git(root, "update-ref", user, signedRoot);
      if (change === "missing") git(root, "update-ref", "-d", ref, signedRoot);
      if (change === "retargeted") git(root, "update-ref", ref, signedRootObject("other"), signedRoot);
      if (change === "symbolic") git(root, "symbolic-ref", ref, user);
      const refs = () => git(root, "for-each-ref", "--format=%(refname) %(objectname) %(symref)");
      const before = { ...snapshot(), refs: refs() };
      await expect(plan()).rejects.toThrow();
      await expect(use((service) => service.recordSignedRoot({ plan: original, signedRoot }))).rejects.toThrow();
      await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.some(verified)), localClone())).rejects.toThrow();
      expect(echoed).toEqual([]);
      expect({ ...snapshot(), refs: refs() }).toEqual(before);
    },
  );

  test("only an explicit retry restores an exact retained root after the record rename was interrupted", async () => {
    await pin();
    const unsigned = readFileSync(creationFile);
    const { original, signedRoot } = await bind();
    const ref = pinned();
    const journal = readFileSync(creationFile);
    writeFileSync(creationFile, unsigned);
    const before = snapshot();
    const replacement = signedRootObject("replacement");
    await expect(plan()).rejects.toThrow();
    await expect(create()).rejects.toThrow();
    await expect(use((service) => service.recordSignedRoot({ plan: original, signedRoot: replacement }))).rejects.toThrow();
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(git(root, "rev-parse", ref)).toBe(signedRoot);
    await expect(retry({ ...setup, branch: "elsewhere" })).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(await retry()).toBe(original.creation.identity);
    expect(readFileSync(creationFile)).toEqual(journal);
    expect(pinned()).toBe(ref);
    expect((await plan()).maybeSignedRoot).toEqual(e.Option.some(signedRoot));
    expect(await retry()).toBe(original.creation.identity);
    expect((await intent()).maybePlan).toEqual(e.Option.some({ ...original, maybeSignedRoot: e.Option.some(signedRoot) }));
  });

  test.each(["extra", "retargeted", "symbolic", "different target", "nonempty"])(
    "retry preserves the unsigned record and rejects a %s retained root",
    async (problem) => {
      await pin();
      const unsigned = readFileSync(creationFile);
      if (problem === "nonempty") {
        writeFileSync(path.join(root, "unexpected"), "do not publish");
        git(root, "add", "unexpected");
      }
      const { signedRoot } = await bind();
      const ref = pinned();
      writeFileSync(creationFile, unsigned);
      if (problem === "extra") git(root, "update-ref", ref + "1", signedRoot);
      if (problem === "retargeted") git(root, "update-ref", ref, signedRootObject("other"), signedRoot);
      if (problem === "symbolic") {
        git(root, "update-ref", "refs/heads/other", signedRoot);
        git(root, "symbolic-ref", ref, "refs/heads/other");
      }
      if (problem === "different target") {
        const value = git(root, "config", "--file", creationFile, "--get", key);
        const changed = value.replace('"repositoryId":"27"', '"repositoryId":"28"');
        expect(changed).not.toBe(value);
        git(root, "config", "--file", creationFile, key, changed);
      }
      const before = snapshot();
      const refs = pinned();
      await expect(retry()).rejects.toThrow();
      expect(snapshot()).toEqual(before);
      expect(pinned()).toBe(refs);
    },
  );

  test("a retry before pinning requires the exact completed settings and the same package", async () => {
    const original = await intent();
    const before = snapshot();
    expect(await retry()).toBe(original.creation.identity);
    for (const change of [
      { branch: "other" },
      publicVisibility,
      { packageName: "other" },
      { repo: new RepoIdentifier("other", repo.repo) },
      { repo: new RepoIdentifier(repo.org, "other") },
    ]) {
      await expect(retry({ ...setup, ...change })).rejects.toThrow();
    }
    await expect(use((service) => service.firstCommitIntent({ ...request, branch: "other" }))).rejects.toThrow();
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
    expect(echoed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("a stale hook or preparation cannot approve a new creation even with identical filesystem IDs", async () => {
    const stale = await intent();
    const old = generation;
    const next = crypto.randomUUID();
    mkdirSync(path.join(directory, creationMarker(next)));
    await record(next);
    const before = snapshot();
    await expect(retry()).rejects.toThrow();
    await expect(intent()).rejects.toThrow();
    await expect(complete(old)).rejects.toThrow();
    await expect(use((service) => service.pinFirstCommit({ intent: stale, ...ids }))).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    const current = await complete(next);
    expect(current).not.toBe(stale.creation.identity);
    await expect(use((service) => service.pinFirstCommit({ intent: stale, ...ids }))).rejects.toThrow();
    expect(await retry()).toBe(current);
  });

  test("an interruption before publication leaves an ordinary creation with no retry permission", async () => {
    const next = crypto.randomUUID();
    mkdirSync(path.join(directory, creationMarker(next)));
    await record(next);
    const before = snapshot();
    const lock = `${creationFile}.lock`;
    writeFileSync(lock, "another writer");
    await expect(complete(next)).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    rmSync(lock);
    await expect(retry()).rejects.toThrow();
    await expect(intent()).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  test("a nonempty creation marker stops setup and preserves the contents", async () => {
    const file = path.join(directory, creationMarker(generation), "keep.txt");
    writeFileSync(file, "user data");
    const before = snapshot();
    await expect(retry()).rejects.toThrow();
    await expect(intent()).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe("user data");
  });

  test("a missing or linked marker blocks retry even when the directory metadata still matches", async () => {
    const marker = path.join(directory, creationMarker(generation));
    const saved = path.join(root, "displaced");
    renameSync(marker, saved);
    await expect(retry()).rejects.toThrow();
    await expect(intent()).rejects.toThrow();
    symlinkSync(saved, marker);
    await expect(retry()).rejects.toThrow();
    await expect(intent()).rejects.toThrow();
  });

  test("a legacy creation still admits ordinary adoption but never first-commit setup", async () => {
    const value = git(root, "config", "--file", creationFile, "--get", key);
    git(root, "config", "--file", creationFile, key, value.slice(0, value.indexOf(" ")));
    await expect(retry()).rejects.toThrow();
    await expect(intent()).rejects.toThrow();
    const readme = path.join(root, "README.md");
    writeFileSync(readme, "starter");
    git(root, "add", "README.md");
    git(root, "commit", "--no-gpg-sign", "-qm", "starter");
    const branch = git(root, "symbolic-ref", "--short", "HEAD");
    const loaded = await use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone({ ...cloneDefaults, branch }));
    expect(loaded.outcome._tag).toBe("Adopted");
  });

  test("a creation yields no new IDs until preparation, and no signer may bypass pinning", async () => {
    const before = snapshot();
    const initial = await intent();
    expect(initial.maybePlan).toEqual(e.Option.none());
    await expect(plan()).rejects.toThrow();
    const forged = { creation: initial.creation, target, maybeSignedRoot: e.Option.none<string>() };
    const signedRoot = signedRootObject("premature");
    await expect(use((service) => service.recordSignedRoot({ plan: forged, signedRoot }))).rejects.toThrow();
    for (const bad of [{ ownerId: "0" }, { ownerId: " 31" }, { repositoryId: "99999999999999999" }, { repositoryId: "x" }]) {
      await expect(use((service) => service.pinFirstCommit({ intent: initial, ...ids, ...bad }))).rejects.toThrow();
    }
    expect(snapshot()).toEqual(before);
  });

  test("pinning survives an interruption before signing and prevents ordinary or falsely verified registration", async () => {
    const pinned = await pin();
    const before = snapshot();
    expect(pinned.target).toEqual(target);
    expect(pinned.maybeSignedRoot).toEqual(e.Option.none());
    expect((await intent()).maybePlan).toEqual(e.Option.some(pinned));
    expect(await pin()).toEqual(pinned);
    await expect(create()).rejects.toThrow();
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
    const maybeEvidence = e.Option.some({ target, verifiedRoot: "a".repeat(40), identity: pinned.creation.identity });
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, maybeEvidence), localClone())).rejects.toThrow();
    expect(echoed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("a delayed preparation response cannot swap either ID, the package or the requested scope", async () => {
    const stale = await intent();
    await pin();
    const before = snapshot();
    for (const changed of [{ ownerId: "32" }, { repositoryId: "28" }]) {
      await expect(use((service) => service.pinFirstCommit({ intent: stale, ...ids, ...changed }))).rejects.toThrow();
    }
    for (const change of [
      { packageName: "different" },
      { organization: "other" },
      { organizationUuid: "00000000-0000-4000-8000-000000000002" },
      { owner: "another" },
      { repository: "another" },
      { branch: "other" },
      publicVisibility,
    ]) {
      const changed = { ...request, ...change };
      await expect(use((service) => service.firstCommitIntent(changed))).rejects.toThrow();
      await expect(use((service) => service.pinFirstCommit({ intent: { ...stale, request: changed }, ...ids }))).rejects.toThrow();
    }
    expect(snapshot()).toEqual(before);
  });

  test("a package replaced during preparation cannot receive the old response", async () => {
    const stale = await intent();
    renameSync(directory, path.join(root, "original"));
    mkdirSync(directory);
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: packageName }));
    await create();
    const replacement = readFileSync(creationFile);
    await expect(use((service) => service.pinFirstCommit({ intent: stale, ...ids }))).rejects.toThrow();
    expect(readFileSync(creationFile)).toEqual(replacement);
    expect((await intent()).maybePlan).toEqual(e.Option.none());
  });

  test("a fresh invocation reuses the exact root after a lost response and cannot replace it", async () => {
    const stale = await intent();
    const { original, signedRoot } = await bind();
    const before = snapshot();
    const signed = { ...original, maybeSignedRoot: e.Option.some(signedRoot) };
    expect(await plan()).toEqual(signed);
    expect((await intent()).maybePlan).toEqual(e.Option.some(signed));
    expect(await use((service) => service.pinFirstCommit({ intent: stale, ...ids }))).toEqual(signed);
    await use((service) => service.recordSignedRoot({ plan: original, signedRoot }));
    const other = signedRootObject("different");
    await expect(use((service) => service.recordSignedRoot({ plan: original, signedRoot: other }))).rejects.toThrow();
    await expect(create()).rejects.toThrow();
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
    expect(echoed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test.each([
    { field: "organization", change: { organization: "another" } },
    { field: "organization UUID", change: { organizationUuid: "00000000-0000-4000-8000-000000000002" } },
    { field: "owner", change: { owner: "other" } },
    { field: "repository", change: { repository: "other" } },
    { field: "owner ID", change: { ownerId: "32" } },
    { field: "repository ID", change: { repositoryId: "28" } },
    { field: "branch", change: { branch: "other" } },
    { field: "visibility", change: publicVisibility },
  ])("a changed $field prevents both retry and registration", async ({ change }) => {
    const { verified } = await bind();
    const before = snapshot();
    const changed = { ...target, ...change };
    await expect(use((service) => service.firstCommitFor(changed))).rejects.toThrow();
    const maybeEvidence = e.Option.some({ ...verified, target: changed });
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, maybeEvidence), localClone())).rejects.toThrow();
    expect(echoed).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  test("an unsigned commit, a non-root, an abbreviation and a missing object cannot start a retry", async () => {
    const original = await pin();
    const unsigned = commitObject({ message: "gpgsig -----BEGIN SSH SIGNATURE-----", maybeParent: e.Option.none(), signed: false });
    const child = commitObject({ message: "child", maybeParent: e.Option.some(unsigned), signed: true });
    const before = snapshot();
    for (const signedRoot of [unsigned, child, child.slice(0, 12), "f".repeat(40), "a".repeat(64)]) {
      await expect(use((service) => service.recordSignedRoot({ plan: original, signedRoot }))).rejects.toThrow();
      expect(snapshot()).toEqual(before);
    }
    expect((await plan()).maybeSignedRoot).toEqual(e.Option.none());
  });

  test.each([{ published: false }, { published: true }])(
    "a killed writer leaves one authoritative record (published: $published)",
    async ({ published }) => {
      const original = await pin();
      const signedRoot = signedRootObject("first");
      const persist = () => use((service) => service.recordSignedRoot({ plan: original, signedRoot }));
      if (published) await persist();
      const before = snapshot();
      const lock = `${creationFile}.lock`;
      const abandoned = mkdtempSync(path.join(root, ".git", "jive-records-"));
      writeFileSync(path.join(abandoned, "records"), "not a config");
      writeFileSync(path.join(abandoned, "records.lock"), "incomplete");

      // Match the writer's lock-only transaction on either side of the record rename.
      const script = `
        import { Database } from "bun:sqlite";
        import { linkSync } from "node:fs";
        const file = ${JSON.stringify(creationFile)};
        const db = new Database(file + ".writer.sqlite");
        db.run("PRAGMA busy_timeout = 0");
        db.run("PRAGMA journal_mode = MEMORY");
        db.run("BEGIN EXCLUSIVE");
        linkSync(file + ".reservation", file + ".lock");
        process.stdout.write("ready");
        await Bun.sleep(20_000);
        db.close();
      `;
      const writer = Bun.spawn([process.execPath, "-e", script], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
      try {
        const ready = await writer.stdout.getReader().read();
        expect(ready.done).toBe(false);
        await expect(persist()).rejects.toThrow();
        expect(existsSync(lock)).toBe(true);
        expect(snapshot()).toEqual(before);
      } finally {
        writer.kill("SIGKILL");
        await writer.exited;
      }
      expect(existsSync(lock)).toBe(true);
      const recovered = await plan();
      expect(recovered.maybeSignedRoot).toEqual(published ? e.Option.some(signedRoot) : e.Option.none());
      expect(snapshot()).toEqual(before);
      expect(existsSync(lock)).toBe(false);
      await persist();
      expect((await plan()).maybeSignedRoot).toEqual(e.Option.some(signedRoot));
      expect(readFileSync(path.join(abandoned, "records.lock"), "utf8")).toBe("incomplete");
    },
  );

  test("two signers starting from the same plan cannot both publish different roots", async () => {
    const original = await pin();
    const first = signedRootObject("first");
    const second = signedRootObject("second");
    const publish = (signedRoot: string) => use((service) => service.recordSignedRoot({ plan: original, signedRoot }));
    const [left, right] = await Promise.allSettled([publish(first), publish(second)]);
    expect([left.status, right.status].sort()).toEqual(["fulfilled", "rejected"]);
    const winner = left.status === "fulfilled" ? first : second;
    const loser = left.status === "fulfilled" ? second : first;
    expect((await plan()).maybeSignedRoot).toEqual(e.Option.some(winner));
    await expect(publish(loser)).rejects.toThrow();
    await publish(winner);
    expect((await plan()).maybeSignedRoot).toEqual(e.Option.some(winner));
  });

  test("a replacement package or an existing lock cannot take over the plan", async () => {
    const original = await pin();
    const signedRoot = signedRootObject("first");
    const persist = () => use((service) => service.recordSignedRoot({ plan: original, signedRoot }));
    const lock = `${creationFile}.lock`;
    writeFileSync(lock, "another writer");
    await expect(persist()).rejects.toThrow();
    expect(readFileSync(lock, "utf8")).toBe("another writer");
    rmSync(lock);
    renameSync(directory, path.join(root, "original"));
    mkdirSync(directory);
    writeFileSync(path.join(directory, "package.json"), JSON.stringify({ name: packageName }));
    await expect(create()).rejects.toThrow();
    const replacement = readFileSync(creationFile);
    await expect(persist()).rejects.toThrow();
    expect(readFileSync(creationFile)).toEqual(replacement);
  });

  test.each([{ corruption: "invalid" }, { corruption: "copied" }, { corruption: "duplicate" }])(
    "a $corruption record cannot authorize adoption",
    async ({ corruption }) => {
      const { original } = await bind();
      const value = git(root, "config", "--file", creationFile, "--get", key);
      if (corruption === "invalid") git(root, "config", "--file", creationFile, key, `${original.creation.identity}\n{"signedRoot":null}`);
      if (corruption === "copied") git(root, "config", "--file", creationFile, key, value.replace(packageName, "elsewhere"));
      if (corruption === "duplicate") git(root, "config", "--file", creationFile, "--add", key, value);
      const before = snapshot();
      await expect(plan()).rejects.toThrow();
      await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
      expect(echoed).toEqual([]);
      expect(snapshot()).toEqual(before);
    },
  );

  test.each([{ mismatch: "verification" }, { mismatch: "creation" }, { mismatch: "HEAD" }, { mismatch: "branch" }])(
    "a different $mismatch leaves the package and index untouched",
    async ({ mismatch }) => {
      const { signedRoot, verified } = await bind();
      const other = signedRootObject("other root");
      const branch = mismatch === "branch" ? "other" : target.branch;
      git(root, "update-ref", `refs/heads/${branch}`, mismatch === "HEAD" ? other : signedRoot);
      const before = snapshot();
      const maybeEvidence = e.Option.some({
        ...verified,
        verifiedRoot: mismatch === "verification" ? other : signedRoot,
        identity: mismatch === "creation" ? "superseded" : verified.identity,
      });
      const clone = localClone({ ...cloneDefaults, branch });
      await expect(use((service) => service.loadAsSubmodule(repo, target.organization, maybeEvidence), clone)).rejects.toThrow();
      expect(echoed).toHaveLength(mismatch === "verification" || mismatch === "creation" ? 0 : 1);
      expect(existsSync(path.join(directory, ".git"))).toBe(false);
      expect(existsSync(path.join(root, ".gitmodules"))).toBe(false);
      expect(snapshot()).toEqual(before);
    },
  );

  test.each([{ failCleanup: "config" }, { failCleanup: "pin" }] satisfies Array<{ failCleanup: "config" | "pin" }>)(
    "failure clearing $failCleanup after registration still permits ordinary load",
    async ({ failCleanup }) => {
      const { signedRoot, verified } = await bind();
      git(root, "update-ref", `refs/heads/${target.branch}`, signedRoot);
      const clone = localClone({ ...cloneDefaults, maybeFailCleanup: e.Option.some(failCleanup) });
      const result = await use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.some(verified)), clone);
      expect(result.outcome._tag).toBe("Adopted");
      expect(git(directory, "rev-parse", "HEAD")).toBe(signedRoot);
      expect(git(root, "config", "--file", creationFile, "--list")).not.toContain(key);
      expect(pinned() !== "").toBe(failCleanup === "pin");
      expect(git(directory, "config", "--local", "--list").includes("jive.pendingadoption=")).toBe(failCleanup === "config");
      const stale = await use(function* (service) {
        return yield* e.Effect.result(
          e.Effect.gen(() => service.repositorySetup({ workspaceRoot: root, selection: setup, maybeGeneration: e.Option.none() })),
        );
      });
      expect(stale).toEqual(
        e.Result.fail(
          new BadPreconditionsError({
            cause: `acme/widget is already attached at ${relativePath}`,
            fix: "Run jive pkg load acme widget to finish installation and linking",
          }),
        ),
      );
      const reloaded = await use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone());
      expect(reloaded.outcome._tag).toBe("AlreadyLoaded");
      expect(git(directory, "rev-parse", "HEAD")).toBe(signedRoot);
    },
  );

  test("interrupted registration still requires verification and preserves edits on retry", async () => {
    const { signedRoot, verified } = await bind();
    git(root, "update-ref", `refs/heads/${target.branch}`, signedRoot);
    writeFileSync(path.join(root, "other"), "staged");
    git(root, "add", "other");
    writeFileSync(path.join(root, "other"), "unstaged");
    const load = (interrupt: boolean) =>
      use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.some(verified)), localClone({ ...cloneDefaults, interrupt }));
    const ref = pinned();
    await expect(load(true)).rejects.toThrow();
    expect(git(root, "rev-parse", "--verify", ref)).toBe(signedRoot);
    expect(git(directory, "rev-parse", "HEAD")).toBe(signedRoot);
    expect(git(root, "ls-files", "--stage", "--", relativePath)).toBe("");
    expect((await plan()).maybeSignedRoot).toEqual(e.Option.some(signedRoot));
    const edits = Buffer.from([255, 127, 0, 1]);
    writeFileSync(path.join(directory, "local.bin"), edits);
    const before = snapshot();
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
    const saved = `${creationFile}.saved`;
    renameSync(creationFile, saved);
    await expect(use((service) => service.loadAsSubmodule(repo, target.organization, e.Option.none()), localClone())).rejects.toThrow();
    expect(git(root, "ls-files", "--stage", "--", relativePath)).toBe("");
    renameSync(saved, creationFile);
    git(directory, "symbolic-ref", "HEAD", "refs/heads/other");
    git(directory, "update-ref", "HEAD", signedRoot);
    await expect(load(false)).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    git(directory, "symbolic-ref", "HEAD", `refs/heads/${target.branch}`);
    expect((await load(false)).outcome._tag).toBe("Adopted");
    expect(git(root, "ls-files", "--stage", "--", relativePath)).toBe(`160000 ${signedRoot} 0\t${relativePath}`);
    expect(git(root, "show", ":other")).toBe("staged");
    expect(readFileSync(path.join(root, "other"), "utf8")).toBe("unstaged");
    expect(readFileSync(path.join(directory, "local.bin"))).toEqual(edits);
    expect(existsSync(path.join(directory, creationMarker(generation)))).toBe(false);
    expect(git(root, "config", "--file", creationFile, "--list")).not.toContain(key);
    expect(pinned()).toBe("");
    expect(git(root, "rev-parse", `refs/heads/${target.branch}`)).toBe(signedRoot);
    await expect(plan()).rejects.toThrow();
  });
});

const GITMODULES = `[submodule "packages/@acme/widget"]
	path = packages/@acme/widget
	url = https://github.com/acme/widget
[submodule "a.path b"]
	path = packages/other name
	url = git@github.com:zoo/other.git
[submodule "elsewhere"]
	path = packages/elsewhere
	url = https://gitlab.com/acme/elsewhere
[submodule "no-path"]
	url = https://github.com/acme/no-path
[submodule "no-url"]
	path = packages/no-url
[submodule "ssh"]
	path = packages/ssh
	url = ssh://git@github.com/acme/ssh/
`;
const TWICE = `[submodule "twice"]
	path = packages/first
	url = https://github.com/acme/first
	path = packages/twice
	url = https://github.com/acme/twice
`;

describe("the workspace's .gitmodules", () => {
  test("names the GitHub repositories that have a path and a URL, the last of each counting", async () => {
    writeFileSync(path.join(root, ".gitmodules"), GITMODULES + TWICE);
    expect(await use((git) => git.localOrgs())).toEqual(["acme", "zoo"]);
    expect((await use((git) => git.localRepos("acme"))).map(String)).toEqual(["@acme/ssh", "@acme/twice", "@acme/widget"]);
    for (const { repo, submoduleName, relativePath } of [
      { repo: new RepoIdentifier("zoo", "other"), submoduleName: "a.path b", relativePath: "packages/other name" },
      { repo: new RepoIdentifier("acme", "twice"), submoduleName: "twice", relativePath: "packages/twice" },
    ]) {
      const absolutePath = path.join(root, relativePath);
      mkdirSync(path.join(absolutePath, ".git"), { recursive: true });
      expect(await use((git) => git.loadedRepository(repo))).toEqual({ repo, submoduleName, location: { relativePath, absolutePath } });
    }
  });

  test("names one that isn't checked out, which nothing can be done in yet", async () => {
    writeFileSync(path.join(root, ".gitmodules"), GITMODULES);
    const outcome = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.loadedRepository(new RepoIdentifier("acme", "widget"))));
    });
    expect(outcome).toEqual(
      new BadPreconditionsError({
        cause: "@acme/widget is a submodule at packages/@acme/widget, but it isn't checked out",
        fix: "Run `jive init`, which checks out every submodule",
      }),
    );
  });

  test("that isn't there names none", async () => {
    expect(await use((git) => git.localOrgs())).toEqual([]);
    expect(await use((git) => git.useHttpsSubmoduleUrls(root))).toBe(0);
  });

  test("has its GitHub URLs moved to https, and nothing else changed", async () => {
    writeFileSync(path.join(root, ".gitmodules"), GITMODULES);
    expect(await use((git) => git.useHttpsSubmoduleUrls(root))).toBe(2);
    expect(readFileSync(path.join(root, ".gitmodules"), "utf8")).toBe(
      GITMODULES.replace("git@github.com:zoo/other.git", "https://github.com/zoo/other").replace(
        "ssh://git@github.com/acme/ssh/",
        "https://github.com/acme/ssh",
      ),
    );
    expect(await use((git) => git.useHttpsSubmoduleUrls(root))).toBe(0);
  });
});

describe("the GitHub owner of a repository", () => {
  test("uses the repository's own origin, ignoring other remotes and inherited configuration", async () => {
    const config = path.join(scratch, "shared.gitconfig");
    writeFileSync(config, '[remote "origin"]\n\turl = https://github.com/shared/widget\n');
    const maybeOriginal = e.Option.fromUndefinedOr(process.env["GIT_CONFIG_GLOBAL"]);
    process.env["GIT_CONFIG_GLOBAL"] = config;
    try {
      git(root, "config", "--local", "remote.upstream.url", "git@github.com:upstream/widget");
      git(root, "config", "--local", "include.path", config);
      expect(await use((git) => git.gitHostOrganization(root))).toEqual(e.Option.none());
      git(root, "config", "--local", "remote.origin.url", "git@github.com:owner/widget.git");
      expect(await use((git) => git.gitHostOrganization(root))).toEqual(e.Option.some("owner"));
    } finally {
      if (e.Option.isSome(maybeOriginal)) process.env["GIT_CONFIG_GLOBAL"] = maybeOriginal.value;
      else delete process.env["GIT_CONFIG_GLOBAL"];
    }
  });

  test.each([
    { urls: [""] },
    { urls: ["https://gitlab.com/acme/widget"] },
    { urls: ["https://github.com/acme"] },
    { urls: ["https://github.com/owner/name?token=hidden"] },
    { urls: ["git@github.com:one/widget", "git@github.com:two/widget"] },
    { urls: ["git@github.com:one/widget", "git@github.com:one/widget"] },
  ])("refuses invalid or repeated origin URLs $urls", async ({ urls }) => {
    for (const url of urls) git(root, "config", "--local", "--add", "remote.origin.url", url);
    const failure = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.gitHostOrganization(root)));
    });
    expect(failure.cause).toBe(`The origin in ${root} must name one GitHub repository`);
  });

  test("a Git failure cannot look like an empty repository", async () => {
    const failure = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.gitHostOrganization(scratch)));
    });
    expect(failure.cause).toContain("Git could not read the origin");
  });

  test("a repository without an origin gets only the local author identity", async () => {
    const identity = { name: "Ada", email: "ada@example.com" };
    const before = git(root, "config", "--local", "--list");
    await use((git) => git.configureIdentity(root, identity));
    expect(await use((git) => git.localIdentity(root))).toEqual(e.Option.some(identity));
    expect(git(root, "config", "--local", "--list")).toBe(`${before}\nuser.name=Ada\nuser.email=ada@example.com`);
  });
});

describe("the repositories in a workspace", () => {
  const commitIn = (directory: string) => {
    mkdirSync(directory, { recursive: true });
    git(directory, "init", "-q");
    git(directory, "commit", "-q", "--allow-empty", "-m", "first");
  };

  test("are the root, its submodules, and the ones git doesn't track, nearest first", async () => {
    const source = path.join(scratch, "source");
    commitIn(source);
    git(root, "submodule", "add", "-q", source, "packages/sub");
    commitIn(path.join(root, "loose"));
    commitIn(path.join(root, "packages/sub/deep"));
    commitIn(path.join(root, "loose/deeper"));
    git(path.join(root, "loose/deeper"), "config", "--local", "gpg.ssh.program", "/opt/bin/jive-ssh-sign");
    mkdirSync(path.join(root, "plain"));
    writeFileSync(path.join(root, "plain/file"), "");
    const within = (all: ReadonlyArray<string>) => all.map((directory) => path.relative(root, directory));
    expect(within(await use((git) => git.repositoriesUnder(root, { includeUnconfiguredNested: true })))).toEqual([
      "",
      "packages/sub",
      "loose",
      "packages/sub/deep",
      "loose/deeper",
    ]);
    // One jive hasn't set up, and so what is inside it, is left alone.
    expect(within(await use((git) => git.repositoriesUnder(root, { includeUnconfiguredNested: false })))).toEqual(["", "packages/sub"]);
    git(path.join(root, "loose"), "config", "--local", "gpg.ssh.program", "/opt/bin/jive-ssh-sign");
    expect(within(await use((git) => git.repositoriesUnder(root, { includeUnconfiguredNested: false })))).toEqual([
      "",
      "packages/sub",
      "loose",
      "loose/deeper",
    ]);
  });

  test.each([
    { name: "an unsupported Git host", url: "https://gitlab.com/owner/child", owners: [] },
    { name: "an unresolved GitHub owner", url: "https://github.com/owner/child", owners: ["owner"] },
  ])("stops before fetching a missing child with $name", async ({ url, owners }) => {
    const source = path.join(scratch, "missing-source");
    rmSync(source, { recursive: true, force: true });
    commitIn(source);
    git(root, "submodule", "add", "-q", source, "child");
    git(root, "submodule", "deinit", "-f", "child");
    git(root, "config", "-f", ".gitmodules", "submodule.child.url", url);
    const asked = e.Array.empty<string>();
    function* resolve(owner: string): EffectGen<string, BadPreconditionsError> {
      asked.push(owner);
      return yield* new BadPreconditionsError({ cause: "No organization grants access", fix: "Check membership" });
    }
    const failure = await use(function* (git) {
      return yield* e.Effect.flip(e.Effect.gen(() => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }, resolve)));
    });
    expect(failure._tag).toBe("BadPreconditionsError");
    expect(asked).toEqual([...owners]);
    expect(echoed).toEqual([]);
  });

  test("each missing child resolves its own GitHub owner, including under a checked-out submodule", async () => {
    const inner = path.join(scratch, "inner");
    const outer = path.join(scratch, "outer");
    commitIn(inner);
    commitIn(outer);
    git(outer, "submodule", "add", "-q", inner, "nested one");
    git(outer, "config", "-f", ".gitmodules", "submodule.nested one.url", "https://github.com/second-owner/inner");
    git(outer, "add", ".gitmodules");
    git(outer, "commit", "-q", "-m", "second");
    git(root, "submodule", "add", "-q", outer, "here");
    git(root, "submodule", "add", "-q", inner, "gone");
    git(root, "submodule", "deinit", "-f", "gone");
    git(root, "config", "-f", ".gitmodules", "submodule.gone.url", "https://github.com/first-owner/inner");
    const allowed = {
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "protocol.file.allow",
      GIT_CONFIG_VALUE_0: "always",
      GIT_CONFIG_KEY_1: `url.file://${scratch}/.insteadOf`,
      GIT_CONFIG_VALUE_1: "https://github.com/first-owner/",
      GIT_CONFIG_KEY_2: `url.file://${scratch}/.insteadOf`,
      GIT_CONFIG_VALUE_2: "https://github.com/second-owner/",
    };
    const owners = e.Array.empty<string>();
    function* resolve(owner: string): EffectGen<string, BadPreconditionsError> {
      owners.push(owner);
      return owner === "first-owner" ? "acme" : "second";
    }
    const original = currentEnvironment();
    Object.assign(process.env, allowed);
    try {
      expect(await use((git) => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }, resolve))).toEqual({ rewritten: 0, checkedOut: 2 });
      expect(await use((git) => git.checkOutSubmodulesOverHttps(root, { includeUnconfiguredNested: true }, resolve))).toEqual({ rewritten: 0, checkedOut: 0 });
      expect(owners).toEqual(["first-owner", "second-owner"]);
    } finally {
      for (const name of Object.keys(allowed)) {
        const maybeOriginal = e.Record.get(original, name);
        if (e.Option.isSome(maybeOriginal)) process.env[name] = maybeOriginal.value;
        else delete process.env[name];
      }
    }
    expect(git(path.join(root, "here/nested one"), "rev-parse", "HEAD")).toBe(git(inner, "rev-parse", "HEAD"));
    const fetches = echoed.filter((command) => command.arguments.includes("update"));
    expect(fetches).toHaveLength(2);
    for (const { child, organization } of [
      { child: "gone", organization: "acme" },
      { child: "nested one", organization: "second" },
    ]) {
      const fetch = e.Option.getOrThrow(e.Array.findFirst(fetches, (command) => command.arguments.includes(child)));
      expect(fetch.optionLines).toContainEqual(["-c", `core.sshCommand='/opt/a b/bin/jive' org ${organization} ssh`]);
    }
  });
});

test("repository settings retain the selected organization for SSH and signing when the command path has spaces", async () => {
  const publicKeyFile = path.join(scratch, ".jive", "ssh", "orgs", "acme.pub");
  await use((git) =>
    git.configureRepository({
      repository: root,
      settings: {
        organizationKey: { organization: "acme", publicKey: "ssh-ed25519 AAAA jive.sh", publicKeyFile },
        gitIdentity: { name: "Ada", email: "ada@example.com" },
      },
    }),
  );
  expect(git(root, "config", "--local", "--get", "core.sshCommand")).toBe("'/opt/a b/bin/jive' org acme ssh");
  expect(git(root, "config", "--local", "--get", "gpg.ssh.program")).toBe("/opt/a b/bin/jive-ssh-sign");
  expect(git(root, "config", "--local", "--get", "user.signingKey")).toBe(publicKeyFile);
});

test("a clone uses the resolved Jive organization even when it differs from the GitHub owner", async () => {
  await use((git) => git.clone({ repo: new RepoIdentifier("acme", "widget"), directory: path.join(scratch, "elsewhere", "widget") }, "team"), recorded);
  const settings = ["core.sshCommand='/opt/a b/bin/jive' org team ssh", "ssh.variant=ssh", "url.git@github.com:.insteadOf=https://github.com/"];
  const words = ["clone", "https://github.com/acme/widget", path.join(scratch, "elsewhere", "widget")];
  expect(ran).toEqual([{ args: [...settings.flatMap((setting) => ["-c", setting]), ...words], directory: path.join(scratch, "elsewhere") }]);
  expect(echoed).toEqual([
    { program: "git", optionLines: [["-C", path.join(scratch, "elsewhere")], ...settings.map((setting) => ["-c", setting])], arguments: words },
  ]);
});

test.each([
  { url: "https://github.com/acme/widget", names: "@acme/widget" },
  { url: " https://github.com/acme/widget.git/ \n", names: "@acme/widget" },
  { url: "git@github.com:acme/widget.git", names: "@acme/widget" },
  { url: "ssh://git@github.com/acme/wid.get", names: "@acme/wid.get" },
  { url: "https://github.com/acme", names: "none" },
  { url: "https://github.com/../widget", names: "none" },
  { url: "https://github.com/acme/..", names: "none" },
  { url: "git@github.com:bad owner/widget", names: "none" },
  { url: "https://github.com/acme/widget/tree", names: "none" },
  { url: "https://github.com.example/acme/widget", names: "none" },
  { url: "http://github.com/acme/widget", names: "none" },
  { url: "", names: "none" },
])("the GitHub repository $url names", ({ url, names }) => {
  expect(e.Option.match(repoOfGitHubRemote(url), { onNone: () => "none", onSome: String })).toBe(names);
});
