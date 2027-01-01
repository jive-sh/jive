import { Database } from "bun:sqlite";
import * as e from "effect";
import { createHash } from "node:crypto";
import { rmdirSync } from "node:fs";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { SIGNING_COMMAND_NAME, TOOL_NAME, installedCommandPath } from "@/constants";
import { BadArgumentError, BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { PACKAGES_DIRECTORY, isPackageName, packageRelativePath } from "@/modules/tool-state/workspace-layout";
import { shellQuote } from "@/modules/command-echo/shell-command";
import { GITHUB_HTTPS, GITHUB_SSH, githubHttpsUrl, repoOfGitHubRemote } from "./github-remote";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import {
  CommitId,
  creationMarker,
  PackageCreation,
  FirstCommitLookup,
  type FirstCommitTarget,
  OrganizationName,
  PendingFirstCommit,
  sameSelection,
  sameTarget,
  type FirstCommitIntent,
  type FirstCommitPins,
  type FirstCommitPlan,
  type FirstCommitRequest,
  type VerifiedFirstCommit,
} from "./first-commit";
import type { GitIdentity } from "./identity";
import {
  LoadOutcome,
  type IGit,
  type LoadedRepository,
  type LoadedSubmodule,
  type RepositorySettings,
  type ResolveGitHostOrganization,
  type WorkspaceRepositoryScope,
} from "./interface";

/** The line of `git submodule status` for a submodule not checked out: `-` (others have a space, + or U), the commit, then the path to its end. */
const MISSING_SUBMODULE_LINE = /^-[0-9a-f]+ (.+)$/;
/** One line of `git config --get-regexp` over .gitmodules' paths and URLs: the submodule's name, the field, its value. */
const SUBMODULE_FIELD_LINE = /^submodule\.(.+)\.(path|url) (.+)$/;
/** One line of `git config --get-regexp` over .gitmodules' URLs: the key, then the URL. */
const SUBMODULE_URL_LINE = /^(submodule\..+\.url) (.+)$/;
/** Submodules nest at most this deep; a loop past it means a submodule names itself. */
const MAX_SUBMODULE_DEPTH = 16;
const CREATED_PACKAGES = "jive-created-packages";
const ADOPTION_KEY = "jive.pendingAdoption";
type FileInfo = e.FileSystem.File.Info;

interface CreatedPackage {
  readonly packageName: string;
  readonly key: string;
  readonly value: string;
  readonly identity: string;
  readonly maybeCreation: e.Option.Option<PackageCreation>;
  readonly maybeFirstCommit: e.Option.Option<PendingFirstCommit>;
  readonly file: string;
}

const matchesSetup = (maybeCreation: CreatedPackage["maybeCreation"], selection: Pick<FirstCommitRequest, "packageName" | "visibility" | "branch">) =>
  e.Option.exists(
    e.Option.flatMap(maybeCreation, (creation) => creation.maybeSetup),
    (setup) => setup.packageName === selection.packageName && setup.branch === selection.branch && setup.visibility === selection.visibility,
  );

// A digest keeps arbitrary package names, directory identities and branch names out of ref paths.
// A changed creation or canonical record (including both provider IDs) cannot borrow another pin.
const pinNamespace = ({ packageName, identity }: Pick<CreatedPackage, "packageName" | "identity">) =>
  `refs/jive/first-commits/${createHash("sha256").update(packageName).update("\0").update(identity).digest("hex")}`;
const pinRef = (created: Pick<CreatedPackage, "packageName" | "identity" | "value">) =>
  `${pinNamespace(created)}/${createHash("sha256").update(created.value).digest("hex")}`;

interface PackageTarget {
  readonly workspaceRoot: string;
  readonly repo: RepoIdentifier;
  readonly packageName: string;
}
const GITLINK_MODE = "160000";
const validOrganization = e.Schema.is(OrganizationName);

/** One entry of a .gitmodules. */
interface SubmoduleEntry {
  readonly name: string;
  readonly path: string;
  readonly url: string;
}

export class GitImpl
  extends implementing(modules.git).uses(modules.toolState, modules.bun, modules.commandEcho, OSPlatform, e.FileSystem.FileSystem)
  implements IGit
{
  *removeSubmodule(repoId: RepoIdentifier): EffectGen<void, BadArgumentError | BadPreconditionsError> {
    const {
      submoduleName,
      location: { relativePath },
    } = yield* this.loadedRepository(repoId);
    const workspaceRoot = yield* this.workspaceRoot();
    yield* this.git(["submodule", "deinit", "-f", relativePath], workspaceRoot);
    yield* this.git(["rm", "-f", relativePath], workspaceRoot);
    const gitDirectory = yield* this.absoluteGitDirectory(workspaceRoot);
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).remove(path.join(gitDirectory, "modules", submoduleName), { recursive: true, force: true }),
      e.Effect.catchTag("PlatformError", ({ message }) =>
        e.Effect.fail(BadPreconditionsError.fromInternalError(`Failed to remove the git directory of submodule ${relativePath}`, message)),
      ),
    );
  }

  *localOrgs(): EffectGen<string[], BadPreconditionsError> {
    const repositories = yield* this.loadedRepositories();
    return [...new Set(repositories.map(({ repo }) => repo.org))].sort();
  }

  *localRepos(org: string): EffectGen<RepoIdentifier[], BadArgumentError | BadPreconditionsError> {
    const repos = (yield* this.loadedRepositories()).map(({ repo }) => repo).filter((repo) => repo.org === org);
    if (repos.length === 0) {
      return yield* new BadArgumentError({ argument: "org", reason: `Org @${org} does not exist in this workspace` });
    }
    return repos.sort((left, right) => left.repo.localeCompare(right.repo));
  }

  *loadedRepository(repo: RepoIdentifier): EffectGen<LoadedRepository, BadArgumentError | BadPreconditionsError> {
    const maybeLoaded = e.Array.findFirst(yield* this.loadedRepositories(), (loaded) => loaded.repo.equals(repo));
    if (e.Option.isNone(maybeLoaded)) {
      return yield* new BadArgumentError({ argument: "repo", reason: `There is no repo "${repo.toString()}" in this workspace` });
    }
    const { location } = maybeLoaded.value;
    if (!(yield* this.pathExists(path.join(location.absolutePath, ".git")))) {
      return yield* new BadPreconditionsError({
        cause: `${repo.toString()} is a submodule at ${location.relativePath}, but it isn't checked out`,
        fix: `Run \`${TOOL_NAME} init\`, which checks out every submodule`,
      });
    }
    return maybeLoaded.value;
  }

  /** Git writers honor the hard link. Only a process holding the SQLite transaction may reuse it after a crash. */
  private *withCreationWriter<A>(
    file: string,
    work: (assertReservation: e.Effect.Effect<void, BadPreconditionsError>) => e.Effect.Effect<A, BadPreconditionsError>,
  ): EffectGen<A, BadPreconditionsError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const guard = `${file}.writer.sqlite`;
    const marker = `${file}.reservation`;
    const lock = `${file}.lock`;
    const unavailable = () =>
      new BadPreconditionsError({
        cause: "Jive could not reserve the workspace's package creation records",
        fix: "Let any other package operation finish, then retry. Check the workspace's Git directory if this persists",
      });
    yield* this.checkEntry(guard, "File");
    for (const suffix of ["-journal", "-wal", "-shm"]) yield* this.checkEntry(guard + suffix, "Absent");

    // A regular Git lock (including a lock left by an older CLI) has no such identity. Never take it over.
    const ownsLock = e.Effect.gen(function* () {
      const stable = yield* e.pipe(fs.lstat(marker), e.Effect.mapError(unavailable));
      const current = yield* e.pipe(fs.lstat(lock), e.Effect.mapError(unavailable));
      if (
        stable.type !== "File" ||
        current.type !== "File" ||
        stable.dev !== current.dev ||
        stable.size > 0n ||
        e.Option.isNone(stable.ino) ||
        !e.Option.contains(current.ino, stable.ino.value) ||
        !e.Option.contains(stable.nlink, 2n) ||
        !e.Option.contains(current.nlink, 2n)
      )
        return yield* unavailable();
    });

    return yield* e.Effect.acquireUseRelease(
      e.Effect.try({ try: () => new Database(guard), catch: unavailable }),
      (db) =>
        e.Effect.uninterruptible(
          e.Effect.gen(function* () {
            yield* e.Effect.try({
              try: () => {
                db.run("PRAGMA busy_timeout = 0");
                // The database holds only the OS lock. A killed writer must not leave a journal beside it.
                db.run("PRAGMA journal_mode = MEMORY");
                db.run("BEGIN EXCLUSIVE");
              },
              catch: unavailable,
            });
            const existing = yield* e.Effect.result(fs.lstat(marker));
            if (e.Result.isFailure(existing)) {
              if (existing.failure.reason._tag !== "NotFound") return yield* unavailable();
              yield* e.pipe(fs.writeFileString(marker, "", { flag: "wx", mode: 0o600 }), e.Effect.mapError(unavailable));
            }
            const markerInfo = yield* e.pipe(fs.lstat(marker), e.Effect.mapError(unavailable));
            if (markerInfo.type !== "File" || markerInfo.size > 0n || e.Option.isNone(markerInfo.ino)) return yield* unavailable();
            if (e.Option.contains(markerInfo.nlink, 1n)) {
              yield* e.pipe(fs.link(marker, lock), e.Effect.mapError(unavailable));
            }
            yield* ownsLock;
            const result = yield* e.Effect.result(work(ownsLock));
            yield* ownsLock;
            yield* e.pipe(fs.remove(lock), e.Effect.mapError(unavailable));
            if (e.Result.isFailure(result)) return yield* e.Effect.fail(result.failure);
            return result.success;
          }),
        ),
      (db) => e.Effect.sync(() => db.close()),
    );
  }

  private *editCreations<A>(file: string, edit: (locked: string) => e.Effect.Effect<A, BadPreconditionsError>): EffectGen<A, BadPreconditionsError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const failed = ({ message }: { readonly message: string }) =>
      BadPreconditionsError.fromInternalError("Cannot update the workspace's package creation records", message);
    return yield* this.withCreationWriter(file, (assertReservation) =>
      e.Effect.scoped(
        e.Effect.gen({ self: this }, function* () {
          // An orphaned git config process can finish only in its own draft directory.
          const scratch = yield* e.pipe(fs.makeTempDirectoryScoped({ directory: path.dirname(file), prefix: "jive-records-" }), e.Effect.mapError(failed));
          const draft = path.join(scratch, "records");
          const contents = e.Option.isSome(yield* this.checkEntry(file, "File"))
            ? yield* e.pipe(fs.readFile(file), e.Effect.mapError(failed))
            : new Uint8Array();
          yield* e.pipe(fs.writeFile(draft, contents, { flag: "wx", mode: 0o600 }), e.Effect.mapError(failed));
          const result = yield* edit(draft);
          if (e.Option.isNone(yield* this.checkEntry(draft, "File"))) return yield* failed({ message: "Missing draft" });
          yield* assertReservation;
          yield* e.pipe(fs.rename(draft, file), e.Effect.mapError(failed));
          return result;
        }),
      ),
    );
  }

  *recordCreatedPackage(target: PackageTarget & { readonly generation: string }): EffectGen<void, BadPreconditionsError> {
    const { workspaceRoot, packageName } = target;
    const file = path.join(yield* this.absoluteGitDirectory(workspaceRoot), CREATED_PACKAGES);
    const key = `package.${packageName}.repository`;
    yield* this.editCreations(file, (locked) =>
      e.Effect.gen({ self: this }, function* () {
        const previous = yield* this.gitAllowingFailure(["config", "--file", locked, "--no-includes", "--null", "--get-all", key], workspaceRoot);
        if (previous.exitCode !== 1 || previous.stderr !== "") {
          // Never supersede a pinned creation. Its push may already have succeeded.
          if (previous.exitCode !== 0 || !/^[^\n\0]+\n[^\n\0]+\0$/.test(previous.stdout)) return yield* this.changedPackage(target);
          const identity = previous.stdout.slice(0, -1);
          yield* this.assertPin(workspaceRoot, target.repo, { packageName, identity, value: identity, maybeFirstCommit: e.Option.none() });
        }
        const value = yield* this.packageIdentity(target, e.Option.some({ generation: target.generation, maybeSetup: e.Option.none() }));
        yield* this.git(["config", "--file", locked, "--replace-all", "--", key, value], workspaceRoot, "capture");
      }),
    );
  }

  *repositorySetup({ workspaceRoot, selection, maybeGeneration }: Parameters<IGit["repositorySetup"]>[0]): ReturnType<IGit["repositorySetup"]> {
    const { repo, packageName, branch, visibility } = selection;
    const target = { workspaceRoot, repo, packageName };
    const file = path.join(yield* this.absoluteGitDirectory(workspaceRoot), CREATED_PACKAGES);
    const mismatch = () =>
      new BadPreconditionsError({
        cause: `Jive could not match ${packageRelativePath(packageName)} to a completed package creation with these repository settings.`,
        fix: "Keep the original folder and use the original retry command in the same workspace.",
      });
    const open = (records: string) =>
      e.Effect.gen({ self: this }, function* () {
        const maybeCreated = yield* this.readCreationRecord({ workspaceRoot, repo, file: records });
        if (e.Option.isNone(maybeCreated) && e.Option.isNone(maybeGeneration)) {
          const relativePath = packageRelativePath(packageName);
          const registered = (yield* this.submoduleEntries(workspaceRoot)).some(
            (entry) => entry.path === relativePath && e.Option.exists(repoOfGitHubRemote(entry.url), (named) => named.equals(repo)),
          );
          if (registered && (yield* this.isGitlink({ workspaceRoot, relativePath }))) {
            return yield* new BadPreconditionsError({
              cause: `${repo.org}/${repo.repo} is already attached at ${relativePath}`,
              fix: `Run ${TOOL_NAME} pkg load ${repo.org} ${repo.repo} to finish installation and linking`,
            });
          }
        }
        if (e.Option.isNone(maybeCreated) || maybeCreated.value.packageName !== packageName) return yield* mismatch();
        const { identity, key, value, maybeCreation } = maybeCreated.value;
        if (e.Option.isNone(maybeCreation)) return yield* mismatch();
        const { generation, maybeSetup } = maybeCreation.value;
        if ((yield* this.packageIdentity(target, maybeCreation)) !== identity) return yield* mismatch();
        if (e.Option.isNone(maybeGeneration)) {
          if (!matchesSetup(maybeCreation, selection)) return yield* mismatch();
          yield* this.resumeCreationPin(workspaceRoot, repo, maybeCreated.value);
          return identity;
        }
        yield* this.assertPin(workspaceRoot, repo, maybeCreated.value);
        if (generation !== maybeGeneration.value || e.Option.isSome(maybeSetup) || value !== identity) return yield* mismatch();
        const completed = yield* this.packageIdentity(
          target,
          e.Option.some({
            generation,
            maybeSetup: e.Option.some({ packageName, branch, visibility }),
          }),
        );
        yield* this.git(["config", "--file", records, "--fixed-value", "--replace-all", key, completed, value], workspaceRoot, "capture");
        return completed;
      });
    return yield* this.editCreations(file, open);
  }

  *firstCommitIntent(request: FirstCommitRequest): EffectGen<FirstCommitIntent, BadPreconditionsError> {
    const { created } = yield* this.readFirstCommit(request);
    return { request, creation: { packageName: created.packageName, identity: created.identity }, maybePlan: created.maybeFirstCommit };
  }

  *pinFirstCommit({ intent, ownerId, repositoryId }: FirstCommitPins): EffectGen<FirstCommitPlan, BadPreconditionsError> {
    const { packageName, ...selection } = intent.request;
    const target = { ...selection, ownerId, repositoryId };
    const workspaceRoot = yield* this.workspaceRoot();
    const file = path.join(yield* this.absoluteGitDirectory(workspaceRoot), CREATED_PACKAGES);
    yield* this.editCreations(file, (locked) =>
      e.Effect.gen({ self: this }, function* () {
        const { created, repo } = yield* this.firstCommitContext({ workspaceRoot, file: locked, target });
        const maybeCurrentRoot = e.Option.flatMap(created.maybeFirstCommit, (plan) => plan.maybeSignedRoot);
        if (
          created.packageName !== packageName ||
          created.packageName !== intent.creation.packageName ||
          created.identity !== intent.creation.identity ||
          e.Option.exists(
            intent.maybePlan,
            (previous) =>
              !sameTarget(previous.target, target) ||
              e.Option.isNone(created.maybeFirstCommit) ||
              e.Option.exists(previous.maybeSignedRoot, (root) => !e.Option.contains(maybeCurrentRoot, root)),
          )
        )
          return yield* this.firstCommitMismatch(repo);
        // Another invocation may have signed this exact target while the provider was answering.
        if (e.Option.isSome(created.maybeFirstCommit)) return;
        yield* this.writeFirstCommit({
          workspaceRoot,
          file: locked,
          repo,
          created,
          plan: { creation: intent.creation, target, maybeSignedRoot: e.Option.none() },
        });
      }),
    );
    const current = yield* this.firstCommitFor(target);
    if (current.creation.identity !== intent.creation.identity || current.creation.packageName !== packageName) {
      return yield* this.firstCommitMismatch(new RepoIdentifier(target.owner, target.repository));
    }
    return current;
  }

  *firstCommitFor(target: FirstCommitTarget): EffectGen<FirstCommitPlan, BadPreconditionsError> {
    const { created, repo } = yield* this.readFirstCommit(target);
    if (e.Option.isNone(created.maybeFirstCommit)) return yield* this.firstCommitMismatch(repo);
    return created.maybeFirstCommit.value;
  }

  private *readFirstCommit(
    target: typeof FirstCommitLookup.Type,
  ): EffectGen<{ readonly created: CreatedPackage; readonly repo: RepoIdentifier }, BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    const file = path.join(yield* this.absoluteGitDirectory(workspaceRoot), CREATED_PACKAGES);
    return yield* this.withCreationWriter(file, () => e.Effect.gen(() => this.firstCommitContext({ workspaceRoot, file, target })));
  }

  private *firstCommitContext({
    workspaceRoot,
    file,
    target: requested,
  }: {
    readonly workspaceRoot: string;
    readonly file: string;
    readonly target: typeof FirstCommitLookup.Type;
  }): EffectGen<{ readonly created: CreatedPackage; readonly repo: RepoIdentifier }, BadPreconditionsError> {
    const repo = new RepoIdentifier(requested.owner, requested.repository);
    const target = yield* e.pipe(
      e.Schema.decodeUnknownEffect(FirstCommitLookup, { onExcessProperty: "error" })(requested),
      e.Effect.mapError(() => this.firstCommitMismatch(repo)),
    );
    if (!e.Option.exists(repoOfGitHubRemote(githubHttpsUrl(repo)), (named) => named.equals(repo))) {
      return yield* this.firstCommitMismatch(repo);
    }
    yield* this.git(["check-ref-format", `refs/heads/${target.branch}`], workspaceRoot, "capture");
    const maybeCreated = yield* this.createdPackage({ workspaceRoot, file, repo });
    if (e.Option.isNone(maybeCreated)) return yield* this.firstCommitMismatch(repo);
    const created = maybeCreated.value;
    const { packageName, identity, maybeFirstCommit } = created;
    const local = { workspaceRoot, repo, packageName };
    if (!matchesSetup(created.maybeCreation, { ...target, packageName })) return yield* this.firstCommitMismatch(repo);
    if ((yield* this.packageIdentity(local, created.maybeCreation)) !== identity) return yield* this.changedPackage(local);
    if ("packageName" in target) {
      if (target.packageName !== packageName || e.Option.exists(maybeFirstCommit, (pending) => !sameSelection(pending.target, target))) {
        return yield* this.firstCommitMismatch(repo);
      }
    } else if (e.Option.exists(maybeFirstCommit, (pending) => !sameTarget(pending.target, target))) return yield* this.firstCommitMismatch(repo);
    const maybeHead = yield* this.pendingHistory(local, created.value);
    const maybeSignedRoot = e.Option.flatMap(maybeFirstCommit, (pending) => pending.maybeSignedRoot);
    if (e.Option.isSome(maybeHead) && !e.Option.contains(maybeSignedRoot, maybeHead.value)) return yield* this.firstCommitMismatch(repo);
    if (e.Option.isSome(maybeHead) && e.Option.isSome(maybeFirstCommit)) {
      const directory = path.join(workspaceRoot, packageRelativePath(packageName));
      yield* this.assertFirstCommitHead({ directory, repo, pending: maybeFirstCommit.value, commit: maybeHead.value });
    }
    yield* this.checkAdoption(local, maybeHead);
    return { repo, created };
  }

  *recordSignedRoot({ plan, signedRoot }: { readonly plan: FirstCommitPlan; readonly signedRoot: string }): EffectGen<void, BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    const file = path.join(yield* this.absoluteGitDirectory(workspaceRoot), CREATED_PACKAGES);
    yield* this.editCreations(file, (locked) =>
      e.Effect.gen({ self: this }, function* () {
        const { created, repo } = yield* this.firstCommitContext({ workspaceRoot, file: locked, target: plan.target });
        if (e.Option.isNone(created.maybeFirstCommit)) return yield* this.firstCommitMismatch(repo);
        const current = created.maybeFirstCommit.value;
        if (
          plan.creation.packageName !== current.creation.packageName ||
          plan.creation.identity !== current.creation.identity ||
          e.Option.exists(plan.maybeSignedRoot, (root) => root !== signedRoot || !e.Option.contains(current.maybeSignedRoot, root)) ||
          e.Option.exists(current.maybeSignedRoot, (root) => root !== signedRoot)
        )
          return yield* this.firstCommitMismatch(repo);
        yield* this.assertSignedRoot({ directory: workspaceRoot, repo, signedRoot });
        if (e.Option.isSome(current.maybeSignedRoot)) return;
        yield* this.writeFirstCommit({ workspaceRoot, file: locked, created, repo, plan: { ...current, maybeSignedRoot: e.Option.some(signedRoot) } });
      }),
    );
  }

  private *writeFirstCommit({
    workspaceRoot,
    file,
    repo,
    created,
    plan,
  }: {
    readonly workspaceRoot: string;
    readonly file: string;
    readonly repo: RepoIdentifier;
    readonly created: CreatedPackage;
    readonly plan: FirstCommitPlan;
  }): EffectGen<void, BadPreconditionsError> {
    const local = { workspaceRoot, repo, packageName: created.packageName };
    if ((yield* this.packageIdentity(local, created.maybeCreation)) !== created.identity) return yield* this.changedPackage(local);
    const pending = yield* e.pipe(
      e.Schema.encodeEffect(PendingFirstCommit, { onExcessProperty: "error" })(plan),
      e.Effect.mapError(() => this.firstCommitMismatch(repo)),
    );
    const value = `${created.identity}\n${pending}`;
    yield* this.git(["config", "--file", file, "--fixed-value", "--replace-all", created.key, value, created.value], workspaceRoot, "capture");
    if (e.Option.isSome(plan.maybeSignedRoot)) {
      const signedRoot = plan.maybeSignedRoot.value;
      // Publish the GC root before editCreations renames the prepared record. Never update an existing ref.
      const ref = pinRef({ ...created, value });
      const symbolic = yield* this.gitAllowingFailure(["symbolic-ref", "--quiet", "--no-recurse", ref], workspaceRoot);
      if (symbolic.exitCode !== 1 || symbolic.stderr !== "") return yield* this.firstCommitMismatch(repo);
      yield* this.git(["update-ref", "--no-deref", ref, signedRoot, ""], workspaceRoot, "capture");
    }
  }

  private *pinListing(
    workspaceRoot: string,
    repo: RepoIdentifier,
    created: Pick<CreatedPackage, "packageName" | "identity">,
  ): EffectGen<string, BadPreconditionsError> {
    const listing = yield* this.gitAllowingFailure(
      ["--no-replace-objects", "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", pinNamespace(created)],
      workspaceRoot,
    );
    if (listing.exitCode !== 0 || listing.stderr !== "") return yield* this.firstCommitMismatch(repo);
    return listing.stdout;
  }

  /** Only an explicit retry can finish a record rename interrupted after update-ref. The caller holds the writer. */
  private *resumeCreationPin(workspaceRoot: string, repo: RepoIdentifier, created: CreatedPackage): EffectGen<void, BadPreconditionsError> {
    const { maybeFirstCommit, identity, file, key, value } = created;
    if (e.Option.isNone(maybeFirstCommit) || e.Option.isSome(maybeFirstCommit.value.maybeSignedRoot)) {
      return yield* this.assertPin(workspaceRoot, repo, created);
    }
    const listing = yield* this.pinListing(workspaceRoot, repo, created);
    if (listing === "") return;
    const maybeRoot = e.Array.get(listing.split("\0"), 1);
    if (e.Option.isNone(maybeRoot) || !e.Schema.is(CommitId)(maybeRoot.value)) return yield* this.firstCommitMismatch(repo);
    const root = maybeRoot.value;
    const plan = { ...maybeFirstCommit.value, maybeSignedRoot: e.Option.some(root) };
    const encoded = yield* e.pipe(
      e.Schema.encodeEffect(PendingFirstCommit, { onExcessProperty: "error" })(plan),
      e.Effect.mapError(() => this.firstCommitMismatch(repo)),
    );
    const recovered = { ...created, value: `${identity}\n${encoded}`, maybeFirstCommit: e.Option.some(plan) };
    // The ref name commits to the full record, including both immutable IDs, the exact creation and the signed root.
    if (listing !== `${pinRef(recovered)}\0${root}\0\n`) return yield* this.firstCommitMismatch(repo);
    yield* this.assertPin(workspaceRoot, repo, recovered);
    const tree = yield* this.git(["--no-lazy-fetch", "--no-replace-objects", "ls-tree", "-z", root], workspaceRoot, "capture");
    if (tree.stdout !== "") return yield* this.firstCommitMismatch(repo);
    yield* this.git(["config", "--file", file, "--fixed-value", "--replace-all", key, recovered.value, value], workspaceRoot, "capture");
  }

  private *assertPin(
    workspaceRoot: string,
    repo: RepoIdentifier,
    created: Pick<CreatedPackage, "packageName" | "identity" | "value" | "maybeFirstCommit">,
  ): EffectGen<void, BadPreconditionsError> {
    // Require a single direct ref. A symbolic ref is not ours, even if it resolves to the right object.
    const listing = yield* this.pinListing(workspaceRoot, repo, created);
    const maybeRoot = e.Option.flatMap(created.maybeFirstCommit, (pending) => pending.maybeSignedRoot);
    if (e.Option.isNone(maybeRoot)) {
      if (listing !== "") return yield* this.firstCommitMismatch(repo);
      return;
    }
    const signedRoot = maybeRoot.value;
    if (listing !== `${pinRef(created)}\0${signedRoot}\0\n`) return yield* this.firstCommitMismatch(repo);
    yield* this.assertSignedRoot({ directory: workspaceRoot, repo, signedRoot });
  }

  private *assertSignedRoot({
    directory,
    repo,
    signedRoot,
  }: {
    readonly directory: string;
    readonly repo: RepoIdentifier;
    readonly signedRoot: string;
  }): EffectGen<void, BadPreconditionsError> {
    if (!e.Schema.is(CommitId)(signedRoot)) return yield* this.firstCommitMismatch(repo);
    const local = ["--no-lazy-fetch", "--no-replace-objects"];
    const resolved = yield* this.git([...local, "rev-parse", "--verify", `${signedRoot}^{commit}`], directory, "capture");
    if (resolved.stdout.trim() !== signedRoot) return yield* this.firstCommitMismatch(repo);
    // Inspect the actual headers, even in a shallow repository. The connector verifies the signature separately.
    const { stdout } = yield* this.git([...local, "cat-file", "commit", signedRoot], directory, "capture");
    const end = stdout.indexOf("\n\n");
    const headers = stdout.slice(0, end);
    if (end < 0 || /^parent /m.test(headers) || !/^gpgsig -----BEGIN SSH SIGNATURE-----\n(?: [^\n]+\n)+ -----END SSH SIGNATURE-----$/m.test(headers)) {
      return yield* this.firstCommitMismatch(repo);
    }
    // A commit can still resolve after a tree or blob disappeared. Walk only this root, without fetching missing objects.
    const graph = yield* this.git([...local, "rev-list", "--objects", "--no-object-names", "--missing=print", signedRoot, "--"], directory, "capture");
    if (!graph.stdout.startsWith(`${signedRoot}\n`) || /^\?/m.test(graph.stdout)) return yield* this.firstCommitMismatch(repo);
  }

  private *currentFirstCommit(plan: FirstCommitPlan): EffectGen<FirstCommitPlan, BadPreconditionsError> {
    const current = yield* this.firstCommitFor(plan.target);
    if (
      current.creation.identity !== plan.creation.identity ||
      current.creation.packageName !== plan.creation.packageName ||
      !e.Equal.equals(current.maybeSignedRoot, plan.maybeSignedRoot)
    ) {
      return yield* this.firstCommitMismatch(new RepoIdentifier(plan.target.owner, plan.target.repository));
    }
    return current;
  }

  *signInitialCommit(plan: FirstCommitPlan, settings: RepositorySettings): EffectGen<string, BadPreconditionsError> {
    const { target, maybeSignedRoot } = yield* this.currentFirstCommit(plan);
    const repo = new RepoIdentifier(target.owner, target.repository);
    if (settings.organizationKey.organization !== target.organization) return yield* this.firstCommitMismatch(repo);
    const directory = yield* this.workspaceRoot();
    if (e.Option.isSome(maybeSignedRoot)) {
      yield* this.assertSignedRoot({ directory, repo, signedRoot: maybeSignedRoot.value });
      return maybeSignedRoot.value;
    }
    // Neither the workspace index nor files produced by a template are inputs to this commit.
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const tree = yield* e.Effect.scoped(
      e.Effect.gen({ self: this }, function* () {
        const empty = yield* e.pipe(
          fs.makeTempFileScoped({ directory: yield* this.absoluteGitDirectory(directory), prefix: "jive-root-" }),
          e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError("Cannot prepare the initial Git tree", message)),
        );
        const { stdout } = yield* this.git(["hash-object", "-w", "-t", "tree", "--", empty], directory, "capture");
        return stdout.trim();
      }),
    );
    if (!e.Schema.is(CommitId)(tree)) return yield* this.firstCommitMismatch(repo);
    const config = {
      ...(yield* this.repositoryConfig(settings)),
      "user.name": settings.gitIdentity.name,
      "user.email": settings.gitIdentity.email,
    };
    const args = Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
    const { stdout } = yield* this.git(
      [...args, "--no-replace-objects", "commit-tree", tree, "-S", "-m", `Initialize ${repo.org}/${repo.repo}`],
      directory,
      "capture",
    );
    const signedRoot = stdout.trim();
    yield* this.recordSignedRoot({ plan, signedRoot });
    return signedRoot;
  }

  *pushInitialCommit(plan: FirstCommitPlan): EffectGen<void, BadPreconditionsError> {
    const { target, maybeSignedRoot } = yield* this.currentFirstCommit(plan);
    const repo = new RepoIdentifier(target.owner, target.repository);
    if (e.Option.isNone(maybeSignedRoot)) return yield* this.firstCommitMismatch(repo);
    const signedRoot = maybeSignedRoot.value;
    const directory = yield* this.workspaceRoot();
    yield* this.assertSignedRoot({ directory, repo, signedRoot });
    const tree = yield* this.git(["--no-replace-objects", "ls-tree", "-z", signedRoot], directory, "capture");
    if (tree.stdout !== "") return yield* this.firstCommitMismatch(repo);
    const config = yield* this.fetchConfig(target.organization);
    yield* this.git(
      [
        ...config,
        "--no-replace-objects",
        "push",
        "--no-follow-tags",
        "--recurse-submodules=no",
        githubHttpsUrl(repo),
        `${signedRoot}:refs/heads/${target.branch}`,
      ],
      directory,
      "capture",
    );
  }

  private firstCommitMismatch(repo: RepoIdentifier) {
    return new BadPreconditionsError({
      cause: `Cannot confirm the first signed commit for ${repo.org}/${repo.repo}`,
      fix: "Check the original package, organization, repository and branch, then retry with the same signed commit",
    });
  }

  *loadAsSubmodule(
    repo: RepoIdentifier,
    organization: string,
    maybeVerified: e.Option.Option<VerifiedFirstCommit> = e.Option.none(),
  ): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    if (!e.Option.exists(repoOfGitHubRemote(githubHttpsUrl(repo)), (named) => named.equals(repo))) {
      return yield* new BadArgumentError({ argument: "repo", reason: "Give a GitHub owner and repository name without a path" });
    }
    const gitDirectory = yield* this.absoluteGitDirectory(workspaceRoot);
    const fs = this.getDependency(e.FileSystem.FileSystem);
    return yield* e.Effect.scoped(
      e.Effect.gen({ self: this }, function* () {
        const scratch = yield* e.pipe(
          fs.makeTempDirectoryScoped({ directory: gitDirectory, prefix: "jive-load-" }),
          e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError("Cannot prepare a temporary clone", message)),
        );
        yield* this.checkEntry(path.join(workspaceRoot, ".gitmodules"), "File");
        const file = path.join(gitDirectory, CREATED_PACKAGES);
        const maybeCreated = yield* this.createdPackage({ workspaceRoot, repo, file });
        const maybePending = e.Option.flatMap(maybeCreated, (created) => created.maybeFirstCommit);
        if (e.Option.isSome(maybePending)) {
          const pending = maybePending.value;
          if (
            pending.target.organization !== organization ||
            !e.Option.exists(
              maybeVerified,
              ({ identity, target, verifiedRoot }) =>
                identity === pending.creation.identity && sameTarget(pending.target, target) && e.Option.contains(pending.maybeSignedRoot, verifiedRoot),
            )
          )
            return yield* this.firstCommitMismatch(repo);
        } else if (
          e.Option.isSome(maybeVerified) ||
          e.Option.exists(maybeCreated, (created) => e.Option.exists(created.maybeCreation, (creation) => e.Option.isSome(creation.maybeSetup)))
        ) {
          return yield* this.firstCommitMismatch(repo);
        }
        if (e.Option.isSome(maybeCreated)) {
          return yield* this.adoptCreatedPackage({ workspaceRoot, repo, organization, scratch, created: maybeCreated.value });
        }
        return yield* this.placeAsSubmodule({ repo, organization, workspaceRoot, scratch });
      }),
    );
  }

  *clone({ repo, directory }: { readonly repo: RepoIdentifier; readonly directory: string }, organization: string): EffectGen<void, BadPreconditionsError> {
    yield* this.git([...(yield* this.fetchConfig(organization)), "clone", githubHttpsUrl(repo), directory], path.dirname(directory));
  }

  *repositoryRoot(directory: string): EffectGen<string, BadPreconditionsError> {
    const { stdout } = yield* this.git(["rev-parse", "--show-toplevel"], directory, "capture");
    return stdout.trim();
  }

  *localIdentity(repository: string): EffectGen<e.Option.Option<GitIdentity>, BadPreconditionsError> {
    // `config --get` exits 1 for an unset key, which reads as empty here.
    const { stdout: name } = yield* this.gitAllowingFailure(["config", "--local", "--get", "user.name"], repository);
    const { stdout: email } = yield* this.gitAllowingFailure(["config", "--local", "--get", "user.email"], repository);
    return name.trim() !== "" && email.trim() !== "" ? e.Option.some({ name: name.trim(), email: email.trim() }) : e.Option.none();
  }

  *gitHostOrganization(repository: string): EffectGen<e.Option.Option<string>, BadPreconditionsError> {
    const { exitCode, stdout, stderr } = yield* this.gitAllowingFailure(
      ["config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url"],
      repository,
    );
    if (exitCode === 1 && stderr === "") return e.Option.none();
    if (exitCode !== 0) {
      return yield* new BadPreconditionsError({
        cause: `Git could not read the origin in ${repository}`,
        fix: "Check that this is a Git repository and its local configuration is readable",
      });
    }
    // --get-all terminates each value with NUL. Multiple origins cannot select one organization key.
    const url = stdout.slice(0, -1);
    const maybeRepo = repoOfGitHubRemote(url);
    if (!stdout.endsWith("\0") || /[\0\r\n]/.test(url) || e.Option.isNone(maybeRepo)) {
      return yield* new BadPreconditionsError({
        cause: `The origin in ${repository} must name one GitHub repository`,
        fix: "Set a single GitHub URL for the origin remote and try again",
      });
    }
    return e.Option.some(maybeRepo.value.org);
  }

  *configureIdentity(repository: string, gitIdentity: GitIdentity): EffectGen<void, BadPreconditionsError> {
    for (const [key, value] of Object.entries({ "user.name": gitIdentity.name, "user.email": gitIdentity.email })) {
      yield* this.git(["config", "--local", "--replace-all", "--", key, value], repository, "capture");
    }
  }

  *createRepository(directory: string): EffectGen<void, BadPreconditionsError> {
    yield* this.git(["init", "-b", "main"], directory, "capture");
  }

  /** The workspace's submodules whose URL names a GitHub repo, from its root .gitmodules. */
  private *loadedRepositories(): EffectGen<ReadonlyArray<LoadedRepository>, BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    return (yield* this.submoduleEntries(workspaceRoot)).flatMap(({ name, path: relativePath, url }) =>
      e.Option.toArray(
        e.Option.map(repoOfGitHubRemote(url), (repo): LoadedRepository => ({
          repo,
          submoduleName: name,
          location: { relativePath, absolutePath: path.join(workspaceRoot, relativePath) },
        })),
      ),
    );
  }

  private *checkEntry(target: string, expected: "Directory" | "File" | "Absent" | "Git"): EffectGen<e.Option.Option<FileInfo>, BadPreconditionsError> {
    const result = yield* e.Effect.result(this.getDependency(e.FileSystem.FileSystem).lstat(target));
    if (e.Result.isFailure(result)) {
      if (result.failure.reason._tag === "NotFound") return e.Option.none();
      return yield* BadPreconditionsError.fromInternalError(`Cannot inspect ${target}`, result.failure.message);
    }
    const { type, nlink } = result.success;
    const matches = expected === "Git" ? type === "Directory" || type === "File" : type === expected;
    if (!matches || (type === "File" && e.Option.exists(nlink, (links) => links > 1n))) {
      return yield* new BadPreconditionsError({
        cause: `Cannot use ${target} because it already exists or points elsewhere`,
        fix: "Check the path and keep any existing work separate before retrying",
      });
    }
    return e.Option.some(result.success);
  }

  private *packageDirectory({
    workspaceRoot,
    packageName,
  }: Pick<PackageTarget, "workspaceRoot" | "packageName">): EffectGen<e.Option.Option<FileInfo>, BadPreconditionsError> {
    const relativePath = packageRelativePath(packageName);
    let directory = workspaceRoot;
    for (const part of relativePath.split("/").slice(0, -1)) {
      directory = path.join(directory, part);
      yield* this.checkEntry(directory, "Directory");
    }
    return yield* this.checkEntry(path.join(workspaceRoot, relativePath), "Directory");
  }

  private *packageIdentity(target: PackageTarget, maybeCreation: CreatedPackage["maybeCreation"]): EffectGen<string, BadPreconditionsError> {
    const maybeDirectory = yield* this.packageDirectory(target);
    if (e.Option.isNone(maybeDirectory) || e.Option.isNone(maybeDirectory.value.ino)) {
      return yield* new BadPreconditionsError({
        cause: `Cannot identify the folder created for ${target.packageName}`,
        fix: "Restore the original package folder in this workspace and retry",
      });
    }
    // Editing the files is expected. Replacing the directory at the same path must not transfer the choice of repository.
    const { dev, birthtime } = maybeDirectory.value;
    const created = e.Option.match(birthtime, { onSome: (date) => date.getTime().toString(), onNone: () => "" });
    const directory = `${githubHttpsUrl(target.repo)}\n${dev}:${maybeDirectory.value.ino.value}:${created}`;
    if (e.Option.isNone(maybeCreation)) return directory;
    const creation = maybeCreation.value;
    const encoded = yield* e.pipe(
      e.Schema.encodeEffect(PackageCreation)(creation),
      e.Effect.mapError(() => this.changedPackage(target)),
    );
    if (e.Option.isSome(creation.maybeSetup)) {
      // A new directory can reuse both inode and birth time. Only the original package holds this empty directory.
      const marker = path.join(target.workspaceRoot, packageRelativePath(target.packageName), creationMarker(creation.generation));
      if (e.Option.isNone(yield* this.checkEntry(marker, "Directory")) || (yield* this.readDirectory(marker)).length !== 0) {
        return yield* this.changedPackage(target);
      }
    }
    return `${directory} ${encoded}`;
  }

  private *createdPackage(input: {
    readonly workspaceRoot: string;
    readonly repo: RepoIdentifier;
    readonly file: string;
  }): EffectGen<e.Option.Option<CreatedPackage>, BadPreconditionsError> {
    const maybeCreated = yield* this.readCreationRecord(input);
    if (e.Option.isSome(maybeCreated)) yield* this.assertPin(input.workspaceRoot, input.repo, maybeCreated.value);
    return maybeCreated;
  }

  private *readCreationRecord({
    workspaceRoot,
    repo,
    file,
  }: {
    readonly workspaceRoot: string;
    readonly repo: RepoIdentifier;
    readonly file: string;
  }): EffectGen<e.Option.Option<CreatedPackage>, BadPreconditionsError> {
    if (e.Option.isNone(yield* this.checkEntry(file, "File"))) return e.Option.none();
    const { stdout } = yield* this.git(["config", "--file", file, "--no-includes", "--null", "--list"], workspaceRoot, "capture");
    const records = stdout.split("\0");
    let maybeCreated = e.Option.none<CreatedPackage>();
    for (const record of records) {
      const key = record.slice(0, record.indexOf("\n"));
      const value = record.slice(key.length + 1);
      if (!value.startsWith(`${githubHttpsUrl(repo)}\n`)) continue;
      const packageName = key.slice("package.".length, -".repository".length);
      if (
        key !== `package.${packageName}.repository` ||
        !isPackageName(packageName) ||
        e.Option.isSome(maybeCreated) ||
        records.filter((line) => line.startsWith(`${key}\n`)).length !== 1
      ) {
        return yield* new BadPreconditionsError({
          cause: `Cannot identify one package created for ${repo.org}/${repo.repo}`,
          fix: `Check the package and repository choices in ${file} and keep one matching entry`,
        });
      }
      const separator = value.indexOf("\n", value.indexOf("\n") + 1);
      const identity = separator < 0 ? value : value.slice(0, separator);
      const metadata = identity.indexOf(" ");
      const maybeCreation =
        metadata < 0
          ? e.Option.none<PackageCreation>()
          : e.Option.some(
              yield* e.pipe(
                e.Schema.decodeUnknownEffect(PackageCreation, { onExcessProperty: "error" })(identity.slice(metadata + 1)),
                e.Effect.mapError(() => this.firstCommitMismatch(repo)),
              ),
            );
      let maybeFirstCommit = e.Option.none<PendingFirstCommit>();
      if (separator >= 0) {
        const pending = yield* e.pipe(
          e.Schema.decodeUnknownEffect(PendingFirstCommit, { onExcessProperty: "error" })(value.slice(separator + 1)),
          e.Effect.mapError(() => this.firstCommitMismatch(repo)),
        );
        const encoded = yield* e.pipe(
          e.Schema.encodeEffect(PendingFirstCommit)(pending),
          e.Effect.mapError(() => this.firstCommitMismatch(repo)),
        );
        if (
          encoded !== value.slice(separator + 1) ||
          pending.creation.packageName !== packageName ||
          pending.creation.identity !== identity ||
          pending.target.owner !== repo.org ||
          pending.target.repository !== repo.repo ||
          !matchesSetup(maybeCreation, { ...pending.target, packageName })
        )
          return yield* this.firstCommitMismatch(repo);
        maybeFirstCommit = e.Option.some(pending);
      }
      maybeCreated = e.Option.some({ packageName, key, identity, value, file, maybeCreation, maybeFirstCommit });
    }
    return maybeCreated;
  }

  private *assertFirstCommitHead({
    directory,
    repo,
    pending,
    commit,
  }: {
    readonly directory: string;
    readonly repo: RepoIdentifier;
    readonly pending: PendingFirstCommit;
    readonly commit: string;
  }): EffectGen<void, BadPreconditionsError> {
    if (!e.Option.contains(pending.maybeSignedRoot, commit)) return yield* this.firstCommitMismatch(repo);
    const { stdout } = yield* this.git(["symbolic-ref", "--quiet", "HEAD"], directory, "capture");
    if (stdout !== `refs/heads/${pending.target.branch}\n`) return yield* this.firstCommitMismatch(repo);
    yield* this.assertSignedRoot({ directory, repo, signedRoot: commit });
    const head = yield* this.git(["rev-parse", "--verify", "HEAD"], directory, "capture");
    if (head.stdout.trim() !== commit) return yield* this.firstCommitMismatch(repo);
  }

  private *prepareHistory(target: PackageTarget, staging: string, organization: string, created: CreatedPackage): EffectGen<string, BadPreconditionsError> {
    const { value, maybeFirstCommit } = created;
    const { workspaceRoot, repo, packageName } = target;
    yield* this.git([...(yield* this.fetchConfig(organization)), "clone", githubHttpsUrl(repo), staging], workspaceRoot);
    const head = yield* this.gitAllowingFailure(["rev-parse", "--verify", "HEAD^{commit}"], staging);
    if (head.exitCode !== 0) {
      return yield* new BadPreconditionsError({
        cause: `Cannot attach ${repo.org}/${repo.repo} because its default branch has no readable commit`,
        fix: "Check the default branch and its first commit, then retry",
      });
    }
    if (e.Option.isSome(maybeFirstCommit)) {
      yield* this.assertFirstCommitHead({ directory: staging, repo, pending: maybeFirstCommit.value, commit: head.stdout.trim() });
    }
    const treeArgs = e.Option.isSome(maybeFirstCommit) ? ["--no-replace-objects", "ls-tree", "-rz", head.stdout.trim()] : ["ls-tree", "-rz", "HEAD"];
    const { stdout: tree } = yield* this.git(treeArgs, staging, "capture");
    const readmeOnly = /^100(?:644|755) blob [0-9a-f]+\tREADME(?:\.md)?\0$/i.test(tree);
    if (!readmeOnly && !(tree === "" && e.Option.isSome(maybeFirstCommit))) {
      yield* this.checkEntry(path.join(staging, "package.json"), "File");
      const remoteName = yield* this.packageNameIn({ repo, directory: staging });
      if (remoteName !== packageName || tree.split("\0").some((entry) => entry.startsWith(`${GITLINK_MODE} `) || entry.endsWith("\t.gitmodules"))) {
        return yield* new BadPreconditionsError({
          cause: `${repo.org}/${repo.repo} contains a different package or submodules`,
          fix: `Check the repository chosen for ${packageName} before loading it`,
        });
      }
    }
    // This stays with the clone if registration stops between moving .git and staging the gitlink.
    const commit = head.stdout.trim();
    yield* this.git(["config", "--local", ADOPTION_KEY, `${value}\n${commit}`], staging, "capture");
    return commit;
  }

  private *moduleDirectory(workspaceRoot: string, relativePath: string): EffectGen<string, BadPreconditionsError> {
    const { stdout } = yield* this.git(["rev-parse", "--git-path", "modules"], workspaceRoot, "capture");
    let parent = path.resolve(workspaceRoot, stdout.trim());
    for (const part of relativePath.split("/")) {
      yield* this.checkEntry(parent, "Directory");
      parent = path.join(parent, part);
    }
    return parent;
  }

  /** Only resume our own clone, including after Git has moved its metadata under the workspace. */
  private *pendingHistory(target: PackageTarget, value: string): EffectGen<e.Option.Option<string>, BadPreconditionsError> {
    const relativePath = packageRelativePath(target.packageName);
    const directory = path.join(target.workspaceRoot, relativePath);
    const dotGit = path.join(directory, ".git");
    const maybeGit = yield* this.checkEntry(dotGit, "Git");
    const absorbed = yield* this.moduleDirectory(target.workspaceRoot, relativePath);
    if (e.Option.isNone(maybeGit)) {
      yield* this.checkEntry(absorbed, "Absent");
      return e.Option.none();
    }
    const moved = maybeGit.value.type === "File";
    if (moved) {
      const pointer = yield* e.pipe(
        this.getDependency(e.FileSystem.FileSystem).readFileString(dotGit),
        e.Effect.mapError(() => this.changedPackage(target)),
      );
      if (!pointer.startsWith("gitdir: ") || path.resolve(directory, pointer.slice(8).trim()) !== absorbed) return yield* this.changedPackage(target);
      yield* this.checkEntry(absorbed, "Directory");
    } else {
      yield* this.checkEntry(absorbed, "Absent");
    }
    const config = path.join(moved ? absorbed : dotGit, "config");
    yield* this.checkEntry(config, "File");
    const read = ["config", "--file", config, "--no-includes", "--get-all"];
    const marker = yield* this.gitAllowingFailure([...read, ADOPTION_KEY], target.workspaceRoot);
    const origin = yield* this.gitAllowingFailure([...read, "remote.origin.url"], target.workspaceRoot);
    if (!marker.stdout.startsWith(`${value}\n`) || origin.stdout.trim() !== githubHttpsUrl(target.repo)) return yield* this.changedPackage(target);
    const { stdout } = yield* this.git(["rev-parse", "--verify", "HEAD^{commit}"], directory, "capture");
    if (marker.stdout.trimEnd() !== `${value}\n${stdout.trim()}`) return yield* this.changedPackage(target);
    return e.Option.some(stdout.trim());
  }

  private *adoptCreatedPackage({
    workspaceRoot,
    repo,
    organization,
    scratch,
    created,
  }: {
    readonly workspaceRoot: string;
    readonly repo: RepoIdentifier;
    readonly organization: string;
    readonly scratch: string;
    readonly created: CreatedPackage;
  }): EffectGen<LoadedSubmodule, BadPreconditionsError> {
    const { packageName, file, key, identity, value, maybeFirstCommit } = created;
    const relativePath = packageRelativePath(packageName);
    const directory = path.join(workspaceRoot, relativePath);
    const staging = path.join(scratch, "clone");
    const target = { workspaceRoot, repo, packageName };
    if ((yield* this.packageIdentity(target, created.maybeCreation)) !== identity) return yield* this.changedPackage(target);
    yield* logLoading({ repo, workspaceRoot, destination: directory });
    const maybeHead = yield* this.pendingHistory(target, value);
    const commit = e.Option.isSome(maybeHead) ? maybeHead.value : yield* this.prepareHistory(target, staging, organization, created);
    if ((yield* this.packageIdentity(target, created.maybeCreation)) !== identity) return yield* this.changedPackage(target);
    yield* this.checkAdoption(target, maybeHead);
    yield* this.editCreations(file, (locked) =>
      e.Effect.gen({ self: this }, function* () {
        const maybeCurrent = yield* this.createdPackage({ workspaceRoot, repo, file: locked });
        if (e.Option.isNone(maybeCurrent) || maybeCurrent.value.key !== key || maybeCurrent.value.value !== value) return yield* this.changedPackage(target);
        if ((yield* this.packageIdentity(target, created.maybeCreation)) !== identity) return yield* this.changedPackage(target);
        if (e.Option.isNone(maybeHead)) {
          yield* this.checkEntry(path.join(directory, ".git"), "Absent");
          // Only Git metadata moves. The clone's index stays at HEAD, even when the local README differs.
          yield* e.pipe(
            this.getDependency(e.FileSystem.FileSystem).rename(path.join(staging, ".git"), path.join(directory, ".git")),
            e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Cannot attach the repository to ${relativePath}`, message)),
          );
        }
        if (!e.Option.contains(yield* this.pendingHistory(target, value), commit)) return yield* this.changedPackage(target);
        yield* this.stageSubmodule({ repo, workspaceRoot, scratch, relativePath, maybeFirstCommit });
        yield* this.git(["config", "--file", locked, "--fixed-value", "--unset", key, value], workspaceRoot, "capture");
      }),
    );
    // Registration consumed the creation record. Cleanup must never send the user back to pkg create.
    const finish = `The repository is attached. If installation stops, run ${TOOL_NAME} pkg load ${repo.org} ${repo.repo}.`;
    const cleared = yield* e.Effect.result(
      e.Effect.gen(() => this.git(["config", "--local", "--fixed-value", "--unset", ADOPTION_KEY, `${value}\n${commit}`], directory, "capture")),
    );
    if (e.Result.isFailure(cleared)) yield* e.Effect.logWarning(`Jive could not clear the local adoption record. ${finish}`);
    // The registered checkout now retains the exact commit, even if the local marker could not be cleared.
    if (e.Option.isSome(maybeFirstCommit)) {
      const released = yield* e.Effect.result(
        e.Effect.gen({ self: this }, function* () {
          yield* this.assertPin(workspaceRoot, repo, created);
          yield* this.git(["update-ref", "--no-deref", "-d", pinRef(created), commit], workspaceRoot, "capture");
        }),
      );
      if (e.Result.isFailure(released)) yield* e.Effect.logWarning(`Jive could not remove the temporary Git reference. ${finish}`);
      if (e.Option.isSome(created.maybeCreation)) {
        const marker = path.join(directory, creationMarker(created.maybeCreation.value.generation));
        // Never remove files a user may have placed inside the marker.
        const removed = yield* e.Effect.result(e.Effect.try({ try: () => rmdirSync(marker), catch: () => marker }));
        if (e.Result.isFailure(removed)) yield* e.Effect.logWarning(`The repository is attached. Check ${marker} before removing it.`);
      }
    }
    return { packageName, location: { relativePath, absolutePath: directory }, outcome: LoadOutcome.Adopted() };
  }

  private *checkAdoption({ workspaceRoot, repo, packageName }: PackageTarget, maybeHead: e.Option.Option<string>): EffectGen<void, BadPreconditionsError> {
    const relativePath = packageRelativePath(packageName);
    const directory = path.join(workspaceRoot, relativePath);
    yield* this.checkRegistration({ workspaceRoot, relativePath, repo, maybeHead });
    yield* this.checkPackageFiles(directory, e.Option.isSome(maybeHead));
    yield* this.assertInPlace({ repo, packageName: yield* this.packageNameIn({ repo, directory }), relativePath });
    const maybeOther = yield* this.uncommittedCheckoutOf({ repo, workspaceRoot }, relativePath);
    if (e.Option.isSome(maybeOther)) {
      return yield* new BadPreconditionsError({
        cause: `${repo.org}/${repo.repo} already has a checkout at ${maybeOther.value}`,
        fix: "Keep one checkout for this repository in the workspace and retry",
      });
    }
  }

  private changedPackage({ packageName, repo }: PackageTarget) {
    return new BadPreconditionsError({
      cause: `${packageRelativePath(packageName)} no longer matches the folder created for ${repo.org}/${repo.repo}`,
      fix: "Restore the original package folder and its repository choice before retrying",
    });
  }

  private *checkPackageFiles(directory: string, resuming: boolean): EffectGen<void, BadPreconditionsError> {
    const directories = [directory];
    for (const parent of directories) {
      for (const name of yield* this.readDirectory(parent)) {
        if (resuming && parent === directory && name === ".git") continue;
        const target = path.join(parent, name);
        const info = yield* e.pipe(
          this.getDependency(e.FileSystem.FileSystem).lstat(target),
          e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Cannot inspect ${target}`, message)),
        );
        if (/^\.git(modules)?$/i.test(name) || (info.type !== "Directory" && (info.type !== "File" || e.Option.exists(info.nlink, (links) => links > 1n)))) {
          return yield* new BadPreconditionsError({
            cause: `Cannot attach a repository because ${target} contains Git metadata or is a link or special file`,
            fix: "Keep nested repositories and links outside the package and retry",
          });
        }
        if (info.type === "Directory") directories.push(target);
      }
    }
  }

  private *checkRegistration({
    workspaceRoot,
    relativePath,
    repo,
    maybeHead,
  }: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
    readonly repo: RepoIdentifier;
    readonly maybeHead: e.Option.Option<string>;
  }): EffectGen<void, BadPreconditionsError> {
    const conflict = (where: string) =>
      new BadPreconditionsError({
        cause: `Cannot add ${relativePath} because it conflicts with ${where}`,
        fix: "Resolve the existing Git entries for this package and retry",
      });
    const { stdout: entries } = yield* this.git(["ls-files", "--stage", "-z", "--", relativePath, ".gitmodules"], workspaceRoot, "capture");
    const indexed = entries.split("\0").filter((line) => line !== "");
    const isModules = (line: string) => /^100644 [0-9a-f]+ 0\t\.gitmodules$/.test(line);
    for (const line of indexed) {
      if (isModules(line) || e.Option.exists(maybeHead, (head) => line === `${GITLINK_MODE} ${head} 0\t${relativePath}`)) continue;
      return yield* conflict("the workspace index");
    }

    const committed = yield* this.gitAllowingFailure(["rev-parse", "--quiet", "--verify", "HEAD"], workspaceRoot);
    if (committed.exitCode === 0) {
      const { stdout } = yield* this.git(["ls-tree", "HEAD", "--", relativePath], workspaceRoot, "capture");
      if (stdout !== "") return yield* conflict("files already committed in the workspace");
    } else if (committed.exitCode !== 1) return yield* conflict("the workspace history");

    const sources = [["--local"]];
    if (indexed.some(isModules)) sources.push(["--blob", ":.gitmodules"]);
    if (e.Option.isSome(yield* this.checkEntry(path.join(workspaceRoot, ".gitmodules"), "File"))) sources.push(["--file", ".gitmodules"]);
    for (const source of sources) {
      const { stdout } = yield* this.git(["config", ...source, "--no-includes", "--null", "--list"], workspaceRoot, "capture");
      for (const line of stdout.split("\0")) {
        const maybeField = e.Option.fromNullOr(/^submodule\.(.+)\.([^.\n]+)\n([\s\S]*)$/.exec(line));
        if (e.Option.isNone(maybeField)) continue;
        const [, name = "", key = "", value = ""] = maybeField.value;
        if (e.Option.isSome(maybeHead) && name === relativePath) {
          if (key === "path" && value === relativePath) continue;
          if (key === "url" && value === githubHttpsUrl(repo)) continue;
          if (key === "active" && value === "true" && source.includes("--local")) continue;
        }
        if (
          name === relativePath ||
          (key === "path" && path.resolve(workspaceRoot, value) === path.join(workspaceRoot, relativePath)) ||
          (key === "url" && e.Option.exists(repoOfGitHubRemote(value), (named) => named.equals(repo)))
        ) {
          return yield* conflict("an existing submodule registration");
        }
      }
    }
    for (const name of ["config.lock", "index.lock"]) {
      const { stdout } = yield* this.git(["rev-parse", "--git-path", name], workspaceRoot, "capture");
      yield* this.checkEntry(path.resolve(workspaceRoot, stdout.trim()), "Absent");
    }
    yield* this.checkEntry(path.join(workspaceRoot, ".gitmodules.lock"), "Absent");
  }

  /**
   * Gets the repo to `packages/<its package name>` as a submodule: already there, adopted from a checkout already in
   * place, or cloned to `staging` first, since its package name decides where it goes.
   */
  private *placeAsSubmodule({
    repo,
    organization,
    workspaceRoot,
    scratch,
  }: {
    readonly repo: RepoIdentifier;
    readonly organization: string;
    readonly workspaceRoot: string;
    readonly scratch: string;
  }): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError> {
    const location = (relativePath: string) => ({ relativePath, absolutePath: path.join(workspaceRoot, relativePath) });
    const maybeRegistered = e.Array.findFirst(yield* this.submoduleEntries(workspaceRoot), (entry) =>
      e.Option.exists(repoOfGitHubRemote(entry.url), (named) => named.equals(repo)),
    );
    if (e.Option.isSome(maybeRegistered) && (yield* this.isGitlink({ workspaceRoot, relativePath: maybeRegistered.value.path }))) {
      const registered = location(maybeRegistered.value.path);
      if (!(yield* this.pathExists(path.join(registered.absolutePath, ".git")))) {
        yield* this.git([...(yield* this.fetchConfig(organization)), "submodule", "update", "--init", "--", registered.relativePath], workspaceRoot);
      }
      const packageName = yield* this.packageNameIn({ repo, directory: registered.absolutePath });
      yield* this.assertInPlace({ repo, packageName, relativePath: registered.relativePath });
      yield* logLoading({ repo, workspaceRoot, destination: registered.absolutePath });
      return { packageName, location: registered, outcome: LoadOutcome.AlreadyLoaded() };
    }

    const maybeCheckout = yield* this.uncommittedCheckoutOf({ repo, workspaceRoot });
    if (e.Option.isSome(maybeCheckout)) {
      const adopted = location(maybeCheckout.value);
      // After an interrupted move, losing the private creation must not turn our clone into an unrelated checkout.
      const marker = yield* this.gitAllowingFailure(["config", "--local", "--no-includes", "--get-all", ADOPTION_KEY], adopted.absolutePath);
      if (marker.exitCode !== 1 || marker.stderr !== "") {
        return yield* new BadPreconditionsError({
          cause: `Cannot resume registration of ${adopted.relativePath} without its original package creation record`,
          fix: "Restore the workspace's private creation record before retrying",
        });
      }
      const packageName = yield* this.packageNameIn({ repo, directory: adopted.absolutePath });
      yield* this.assertInPlace({ repo, packageName, relativePath: adopted.relativePath });
      yield* logLoading({ repo, workspaceRoot, destination: adopted.absolutePath });
      yield* this.stageSubmodule({ repo, workspaceRoot, scratch, relativePath: adopted.relativePath, maybeFirstCommit: e.Option.none() });
      return { packageName, location: adopted, outcome: LoadOutcome.Adopted() };
    }

    const fs = this.getDependency(e.FileSystem.FileSystem);
    const failToMove =
      (what: string) =>
      ({ message }: { readonly message: string }) =>
        BadPreconditionsError.fromInternalError(what, message);
    const staging = path.join(scratch, "clone");
    yield* this.git([...(yield* this.fetchConfig(organization)), "clone", githubHttpsUrl(repo), staging], workspaceRoot);
    const packageName = yield* this.packageNameIn({ repo, directory: staging });
    const cloned = location(packageRelativePath(packageName));
    yield* logLoading({ repo, workspaceRoot, destination: cloned.absolutePath });
    if (e.Option.isSome(yield* this.packageDirectory({ workspaceRoot, packageName }))) {
      const contents = yield* this.readDirectory(cloned.absolutePath);
      if (contents.length > 0) {
        return yield* new BadPreconditionsError({
          cause: `${cloned.relativePath} already exists and is not a checkout of ${repo.org}/${repo.repo}`,
          fix: `Move ${cloned.relativePath} away, then run this again`,
        });
      }
    }
    yield* e.pipe(
      fs.makeDirectory(path.dirname(cloned.absolutePath), { recursive: true }),
      e.Effect.mapError(failToMove(`Failed to create ${path.dirname(cloned.relativePath)}`)),
    );
    yield* e.pipe(
      fs.rename(staging, cloned.absolutePath),
      e.Effect.mapError(failToMove(`Failed to move the clone of ${repo.org}/${repo.repo} to ${cloned.relativePath}`)),
    );
    yield* this.stageSubmodule({ repo, workspaceRoot, scratch, relativePath: cloned.relativePath, maybeFirstCommit: e.Option.none() });
    return { packageName, location: cloned, outcome: LoadOutcome.Cloned() };
  }

  /** The package name in `directory`'s package.json: jive loads only packages, and the name decides where one goes. */
  private *packageNameIn({ repo, directory }: { readonly repo: RepoIdentifier; readonly directory: string }): EffectGen<string, BadPreconditionsError> {
    const maybeName = yield* this.dependencies.bun.packageName(directory);
    if (e.Option.isNone(maybeName) || !isPackageName(maybeName.value)) {
      return yield* new BadPreconditionsError({
        cause: `${repo.org}/${repo.repo} has no package.json with a valid package name, and jive keeps each repo at ${PACKAGES_DIRECTORY}/<its package name>`,
        fix: `Give ${repo.org}/${repo.repo} a package.json naming its package, then run this again`,
      });
    }
    return maybeName.value;
  }

  private *assertInPlace({
    repo,
    packageName,
    relativePath,
  }: {
    readonly repo: RepoIdentifier;
    readonly packageName: string;
    readonly relativePath: string;
  }): EffectGen<void, BadPreconditionsError> {
    const expected = packageRelativePath(packageName);
    if (relativePath !== expected) {
      return yield* new BadPreconditionsError({
        cause: `${repo.org}/${repo.repo} is at ${relativePath}, but jive keeps the package ${packageName} at ${expected}`,
        fix: `Move it with \`git mv ${relativePath} ${expected}\` (or move the checkout there), then run this again`,
      });
    }
  }

  /**
   * A git checkout of `repo` at `packages/<name>` or `packages/@<scope>/<name>` that the workspace doesn't have as a
   * submodule yet, found by its remotes' URLs.
   */
  private *uncommittedCheckoutOf(
    { repo, workspaceRoot }: { readonly repo: RepoIdentifier; readonly workspaceRoot: string },
    exclude = "",
  ): EffectGen<e.Option.Option<string>, BadPreconditionsError> {
    const candidates: Array<string> = [];
    const packagesDirectory = path.join(workspaceRoot, PACKAGES_DIRECTORY);
    if (!(yield* this.isDirectory(packagesDirectory))) return e.Option.none();
    for (const entry of (yield* this.readDirectory(packagesDirectory)).sort()) {
      const relativePath = path.posix.join(PACKAGES_DIRECTORY, entry);
      if (!entry.startsWith("@")) {
        candidates.push(relativePath);
      } else if (yield* this.isDirectory(path.join(workspaceRoot, relativePath))) {
        for (const scoped of (yield* this.readDirectory(path.join(workspaceRoot, relativePath))).sort()) candidates.push(path.posix.join(relativePath, scoped));
      }
    }
    for (const relativePath of candidates) {
      if (relativePath === exclude) continue;
      const directory = path.join(workspaceRoot, relativePath);
      if (!(yield* this.pathExists(path.join(directory, ".git")))) continue;
      if (yield* this.isGitlink({ workspaceRoot, relativePath })) continue;
      const { stdout } = yield* this.gitAllowingFailure(["config", "--local", "--get-regexp", "^remote\\..*\\.url$"], directory);
      const namesRepo = stdout.split("\n").some((line) =>
        e.Option.match(repoOfGitHubRemote(line.slice(line.indexOf(" ") + 1)), {
          onNone: () => false,
          onSome: (named) => named.equals(repo),
        }),
      );
      if (namesRepo) return e.Option.some(relativePath);
    }
    return e.Option.none();
  }

  /**
   * Registers the checkout at `relativePath` as a submodule, as `git submodule add` would, without staging anything
   * else: the index's .gitmodules gets this one entry (never the working tree's other, uncommitted edits), the index
   * gets the gitlink at the checkout's HEAD, the working tree's .gitmodules gets the entry too, the checkout's git
   * directory moves under the workspace's `.git/modules`, and the submodule is initialised in `.git/config`.
   */
  private *stageSubmodule({
    repo,
    workspaceRoot,
    scratch,
    relativePath,
    maybeFirstCommit,
  }: {
    readonly repo: RepoIdentifier;
    readonly workspaceRoot: string;
    readonly scratch: string;
    readonly relativePath: string;
    readonly maybeFirstCommit: e.Option.Option<PendingFirstCommit>;
  }): EffectGen<void, BadPreconditionsError> {
    const url = githubHttpsUrl(repo);
    const { stdout: head } = yield* e.pipe(
      e.Effect.gen(() => this.git(["rev-parse", "--verify", "HEAD"], path.join(workspaceRoot, relativePath), "capture")),
      e.Effect.mapError(() => new BadPreconditionsError({ cause: `${relativePath} has no commit yet`, fix: `Commit in ${relativePath}, then run this again` })),
    );
    if (e.Option.isSome(maybeFirstCommit)) {
      yield* this.assertFirstCommitHead({ directory: path.join(workspaceRoot, relativePath), repo, pending: maybeFirstCommit.value, commit: head.trim() });
    }
    const fields = { path: relativePath, url };
    yield* this.stageGitmodulesEntry({ workspaceRoot, staged: path.join(scratch, "gitmodules"), relativePath, fields });
    for (const [field, value] of Object.entries(fields)) {
      yield* this.git(["config", "-f", ".gitmodules", `submodule.${relativePath}.${field}`, value], workspaceRoot, "capture");
    }
    yield* this.git(["update-index", "--add", "--cacheinfo", `${GITLINK_MODE},${head.trim()},${relativePath}`], workspaceRoot, "capture");
    yield* this.git(["submodule", "absorbgitdirs", "--", relativePath], workspaceRoot, "capture");
    yield* this.git(["submodule", "init", "--", relativePath], workspaceRoot, "capture");
  }

  /** Stages the index's .gitmodules plus one entry, copied to `staged` to add it, so the working tree's copy stays out. */
  private *stageGitmodulesEntry({
    workspaceRoot,
    staged,
    relativePath,
    fields,
  }: {
    readonly workspaceRoot: string;
    readonly staged: string;
    readonly relativePath: string;
    readonly fields: Readonly<Record<string, string>>;
  }): EffectGen<void, BadPreconditionsError> {
    const { stdout: indexed } = yield* this.gitAllowingFailure(["cat-file", "blob", ":.gitmodules"], workspaceRoot);
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).writeFileString(staged, indexed),
      e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to write ${staged}`, message)),
    );
    for (const [field, value] of Object.entries(fields)) {
      yield* this.git(["config", "-f", staged, `submodule.${relativePath}.${field}`, value], workspaceRoot, "capture");
    }
    const { stdout: blob } = yield* this.git(["hash-object", "-w", staged], workspaceRoot, "capture");
    yield* this.git(["update-index", "--add", "--cacheinfo", `100644,${blob.trim()},.gitmodules`], workspaceRoot, "capture");
  }

  private *isGitlink({
    workspaceRoot,
    relativePath,
  }: {
    readonly workspaceRoot: string;
    readonly relativePath: string;
  }): EffectGen<boolean, BadPreconditionsError> {
    const { stdout } = yield* this.git(["ls-files", "--stage", "--", relativePath], workspaceRoot, "capture");
    return stdout.split("\n").some((line) => line.startsWith(`${GITLINK_MODE} `) && line.endsWith(`\t${relativePath}`));
  }

  /** `repository`'s .gitmodules entries; none when it has no .gitmodules. */
  private *submoduleEntries(repository: string): EffectGen<ReadonlyArray<SubmoduleEntry>, BadPreconditionsError> {
    if (!(yield* this.pathExists(path.join(repository, ".gitmodules")))) return [];
    const { stdout } = yield* this.gitAllowingFailure(["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.(path|url)$"], repository);
    const fields = e.Array.getSomes(
      stdout
        .split("\n")
        .map((line) =>
          e.Option.map(e.Option.fromNullOr(SUBMODULE_FIELD_LINE.exec(line.trim())), ([, name = "", field = "", value = ""]) => ({ name, field, value })),
        ),
    );
    return e.Array.getSomes(
      [...new Set(fields.map(({ name }) => name))].map((name) => {
        // The last value given counts, as it does for git.
        const maybeField = (field: string) =>
          e.Option.map(
            e.Array.findLast(fields, (one) => one.name === name && one.field === field),
            ({ value }) => value,
          );
        return e.Option.all({ name: e.Option.some(name), path: maybeField("path"), url: maybeField("url") });
      }),
    );
  }

  private *absoluteGitDirectory(repository: string): EffectGen<string, BadPreconditionsError> {
    const { stdout } = yield* this.git(["rev-parse", "--absolute-git-dir"], repository, "capture");
    return stdout.trim();
  }

  *repositoriesUnder(root: string, { includeUnconfiguredNested }: WorkspaceRepositoryScope): EffectGen<ReadonlyArray<string>, BadPreconditionsError> {
    // It grows while it is walked: what is found in one repository is looked into in its turn.
    const repositories = [root];
    for (const repository of repositories) {
      const { stdout: submodules } = yield* this.git(["submodule", "--quiet", "foreach", "pwd"], repository, "capture");
      repositories.push(
        ...submodules
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      );
      // A repository in the working tree that git doesn't track (cloned there, never added as a submodule) is listed
      // as an untracked directory: git stops at its .git.
      const { stdout: untracked } = yield* this.git(["ls-files", "--others", "--exclude-standard", "--directory"], repository, "capture");
      for (const entry of untracked
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.endsWith("/"))) {
        const directory = path.join(repository, entry);
        if (!(yield* this.pathExists(path.join(directory, ".git")))) continue;
        if (!includeUnconfiguredNested) {
          const { stdout } = yield* this.gitAllowingFailure(["config", "--local", "--get", "gpg.ssh.program"], directory);
          const program = path.basename(stdout.trim());
          if (program !== SIGNING_COMMAND_NAME && program !== SIGNING_COMMAND_NAME + ".exe") continue;
        }
        repositories.push(directory.replace(/\/$/, ""));
      }
    }
    return repositories;
  }

  *useHttpsSubmoduleUrls(repository: string): EffectGen<number, BadPreconditionsError> {
    let changed = 0;
    for (const { key, url } of yield* this.submoduleUrls(repository)) {
      const maybeRepo = repoOfGitHubRemote(url);
      if (e.Option.isNone(maybeRepo)) continue;
      const https = githubHttpsUrl(maybeRepo.value);
      if (url === https) continue;
      yield* this.git(["config", "-f", ".gitmodules", key, https], repository, "capture");
      changed += 1;
    }
    return changed;
  }

  /** `repository`'s .gitmodules URLs with their config keys; none when it has no .gitmodules, which is never created. */
  private *submoduleUrls(repository: string): EffectGen<ReadonlyArray<{ readonly key: string; readonly url: string }>, BadPreconditionsError> {
    if (!(yield* this.pathExists(path.join(repository, ".gitmodules")))) return [];
    const { stdout } = yield* this.gitAllowingFailure(["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.url$"], repository);
    return e.Array.getSomes(
      stdout.split("\n").map((line) => e.Option.map(e.Option.fromNullOr(SUBMODULE_URL_LINE.exec(line.trim())), ([, key = "", url = ""]) => ({ key, url }))),
    );
  }

  /** A recursive update would pass one organization's SSH key to every descendant. */
  private *fetchSubmodules(repository: string, resolve: ResolveGitHostOrganization): EffectGen<number, BadPreconditionsError> {
    yield* this.git(["submodule", "sync"], repository, "capture");
    const { stdout } = yield* this.git(["submodule", "status"], repository, "capture");
    const missing = e.Array.getSomes(
      stdout.split("\n").map((line) => e.Option.map(e.Option.fromNullOr(MISSING_SUBMODULE_LINE.exec(line)), ([, relativePath = ""]) => relativePath)),
    );
    if (missing.length === 0) return 0;
    const entries = yield* this.submoduleEntries(repository);
    for (const relativePath of missing) {
      const matches = entries.filter((entry) => entry.path === relativePath);
      const maybeRepo = e.Option.flatMap(e.Array.head(matches), (entry) => repoOfGitHubRemote(entry.url));
      if (matches.length !== 1 || e.Option.isNone(maybeRepo)) {
        return yield* new BadPreconditionsError({
          cause: `Cannot identify one GitHub repository for ${relativePath} in ${repository}`,
          fix: "Check the submodule path and GitHub URL in .gitmodules and try again",
        });
      }
      const organization = yield* resolve(maybeRepo.value.org);
      const fetchConfig = yield* this.fetchConfig(organization);
      yield* this.git([...fetchConfig, "submodule", "update", "--init", "--", relativePath], repository);
    }
    return missing.length;
  }

  *configureRepository({
    repository,
    settings,
  }: {
    readonly repository: string;
    readonly settings: RepositorySettings;
  }): EffectGen<void, BadPreconditionsError> {
    const config = yield* this.repositoryConfig(settings);
    yield* this.configureIdentity(repository, settings.gitIdentity);
    for (const [key, value] of Object.entries(config)) {
      yield* this.git(["config", "--local", "--", key, value], repository, "capture");
    }
  }

  /**
   * Each pass moves every .gitmodules the previous one revealed to https and checks out the submodules it names (a
   * repository git doesn't track can hold submodules of its own), until a pass does neither.
   */
  *checkOutSubmodulesOverHttps(
    root: string,
    scope: WorkspaceRepositoryScope,
    resolve: ResolveGitHostOrganization,
  ): EffectGen<{ readonly rewritten: number; readonly checkedOut: number }, BadPreconditionsError> {
    let rewritten = 0;
    let checkedOut = 0;
    for (let depth = 0; depth < MAX_SUBMODULE_DEPTH; depth += 1) {
      const repositories = yield* this.repositoriesUnder(root, scope);
      let rewrittenThisPass = 0;
      for (const repository of repositories) {
        rewrittenThisPass += yield* this.useHttpsSubmoduleUrls(repository);
      }
      let checkedOutThisPass = 0;
      for (const repository of repositories) {
        checkedOutThisPass += yield* this.fetchSubmodules(repository, resolve);
      }
      rewritten += rewrittenThisPass;
      checkedOut += checkedOutThisPass;
      if (rewrittenThisPass === 0 && checkedOutThisPass === 0) return { rewritten, checkedOut };
    }
    return yield* BadPreconditionsError.withoutFix(`Submodules under ${root} nest more than ${MAX_SUBMODULE_DEPTH} deep`);
  }

  /**
   * Git passes the organization's public key to `jive-ssh-sign` for commits and calls
   * `jive org <organization> ssh` for fetches and pushes. Both settings come from the same resolved organization.
   */
  private *repositoryConfig({ organizationKey }: RepositorySettings): EffectGen<Record<string, string>, BadPreconditionsError> {
    return {
      "gpg.format": "ssh",
      "user.signingKey": organizationKey.publicKeyFile,
      "commit.gpgSign": "true",
      "gpg.ssh.program": yield* this.installedCommand(SIGNING_COMMAND_NAME),
      ...(yield* this.sshConfig(organizationKey.organization)),
      [`url.${GITHUB_SSH}.insteadOf`]: GITHUB_HTTPS,
    };
  }

  /** A clone or missing submodule needs the same transport before it has local Git settings. */
  private *fetchConfig(organization: string): EffectGen<ReadonlyArray<string>, BadPreconditionsError> {
    return [
      ...Object.entries(yield* this.sshConfig(organization)).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
      "-c",
      `url.${GITHUB_SSH}.insteadOf=${GITHUB_HTTPS}`,
    ];
  }

  /**
   * Git runs `core.sshCommand` through a shell, so each argument needs its own quoting.
   * `ssh.variant=ssh` tells Git to pass OpenSSH options, including `-o SendEnv=GIT_PROTOCOL` for protocol v2.
   */
  private *sshConfig(organization: string): EffectGen<Record<string, string>, BadPreconditionsError> {
    if (!validOrganization(organization)) {
      return yield* new BadPreconditionsError({
        cause: "Jive could not identify the organization for this repository",
        fix: "Check the repository owner and your Jive organization access",
      });
    }
    const command = yield* this.installedCommand(TOOL_NAME);
    return {
      "core.sshCommand": `${shellQuote(command)} org ${shellQuote(organization)} ssh`,
      "ssh.variant": "ssh",
    };
  }

  private *installedCommand(commandName: string): EffectGen<string> {
    return installedCommandPath(yield* this.dependencies.OSPlatform.getExecutablePath(), commandName);
  }

  /**
   * Runs git in `cwd`, failing when it exits nonzero; "capture" returns its output instead of showing it. A command whose
   * output shows is echoed first, as the git command that does the same from where jive was started: `-C <cwd>` when
   * that differs, and each leading `-c key=value` on a line of its own.
   */
  private *git(args: ReadonlyArray<string>, cwd: string, output: "inherit" | "capture" = "inherit"): EffectGen<{ stdout: string }, BadPreconditionsError> {
    const commandLine = `git ${args.join(" ")}`;
    if (output === "inherit") {
      const optionLines: Array<ReadonlyArray<string>> = [];
      if (cwd !== (yield* this.dependencies.OSPlatform.getCurrentDirectory())) optionLines.push(["-C", cwd]);
      const settings = e.Array.takeWhile(e.Array.chunksOf(args, 2), (pair) => pair.length === 2 && e.Option.contains(e.Array.head(pair), "-c"));
      optionLines.push(...settings);
      yield* this.dependencies.commandEcho.show({ program: "git", optionLines, arguments: args.slice(settings.length * 2) });
    }
    const stdio = output === "inherit" ? "inherit" : "pipe";
    const result = yield* e.pipe(
      e.Effect.gen(() =>
        this.dependencies.OSPlatform.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: "git",
          args,
          maybeCwd: e.Option.some(cwd),
          stdout: stdio,
          stderr: stdio,
        }),
      ),
      e.Effect.mapError((message) => BadPreconditionsError.fromInternalError(`Failed to run ${commandLine}`, message)),
    );
    if (result.exitCode !== 0) {
      return yield* new BadPreconditionsError({
        cause: `${commandLine} exited with code ${result.exitCode}${result.stderr ? `:\n${result.stderr.trim()}` : ""}`,
        fix: `Fix what git reported, then run the ${TOOL_NAME} command again`,
      });
    }
    return { stdout: result.stdout };
  }

  /** For a git query whose nonzero exit means "nothing found" (`config --get` of an unset key): its output, empty then. */
  private *gitAllowingFailure(
    args: ReadonlyArray<string>,
    cwd: string,
  ): EffectGen<{ stdout: string; stderr: string; exitCode: number }, BadPreconditionsError> {
    const result = yield* e.pipe(
      e.Effect.gen(() =>
        this.dependencies.OSPlatform.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: "git",
          args,
          maybeCwd: e.Option.some(cwd),
          stdout: "pipe",
          stderr: "pipe",
        }),
      ),
      e.Effect.mapError((message) => BadPreconditionsError.fromInternalError(`Failed to run git ${args.join(" ")}`, message)),
    );
    return { stdout: result.exitCode === 0 ? result.stdout : "", stderr: result.stderr, exitCode: result.exitCode };
  }

  private *workspaceRoot(): EffectGen<string, BadPreconditionsError> {
    const { workspaceRoot } = yield* e.pipe(
      e.Effect.gen(() => this.dependencies.toolState.assertInWorkspace()),
      e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
    );
    return workspaceRoot;
  }

  private *pathExists(targetPath: string): EffectGen<boolean> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).exists(targetPath),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }

  private *isDirectory(targetPath: string): EffectGen<boolean> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).stat(targetPath),
      e.Effect.map((info) => info.type === "Directory"),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }

  private *readDirectory(directory: string): EffectGen<string[], BadPreconditionsError> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).readDirectory(directory),
      e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to read ${directory} as a directory`, message)),
    );
  }
}

/** Where `jive load` puts the repo, and in which workspace: the nearest git repository, whose level the person chose by where they ran it. */
function logLoading({ repo, workspaceRoot, destination }: { readonly repo: RepoIdentifier; readonly workspaceRoot: string; readonly destination: string }) {
  return e.Effect.log(`Loading ${repo.org}/${repo.repo} into ${destination}, in the workspace at ${workspaceRoot}`);
}
