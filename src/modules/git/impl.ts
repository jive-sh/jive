import * as e from "effect";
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
/** Under the workspace's git directory: where `load` clones a repo to read its package name, before moving it in place. */
const LOAD_STAGING_DIRECTORY = "jive-load";
/** Under the workspace's git directory: the copy of the index's .gitmodules that `load` adds its entry to. */
const STAGED_GITMODULES_FILE = "jive-load-gitmodules";
const GITLINK_MODE = "160000";
const ORGANIZATION_NAME = /^[a-z0-9][a-z0-9-]*$/;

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
  *checkSubmoduleRemoval(loaded: LoadedRepository): EffectGen<void, BadArgumentError | BadPreconditionsError> {
    yield* this.removableSubmodule(loaded);
  }

  *removeSubmodule(loaded: LoadedRepository): EffectGen<void, BadArgumentError | BadPreconditionsError> {
    // Links may have changed since preflight. Only remove the checkout we just checked, leaving Git's object store and refs intact.
    const { workspaceRoot, relativePath } = yield* this.removableSubmodule(loaded);
    yield* this.git(["rm", "--", relativePath], workspaceRoot);
  }

  private *removableSubmodule(
    loaded: LoadedRepository,
  ): EffectGen<{ readonly workspaceRoot: string; readonly relativePath: string }, BadArgumentError | BadPreconditionsError> {
    const { repo } = loaded;
    const workspaceRoot = yield* this.workspaceRoot();
    const {
      submoduleName,
      location: { relativePath, absolutePath },
    } = yield* this.loadedRepository(repo);
    const ambiguous = new BadPreconditionsError({
      cause: `Cannot identify a single safe checkout of ${repo.toString()} to unload`,
      fix: "Check the package path, Git directory and unique path and URL in .gitmodules",
    });
    const packageName = relativePath.slice(PACKAGES_DIRECTORY.length + 1);
    if (
      absolutePath !== loaded.location.absolutePath ||
      relativePath !== loaded.location.relativePath ||
      submoduleName !== loaded.submoduleName ||
      !isPackageName(packageName) ||
      packageRelativePath(packageName) !== relativePath ||
      submoduleName.split(/[\\/]/).some((part) => part === ".." || part === "." || part === "") ||
      (yield* this.repositoryRoot(workspaceRoot)) !== workspaceRoot
    ) {
      return yield* ambiguous;
    }

    // The listing used for discovery accepts Git's last value. Removal needs an unambiguous, untrimmed mapping.
    const fields = yield* this.removalQuery(workspaceRoot, ["config", "--null", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.(path|url)$"]);
    let paths = 0;
    let urls = 0;
    for (const entry of fields.split("\0")) {
      if (entry === "") continue;
      const [key = "", value = "", ...extra] = entry.split("\n");
      if (extra.length !== 0 || value !== value.trim()) return yield* ambiguous;
      if (key.endsWith(".path")) {
        const samePath = path.resolve(workspaceRoot, value) === absolutePath;
        const sameName = key === `submodule.${submoduleName}.path`;
        if (samePath !== sameName || (sameName && value !== relativePath)) return yield* ambiguous;
        if (sameName) paths++;
      } else {
        const sameRepo = e.Option.exists(repoOfGitHubRemote(value), (named) => named.equals(repo));
        const sameName = key === `submodule.${submoduleName}.url`;
        if (sameRepo !== sameName) return yield* ambiguous;
        if (sameName) urls++;
      }
    }
    if (paths !== 1 || urls !== 1) return yield* ambiguous;

    const gitDirectory = yield* this.absoluteGitDirectory(workspaceRoot);
    yield* this.checkRemovalLocks(gitDirectory);
    if ((yield* this.readDirectory(workspaceRoot)).includes(".gitmodules.lock")) return yield* removalLocked(workspaceRoot);
    const index = yield* this.removalQuery(workspaceRoot, ["ls-files", "-v", "--stage", "-z", "--", ".gitmodules", relativePath]);
    const maybeLink = e.Option.fromNullOr(/^H 100644 [0-9a-f]+ 0\t\.gitmodules\0H 160000 ([0-9a-f]+) 0\t([^\0]+)\0$/.exec(index));
    if (e.Option.isNone(maybeLink)) return yield* ambiguous;
    const [, commit = "", indexedPath = ""] = maybeLink.value;
    if (indexedPath !== relativePath) return yield* ambiguous;
    const staged = yield* this.removalQuery(workspaceRoot, [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "--ignore-submodules=none",
      "-z",
      "--",
      ".gitmodules",
      relativePath,
    ]);
    if (staged !== "") {
      return yield* new BadPreconditionsError({
        cause: `Cannot unload ${relativePath} while these workspace entries are staged: ${staged.split("\0").filter(Boolean).join(", ")}`,
        fix: `Review the staged changes with \`git diff --cached -- .gitmodules ${relativePath}\` and commit the intended workspace changes before retrying`,
      });
    }
    const changes = yield* this.removalQuery(workspaceRoot, ["status", "--porcelain=v1", "--ignore-submodules=none", "--", ".gitmodules", relativePath]);
    if (changes !== "") return yield* localWork(relativePath);
    const moduleRoot = path.join(gitDirectory, "modules");
    const directory = path.join(moduleRoot, submoduleName);
    if (!directory.startsWith(moduleRoot + path.sep) || (yield* this.absoluteGitDirectory(absolutePath)) !== directory) return yield* ambiguous;
    yield* this.checkCheckout(absolutePath, directory, commit, 0);
    return { workspaceRoot, relativePath };
  }

  private *checkCheckout(checkout: string, directory: string, commit: string, depth: number): EffectGen<void, BadPreconditionsError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    for (const target of [checkout, directory]) {
      const canonical = yield* e.pipe(
        fs.realPath(target),
        e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Cannot resolve ${target}`, message)),
      );
      if (canonical !== target) return yield* localWork(checkout);
    }
    if (depth > MAX_SUBMODULE_DEPTH || (yield* this.repositoryRoot(checkout)) !== checkout) return yield* localWork(checkout);
    yield* this.checkRemovalLocks(directory);
    const head = yield* this.removalQuery(checkout, ["rev-parse", "--verify", "HEAD"]);
    if (head.trim() !== commit) return yield* localWork(checkout);
    const status = yield* this.removalQuery(checkout, ["status", "--porcelain=v1", "--ignore-submodules=none", "--untracked-files=all", "--ignored"]);
    if (status.startsWith("!! ")) {
      return yield* new BadPreconditionsError({
        cause: `Cannot unload ${checkout} because it contains ignored files`,
        fix: "Review them with `git status --ignored` in the checkout and move any files you want to keep outside it before retrying",
      });
    }
    if (status !== "") return yield* localWork(checkout);

    // Status can hide assume-unchanged files, nested .git directories and ignored files inside a clean submodule.
    const index = yield* this.removalQuery(checkout, ["ls-files", "-v", "--stage", "-z"]);
    const files = new Map<string, e.FileSystem.File.Type>();
    const directories = new Set<string>();
    const children = new Map<string, string>();
    for (const entry of index.split("\0")) {
      if (entry === "") continue;
      const maybeEntry = e.Option.fromNullOr(/^H (100644|100755|120000|160000) ([0-9a-f]+) 0\t(.+)$/s.exec(entry));
      if (e.Option.isNone(maybeEntry)) return yield* localWork(checkout);
      const [, mode = "", oid = "", name = ""] = maybeEntry.value;
      if (name.includes("\uFFFD") || path.posix.isAbsolute(name)) return yield* localWork(checkout);
      if (mode === GITLINK_MODE) children.set(name, oid);
      else files.set(name, mode === "120000" ? "SymbolicLink" : "File");
      for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent)) directories.add(parent);
    }
    files.set(".git", "File");
    for (const parent of ["", ...directories]) {
      const entries = yield* e.pipe(
        fs.readDirectoryEntries(path.join(checkout, parent)),
        e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Cannot inspect ${checkout}`, message)),
      );
      for (const entry of entries) {
        const name = path.posix.join(parent, entry.name);
        const maybeChild = e.Option.fromUndefinedOr(children.get(name));
        if (entry.type === "Directory" && e.Option.isSome(maybeChild)) {
          const child = path.join(checkout, name);
          const gitDirectory = yield* this.absoluteGitDirectory(child);
          if (!gitDirectory.startsWith(path.join(directory, "modules") + path.sep)) return yield* localWork(child);
          yield* this.checkCheckout(child, gitDirectory, maybeChild.value, depth + 1);
        } else if (entry.type === "Directory") {
          if (directories.has(name)) continue;
          // Even an install with no dependencies can leave an empty node_modules directory.
          if (name === "node_modules" && (yield* this.readDirectory(path.join(checkout, name))).length === 0) continue;
          return yield* localWork(path.join(checkout, name));
        } else if (!e.Option.contains(e.Option.fromUndefinedOr(files.get(name)), entry.type)) {
          return yield* localWork(path.join(checkout, name));
        }
      }
    }
  }

  private *checkRemovalLocks(directory: string): EffectGen<void, BadPreconditionsError> {
    const entries = yield* this.readDirectory(directory);
    const inProgress = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START"];
    if (entries.some((name) => name.endsWith(".lock") || inProgress.includes(name))) {
      return yield* removalLocked(directory);
    }
  }

  private *removalQuery(directory: string, args: ReadonlyArray<string>): EffectGen<string, BadPreconditionsError> {
    const result = yield* this.gitAllowingFailure(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args], directory);
    if (result.exitCode !== 0 || result.stderr !== "") {
      return yield* new BadPreconditionsError({
        cause: `Git could not verify that ${directory} is safe to unload`,
        fix: "Check Git status and file permissions in that directory, then try again",
      });
    }
    return result.stdout;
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

  *loadAsSubmodule(repo: RepoIdentifier, organization: string): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    const gitDirectory = yield* this.absoluteGitDirectory(workspaceRoot);
    const staging = path.join(gitDirectory, LOAD_STAGING_DIRECTORY, repo.org, repo.repo);
    return yield* e.pipe(
      e.Effect.gen(() => this.placeAsSubmodule({ repo, organization, workspaceRoot, gitDirectory, staging })),
      // The staging clone is gone on every path: moved into place, or removed here.
      e.Effect.ensuring(
        e.pipe(
          this.getDependency(e.FileSystem.FileSystem).remove(path.join(gitDirectory, LOAD_STAGING_DIRECTORY), { recursive: true, force: true }),
          e.Effect.ignore,
        ),
      ),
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

  /**
   * Gets the repo to `packages/<its package name>` as a submodule: already there, adopted from a checkout already in
   * place, or cloned to `staging` first, since its package name decides where it goes.
   */
  private *placeAsSubmodule({
    repo,
    organization,
    workspaceRoot,
    gitDirectory,
    staging,
  }: {
    readonly repo: RepoIdentifier;
    readonly organization: string;
    readonly workspaceRoot: string;
    readonly gitDirectory: string;
    readonly staging: string;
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
      const packageName = yield* this.packageNameIn({ repo, directory: adopted.absolutePath });
      yield* this.assertInPlace({ repo, packageName, relativePath: adopted.relativePath });
      yield* logLoading({ repo, workspaceRoot, destination: adopted.absolutePath });
      yield* this.stageSubmodule({ repo, workspaceRoot, gitDirectory, relativePath: adopted.relativePath });
      return { packageName, location: adopted, outcome: LoadOutcome.Adopted() };
    }

    const fs = this.getDependency(e.FileSystem.FileSystem);
    const failToMove =
      (what: string) =>
      ({ message }: { readonly message: string }) =>
        BadPreconditionsError.fromInternalError(what, message);
    yield* e.pipe(fs.remove(staging, { recursive: true, force: true }), e.Effect.mapError(failToMove(`Failed to clear ${staging}`)));
    yield* e.pipe(fs.makeDirectory(path.dirname(staging), { recursive: true }), e.Effect.mapError(failToMove(`Failed to create ${path.dirname(staging)}`)));
    yield* this.git([...(yield* this.fetchConfig(organization)), "clone", githubHttpsUrl(repo), staging], workspaceRoot);
    const packageName = yield* this.packageNameIn({ repo, directory: staging });
    const cloned = location(packageRelativePath(packageName));
    yield* logLoading({ repo, workspaceRoot, destination: cloned.absolutePath });
    if (yield* this.pathExists(cloned.absolutePath)) {
      const contents = yield* this.readDirectory(cloned.absolutePath);
      if (contents.length > 0) {
        return yield* new BadPreconditionsError({
          cause: `${cloned.relativePath} already exists and is not a checkout of ${repo.org}/${repo.repo}`,
          fix: `Move ${cloned.relativePath} away, then run this again`,
        });
      }
      yield* e.pipe(fs.remove(cloned.absolutePath, { recursive: true }), e.Effect.mapError(failToMove(`Failed to remove the empty ${cloned.relativePath}`)));
    }
    yield* e.pipe(
      fs.makeDirectory(path.dirname(cloned.absolutePath), { recursive: true }),
      e.Effect.mapError(failToMove(`Failed to create ${path.dirname(cloned.relativePath)}`)),
    );
    yield* e.pipe(
      fs.rename(staging, cloned.absolutePath),
      e.Effect.mapError(failToMove(`Failed to move the clone of ${repo.org}/${repo.repo} to ${cloned.relativePath}`)),
    );
    yield* this.stageSubmodule({ repo, workspaceRoot, gitDirectory, relativePath: cloned.relativePath });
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
  private *uncommittedCheckoutOf({
    repo,
    workspaceRoot,
  }: {
    readonly repo: RepoIdentifier;
    readonly workspaceRoot: string;
  }): EffectGen<e.Option.Option<string>, BadPreconditionsError> {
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
    gitDirectory,
    relativePath,
  }: {
    readonly repo: RepoIdentifier;
    readonly workspaceRoot: string;
    readonly gitDirectory: string;
    readonly relativePath: string;
  }): EffectGen<void, BadPreconditionsError> {
    const url = githubHttpsUrl(repo);
    const { stdout: head } = yield* e.pipe(
      e.Effect.gen(() => this.git(["rev-parse", "--verify", "HEAD"], path.join(workspaceRoot, relativePath), "capture")),
      e.Effect.mapError(() => new BadPreconditionsError({ cause: `${relativePath} has no commit yet`, fix: `Commit in ${relativePath}, then run this again` })),
    );
    const fields = { path: relativePath, url };
    const staged = path.join(gitDirectory, STAGED_GITMODULES_FILE);
    yield* e.pipe(
      e.Effect.gen(() => this.stageGitmodulesEntry({ workspaceRoot, staged, relativePath, fields })),
      e.Effect.ensuring(e.Effect.ignore(this.getDependency(e.FileSystem.FileSystem).remove(staged, { force: true }))),
    );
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
    if (!ORGANIZATION_NAME.test(organization)) {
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

function localWork(directory: string) {
  return new BadPreconditionsError({
    cause: `Cannot unload ${directory} because the checkout or its workspace entry may contain local work`,
    fix: "Review Git status in the workspace and checkout, including ignored files and nested repositories. Save your work outside the checkout or commit it and the workspace entry before retrying",
  });
}

function removalLocked(directory: string) {
  return new BadPreconditionsError({
    cause: `A Git operation or lock in ${directory} prevents unloading`,
    fix: "Finish the Git operation and retry the unload",
  });
}

/** Where `jive load` puts the repo, and in which workspace: the nearest git repository, whose level the person chose by where they ran it. */
function logLoading({ repo, workspaceRoot, destination }: { readonly repo: RepoIdentifier; readonly workspaceRoot: string; readonly destination: string }) {
  return e.Effect.log(`Loading ${repo.org}/${repo.repo} into ${destination}, in the workspace at ${workspaceRoot}`);
}
