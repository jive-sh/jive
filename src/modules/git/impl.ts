import * as e from "effect";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { SIGNING_COMMAND_NAME, SSH_COMMAND_NAME, TOOL_NAME, installedCommandPath } from "@/constants";
import { BadArgumentError, BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { PACKAGES_DIRECTORY, isPackageName, packageRelativePath } from "@/modules/tool-state/workspace-layout";
import { shellQuote } from "@/modules/command-echo/shell-command";
import { GITHUB_HTTPS, GITHUB_SSH, githubHttpsUrl, repoOfGitHubRemote } from "./github-remote";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { GitIdentity } from "./identity";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import { repositoryId } from "@/modules/organizations/resolve-repositories";
import type { CheckoutAccess, ConfiguredRepository, OrganizationAccess } from "./organization-access";
import { Commit } from "./organization-provider-contract";
import { OrganizationConfig, gitConflict, isolatedGitOptions, transportSettings, type GitBinding, type GitLocation } from "./organization-config";
import { LoadOutcome, MAX_SUBMODULE_DEPTH, type CheckoutInventory, type CheckoutRequest, type IGit, type LoadedRepository, type LoadedSubmodule, type RepositorySettings, type WorkspaceRepositoryScope } from "./interface";

/** One line of `git submodule status`: a state character (space, -, + or U), the commit, then the path. */
const SUBMODULE_STATUS_LINE = /^([ +\-U])[0-9a-f]+ (\S+)/;
/** Git separates the key and value with a newline and terminates each record with NUL. */
const SUBMODULE_FIELD = /^submodule\.(.+)\.(path|url)\n([^\r\n]+)$/;
const isCommit = e.Schema.is(Commit);
/** Under the workspace's git directory: where `load` clones a repo to read its package name, before moving it in place. */
const LOAD_STAGING_DIRECTORY = "jive-load";
/** Under the workspace's git directory: the copy of the index's .gitmodules that `load` adds its entry to. */
const STAGED_GITMODULES_FILE = "jive-load-gitmodules";
const GITLINK_MODE = "160000";

const githubName = (repo: RepoIdentifier) => ({ owner: repo.org, name: repo.repo });
const sameRepository = (left: RepoIdentifier, right: RepoIdentifier) => repositoryId(githubName(left)) === repositoryId(githubName(right));

interface SelectedTransport extends GitBinding {
  verify(): EffectGen<void, BadPreconditionsError>;
}

/** One entry of a .gitmodules. */
interface SubmoduleEntry {
  readonly name: string;
  readonly path: string;
  readonly url: string;
}

export class GitImpl extends implementing(modules.git).uses(modules.toolState, modules.bun, modules.commandEcho, OSPlatform, e.FileSystem.FileSystem) implements IGit {
  *removeSubmodule(repoId: RepoIdentifier): EffectGen<void, BadArgumentError | BadPreconditionsError> {
    const selected = yield* this.removalTarget(repoId);
    const { workspaceRoot, gitDirectory, submoduleName, absolutePath, relativePath } = selected;
    const workspace = this.config({ directory: workspaceRoot });
    const repositories = yield* this.repositoriesUnder(workspaceRoot);
    const section = `submodule.${submoduleName}`;
    const registered = yield* e.Effect.scopedWith(scope => e.Effect.gen({ self: this }, function* () {
      const reinstalled = yield* this.dependencies.bun.unlinkPackage({
        repositories, packageDirectory: absolutePath,
        recovery: { scope, movedPackage: () => this.movedPackage({ workspaceRoot, repo: repoId }) },
      });
      // An install script can exchange two checkouts even when their names, paths and origins match.
      if (!e.Equal.equals(selected, yield* this.removalTarget(repoId))) {
        return yield* gitConflict("The selected submodule changed while unlinking the package");
      }
      const keys = yield* workspace.run(["config", "--local", "--no-includes", "--null", "--name-only", "--get-regexp", "^submodule\\."], true);
      // Let Git lock and check the index before clearing the checkout. Forced deinit would clear it first.
      yield* this.git(["--literal-pathspecs", "rm", "-f", "--", relativePath], workspaceRoot);
      if (reinstalled.length > 0) {
        yield* e.Effect.log(`${repoId.packageName()} unlinked from ${reinstalled.join(", ")}, which have their registry copy back`);
      }
      return keys.split("\0").some(key => key.slice(0, key.lastIndexOf(".")) === section);
    }));
    if (registered) yield* workspace.run(["config", "--local", "--remove-section", section]);
    yield* this.requireContainedPath({ root: gitDirectory, relativePath: "modules/" + submoduleName });
    const retained = path.join(gitDirectory, "modules", submoduleName);
    // Git may have moved an embedded .git directory here during rm.
    if (!e.Equal.equals(selected.submoduleGitDirectory, yield* this.directoryIdentity(retained))) {
      return yield* gitConflict("The submodule's Git directory changed during removal");
    }
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).remove(retained, { recursive: true, force: true }),
      e.Effect.catchTag("PlatformError", ({ message }) => e.Effect.fail(BadPreconditionsError.withoutFix(
        `Failed to remove the git directory of submodule ${relativePath}`, message,
      ))),
    );
  }

  private *movedPackage({ workspaceRoot, repo }: { readonly workspaceRoot: string; readonly repo: RepoIdentifier }): EffectGen<e.Option.Option<string>, BadPreconditionsError> {
    const entry = yield* this.registeredSubmodule({ workspaceRoot, repo });
    if (e.Option.isNone(entry)) return e.Option.none();
    yield* this.requireContainedPath({ root: workspaceRoot, relativePath: entry.value.path });
    return e.Option.some(path.join(workspaceRoot, entry.value.path));
  }

  private *directoryIdentity(directory: string) {
    const failed = () => gitConflict(`Cannot identify the directory at ${directory}`);
    const info = yield* e.pipe(this.getDependency(e.FileSystem.FileSystem).lstat(directory), e.Effect.mapError(failed));
    if (info.type !== "Directory" || e.Option.isNone(info.ino)) return yield* failed();
    return { dev: info.dev, ino: info.ino.value, birthtime: info.birthtime };
  }

  private *removalTarget(repo: RepoIdentifier) {
    const { submoduleName, location: { absolutePath, relativePath } } = yield* this.loadedRepository(repo, "unload");
    const workspaceRoot = yield* this.workspaceRoot();
    const gitDirectory = yield* this.absoluteGitDirectory(workspaceRoot);
    const actual = yield* this.absoluteGitDirectory(absolutePath);
    return {
      workspaceRoot, gitDirectory, submoduleName, absolutePath, relativePath, actual,
      workspaceIdentity: yield* this.directoryIdentity(workspaceRoot),
      workspaceGitIdentity: yield* this.directoryIdentity(gitDirectory),
      checkoutIdentity: yield* this.directoryIdentity(absolutePath),
      submoduleGitDirectory: yield* this.directoryIdentity(actual),
    };
  }

  // Deinitialized submodules can retain worktree registrations without a checkout or a .gitmodules entry.
  // Inspect both deletion roots, including nested embedded Git directories, without following symlinks.
  private *requireNoNestedWorktrees({ checkout, gitDirectory }: { readonly checkout: string; readonly gitDirectory: string }): EffectGen<void, BadPreconditionsError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const pending = [checkout, gitDirectory];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const failed = () => gitConflict(`Cannot inspect nested Git directories in ${directory}`);
      const entries = yield* e.pipe(fs.readDirectoryEntries(directory), e.Effect.mapError(failed));
      const admin = directory === gitDirectory || (entries.some(entry => entry.name === "HEAD") &&
        entries.some(entry => entry.name === "objects" || entry.name === "refs"));
      for (const entry of entries) {
        const child = path.join(directory, entry.name);
        if (admin && entry.name === "worktrees") {
          if (entry.type !== "Directory" || (yield* this.readDirectory(child)).length > 0) {
            return yield* gitConflict("The submodule's Git directory or a nested repository is shared by other working trees");
          }
        }
        if (child === gitDirectory || (admin && ["objects", "refs", "logs"].includes(entry.name))) continue;
        const type = entry.type === "Unknown" ? (yield* e.pipe(fs.lstat(child), e.Effect.mapError(failed))).type : entry.type;
        if (type === "Directory") pending.push(child);
      }
    }
  }

  *localOrgs(): EffectGen<string[], BadPreconditionsError> {
    const repositories = yield* this.loadedRepositories();
    return [...new Set(repositories.map(({ repo }) => repo.org))].sort();
  }

  *localRepos(org: string): EffectGen<RepoIdentifier[], BadArgumentError | BadPreconditionsError> {
    const repos = (yield* this.loadedRepositories()).map(({ repo }) => repo).filter(repo => repo.org === org);
    if (repos.length === 0) {
      return yield* new BadArgumentError({ argument: "org", reason: `Org @${org} does not exist in this workspace` });
    }
    return repos.sort((left, right) => left.repo.localeCompare(right.repo));
  }

  *loadedRepository(repo: RepoIdentifier, purpose: "on" | "unload" = "on"): EffectGen<LoadedRepository, BadArgumentError | BadPreconditionsError> {
    if (purpose === "unload") {
      for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG"]) {
        if (e.Option.isSome(yield* this.dependencies.OSPlatform.readEnv(name))) return yield* gitConflict(`${name} overrides the workspace`);
      }
    }
    const matches = (yield* this.loadedRepositories()).filter(loaded =>
      purpose === "unload" ? sameRepository(loaded.repo, repo) : loaded.repo.equals(repo));
    if (matches.length > 1) return yield* gitConflict("More than one submodule names this repository");
    const maybeLoaded = matches[0];
    if (maybeLoaded === undefined || !maybeLoaded.repo.equals(repo)) {
      return yield* new BadArgumentError({ argument: "repo", reason: `There is no repo "${repo.toString()}" in this workspace` });
    }
    const workspaceRoot = yield* this.workspaceRoot();
    yield* this.requireContainedPath({ root: workspaceRoot, relativePath: maybeLoaded.location.relativePath });
    if (!(yield* this.pathExists(path.join(maybeLoaded.location.absolutePath, ".git")))) {
      return yield* new BadPreconditionsError({
        cause: `${repo.toString()} is a submodule at ${maybeLoaded.location.relativePath}, but it isn't checked out`,
        fix: `Run \`${TOOL_NAME} init\`, which checks out every submodule`,
      });
    }
    if (!(yield* this.isGitlink({ workspaceRoot, relativePath: maybeLoaded.location.relativePath }))) {
      return yield* gitConflict("The selected submodule does not match the Git index");
    }
    if (purpose === "unload") {
      const { absolutePath, relativePath } = maybeLoaded.location;
      const parent = yield* this.absoluteGitDirectory(workspaceRoot);
      const modulePath = "modules/" + maybeLoaded.submoduleName;
      yield* this.requireContainedPath({ root: parent, relativePath: modulePath });
      const expected = path.join(parent, modulePath);
      const embedded = path.join(absolutePath, ".git");
      const fs = this.getDependency(e.FileSystem.FileSystem);
      const marker = yield* e.pipe(fs.lstat(embedded), e.Effect.mapError(() => gitConflict("Cannot inspect the submodule's .git")));
      if (marker.type !== "Directory" && marker.type !== "File") return yield* gitConflict("Unsafe submodule .git path");
      const actual = yield* this.absoluteGitDirectory(absolutePath);
      if ((marker.type === "Directory" && (actual !== embedded || (yield* this.pathExists(expected)))) ||
          (marker.type === "File" && actual !== expected)) {
        return yield* gitConflict("The submodule name does not match its Git directory");
      }
      if ((yield* this.repositoryRoot(workspaceRoot)) !== workspaceRoot || (yield* this.repositoryRoot(absolutePath)) !== absolutePath) {
        return yield* gitConflict("The selected submodule or workspace has a different working tree");
      }
      const workspace = this.config({ directory: workspaceRoot });
      // Compare the complete file, including unrelated edits, even when Git's stat cache marks it unchanged.
      const indexed = yield* workspace.run(["ls-files", "--stage", "--", ".gitmodules"]);
      const blob = /^100(?:644|755) ([0-9a-f]+) 0\t\.gitmodules\n$/.exec(indexed);
      const working = (yield* workspace.run(["hash-object", "--no-filters", "--", ".gitmodules"])).trim();
      if (!blob || blob[1] !== working) {
        return yield* new BadPreconditionsError({
          cause: "The working .gitmodules does not match the Git index",
          fix: "Review and stage or stash your .gitmodules changes before unloading",
        });
      }
      const checkout = this.config({ directory: absolutePath });
      yield* checkout.requireOrigin(githubName(repo));
      for (const options of [[], ["--push"]]) {
        const destination = yield* checkout.run(["remote", "get-url", "--all", ...options, "origin"]);
        const url = destination.replace(/\r?\n$/, "");
        if (url !== url.trim() || /[\r\n]/.test(url) || !e.Option.exists(repoOfGitHubRemote(url), named => sameRepository(named, repo))) {
          return yield* gitConflict("The checkout has a different effective origin");
        }
      }
      const worktrees = yield* checkout.run(["worktree", "list", "--porcelain", "-z"]);
      if (worktrees.split("\0").filter(field => field.startsWith("worktree ")).length !== 1) {
        return yield* gitConflict("The submodule's Git directory is shared by other working trees");
      }
      yield* this.requireNoNestedWorktrees({ checkout: absolutePath, gitDirectory: actual });
      const maybePackage = yield* this.dependencies.bun.packageName(absolutePath);
      if (e.Option.exists(maybePackage, name => !isPackageName(name))) return yield* gitConflict("Unsafe package name for unlinking");
      const config = (yield* workspace.run(["rev-parse", "--path-format=absolute", "--git-path", "config"])).trim();
      for (const file of [path.join(workspaceRoot, ".gitmodules"), config]) {
        const entry = yield* e.Effect.result(fs.lstat(file + ".lock"));
        if (e.Result.isSuccess(entry) || entry.failure.reason._tag !== "NotFound") return yield* gitConflict(`Cannot safely update ${file}`);
      }
      for (const directory of [workspaceRoot, path.dirname(config), path.dirname(absolutePath), path.dirname(actual)]) {
        yield* e.pipe(fs.access(directory, { writable: true }), e.Effect.mapError(() => gitConflict(`Cannot write to ${directory}`)));
      }
      // Even a dry run without --cached can move an embedded .git directory into the superproject.
      yield* e.pipe(
        e.Effect.gen(() => workspace.run(["--literal-pathspecs", "rm", "--cached", "--dry-run", "-f", "--", relativePath])),
        e.Effect.mapError(() => gitConflict("Git cannot remove the selected submodule from the index")),
      );
    }
    return maybeLoaded;
  }

  *loadAsSubmodule({ repo, access }: Parameters<IGit["loadAsSubmodule"]>[0]): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    const gitDirectory = yield* this.absoluteGitDirectory(workspaceRoot);
    const staging = path.join(gitDirectory, LOAD_STAGING_DIRECTORY, repo.org, repo.repo);
    return yield* e.pipe(
      e.Effect.gen(() => this.placeAsSubmodule({ repo, workspaceRoot, gitDirectory, staging, access })),
      // The staging clone is gone on every path: moved into place, or removed here.
      e.Effect.ensuring(e.pipe(
        this.getDependency(e.FileSystem.FileSystem).remove(path.join(gitDirectory, LOAD_STAGING_DIRECTORY), { recursive: true, force: true }),
        e.Effect.ignore,
      )),
    );
  }

  *clone({ repo, directory, access }: Parameters<IGit["clone"]>[0]): ReturnType<IGit["clone"]> {
    if (access._tag === "Account") {
      yield* this.git([...yield* this.fetchConfig(), "clone", githubHttpsUrl(repo), directory], path.dirname(directory));
      return;
    }
    const selected = yield* this.selectedTransport({ repo, access });
    const git = yield* this.newOrganizationRepository({ directory, selected });
    yield* this.fetchOrganization({ git, selected, refs: [] });
    yield* git.run(["--no-lazy-fetch", "remote", "set-head", "origin", "--auto"]);
    const head = (yield* git.run(["symbolic-ref", "refs/remotes/origin/HEAD"])).trim();
    const prefix = "refs/remotes/origin/";
    if (!head.startsWith(prefix)) return yield* gitConflict("Cannot identify the default branch of the repository");
    const commit = (yield* git.run(["--no-lazy-fetch", "rev-parse", "--verify", head])).trim();
    if (!e.Option.exists(access.maybeCheckout, checkout => checkout.includes({ repository: githubName(repo), commit, kind: "clone" }))) {
      return yield* gitConflict("The default branch changed after organization selection");
    }
    yield* git.run(["--no-lazy-fetch", "checkout", "--no-recurse-submodules", "-b", head.slice(prefix.length), "--track", head]);
  }

  private config(location: GitLocation) {
    return new OrganizationConfig(this.dependencies.OSPlatform, location);
  }

  *checkoutInventory(request: CheckoutRequest): ReturnType<IGit["checkoutInventory"]> {
    const repositories: GitHubRepositoryName[] = [];
    const existing: Array<CheckoutInventory["existing"][number]> = [];
    const fetches: Array<CheckoutInventory["fetches"][number]> = [];
    let root = request.root;
    if (request._tag === "Load") {
      const { repo } = request;
      const repository = { owner: repo.org, name: repo.repo };
      repositories.push(repository);
      const directory = e.Option.isSome(root) ? root.value : yield* this.dependencies.OSPlatform.getCurrentDirectory();
      if (e.Option.isNone(root)) {
        fetches.push({ directory, repository, maybeCommit: e.Option.none() });
        return { repositories, existing, fetches };
      }
      const registered = yield* this.registeredSubmodule({ workspaceRoot: directory, repo });
      if (e.Option.isSome(registered)) {
        const location = yield* this.submoduleLocation({ root: directory, entry: registered.value });
        if (location.retained || !(yield* this.pathExists(path.join(location.directory, ".git")))) {
          if (location.retained) {
            yield* this.config(location).requireOrigin(repository);
            existing.push({ location, maybeOrigin: e.Option.some(repository) });
          }
          const commit = yield* this.indexedCommit({ directory, entry: registered.value });
          fetches.push({ directory, repository, maybeCommit: e.Option.some(commit) });
          return { repositories, existing, fetches };
        }
        root = e.Option.some(location.directory);
      } else {
        const checkout = yield* this.uncommittedCheckoutOf({ repo, workspaceRoot: directory });
        if (e.Option.isNone(checkout)) {
          fetches.push({ directory, repository, maybeCommit: e.Option.none() });
          return { repositories, existing, fetches };
        }
        root = e.Option.some(path.join(directory, checkout.value));
      }
    }
    if (e.Option.isNone(root)) return { repositories, existing, fetches };
    if (request._tag === "Load") yield* this.config({ directory: root.value }).requireOrigin(githubName(request.repo));
    const scope = request._tag === "Init" ? request.scope : { organization: true };
    for (const directory of yield* this.repositoriesUnder(root.value, scope)) {
      const maybeOrigin = yield* this.config({ directory }).origin();
      existing.push({ location: { directory }, maybeOrigin });
      if (e.Option.isSome(maybeOrigin)) repositories.push(maybeOrigin.value);
      for (const entry of yield* this.submoduleEntries(directory)) {
        if (!(yield* this.isGitlink({ workspaceRoot: directory, relativePath: entry.path }))) continue;
        const location = yield* this.submoduleLocation({ root: directory, entry });
        const named = repoOfGitHubRemote(entry.url);
        if (e.Option.isNone(named)) return yield* gitConflict("No verified GitHub submodule URL");
        const repository = { owner: named.value.org, name: named.value.repo };
        if (yield* this.pathExists(path.join(location.directory, ".git"))) {
          yield* this.config(location).requireOrigin(repository);
          continue;
        }
        if (location.retained) {
          yield* this.config(location).requireOrigin(repository);
          existing.push({ location, maybeOrigin: e.Option.some(repository) });
        }
        repositories.push(repository);
        const commit = yield* this.indexedCommit({ directory, entry });
        fetches.push({ directory, repository, maybeCommit: e.Option.some(commit) });
      }
    }
    return { repositories, existing, fetches };
  }

  private *submoduleLocation({ root, entry }: { readonly root: string; readonly entry: SubmoduleEntry }): EffectGen<GitLocation, BadPreconditionsError> {
    const directory = path.join(root, entry.path);
    yield* this.requireContainedPath({ root, relativePath: entry.path });
    if (yield* this.pathExists(path.join(directory, ".git"))) return { directory };
    const parentGitDirectory = yield* this.absoluteGitDirectory(root);
    yield* this.requireContainedPath({ root: parentGitDirectory, relativePath: "modules/" + entry.name });
    const gitDirectory = path.join(parentGitDirectory, "modules", entry.name);
    return (yield* this.pathExists(gitDirectory)) ? { directory, retained: { gitDirectory, parent: root } } : { directory };
  }

  /** A cached commit can still require blobs from a different remote during checkout. */
  private *requireFullClone(git: OrganizationConfig): EffectGen<void, BadPreconditionsError> {
    const config = ["--no-lazy-fetch", "config", "--includes", "--null"];
    const partial = yield* git.run([...config, "--name-only", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.partialclonefilter)$"], true);
    const promisors = yield* git.run([...config, "--type=bool", "--get-regexp", "^remote\\..*\\.promisor$"], true);
    if (partial || promisors.split("\0").some(record => record.endsWith("\ntrue"))) {
      return yield* gitConflict("Organization checkout requires a full clone without promisor remotes in " + git.location.directory);
    }
  }

  private *registeredSubmodule({ workspaceRoot, repo }: { readonly workspaceRoot: string; readonly repo: RepoIdentifier }) {
    for (const entry of yield* this.submoduleEntries(workspaceRoot)) {
      if (e.Option.exists(repoOfGitHubRemote(entry.url), (named) => sameRepository(named, repo)) &&
          (yield* this.isGitlink({ workspaceRoot, relativePath: entry.path }))) return e.Option.some(entry);
    }
    return e.Option.none<SubmoduleEntry>();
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

  *createRepository(directory: string): EffectGen<void, BadPreconditionsError> {
    yield* this.git(["init", "-b", "main"], directory, "capture");
  }

  /** The workspace's submodules whose URL names a GitHub repo, from its root .gitmodules. */
  private *loadedRepositories(): EffectGen<ReadonlyArray<LoadedRepository>, BadPreconditionsError> {
    const workspaceRoot = yield* this.workspaceRoot();
    return (yield* this.submoduleEntries(workspaceRoot)).flatMap(({ name, path: relativePath, url }) => e.Option.toArray(e.Option.map(
      repoOfGitHubRemote(url),
      (repo): LoadedRepository => ({ repo, submoduleName: name, location: { relativePath, absolutePath: path.join(workspaceRoot, relativePath) } }),
    )));
  }

  /**
   * Gets the repo to `packages/<its package name>` as a submodule: already there, adopted from a checkout already in
   * place, or cloned to `staging` first, since its package name decides where it goes.
   */
  private *placeAsSubmodule({ repo, workspaceRoot, gitDirectory, staging, access }: {
    readonly access: CheckoutAccess;
    readonly repo: RepoIdentifier;
    readonly workspaceRoot: string;
    readonly gitDirectory: string;
    readonly staging: string;
  }): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError> {
    const location = (relativePath: string) => ({ relativePath, absolutePath: path.join(workspaceRoot, relativePath) });
    const maybeRegistered = yield* this.registeredSubmodule({ workspaceRoot, repo });
    if (e.Option.isSome(maybeRegistered)) {
      const registered = location(maybeRegistered.value.path);
      if (!(yield* this.pathExists(path.join(registered.absolutePath, ".git")))) {
        if (access._tag === "Account") {
          yield* this.git([...yield* this.fetchConfig(), "submodule", "update", "--init", "--", registered.relativePath], workspaceRoot);
        } else {
          yield* this.checkoutOrganizationSubmodule({ access, entry: maybeRegistered.value, root: workspaceRoot });
        }
      }
      if (access._tag === "Organization") yield* this.config({ directory: registered.absolutePath }).requireOrigin(githubName(repo));
      const packageName = yield* this.packageNameIn({ repo, directory: registered.absolutePath });
      yield* this.assertInPlace({ repo, packageName, relativePath: registered.relativePath });
      yield* logLoading({ repo, workspaceRoot, destination: registered.absolutePath });
      return { packageName, location: registered, outcome: LoadOutcome.AlreadyLoaded() };
    }

    if (access._tag === "Organization") yield* this.config({ directory: workspaceRoot }).requireNoConfiguredHooks();
    const maybeCheckout = yield* this.uncommittedCheckoutOf({ repo, workspaceRoot });
    if (e.Option.isSome(maybeCheckout)) {
      const adopted = location(maybeCheckout.value);
      if (access._tag === "Organization") yield* this.config({ directory: adopted.absolutePath }).requireOrigin(githubName(repo));
      const packageName = yield* this.packageNameIn({ repo, directory: adopted.absolutePath });
      yield* this.assertInPlace({ repo, packageName, relativePath: adopted.relativePath });
      yield* logLoading({ repo, workspaceRoot, destination: adopted.absolutePath });
      if (access._tag === "Organization") {
        yield* this.config({ directory: adopted.absolutePath }).bind(yield* this.selectedTransport({ access, repo }));
      }
      yield* this.stageSubmodule({ repo, workspaceRoot, gitDirectory, relativePath: adopted.relativePath, access });
      return { packageName, location: adopted, outcome: LoadOutcome.Adopted() };
    }

    const fs = this.getDependency(e.FileSystem.FileSystem);
    const failToMove = (what: string) => ({ message }: { readonly message: string }) => BadPreconditionsError.withoutFix(what, message);
    yield* e.pipe(fs.remove(staging, { recursive: true, force: true }), e.Effect.mapError(failToMove(`Failed to clear ${staging}`)));
    yield* e.pipe(fs.makeDirectory(path.dirname(staging), { recursive: true }), e.Effect.mapError(failToMove(`Failed to create ${path.dirname(staging)}`)));
    if (access._tag === "Account") {
      yield* this.git([...yield* this.fetchConfig(), "clone", githubHttpsUrl(repo), staging], workspaceRoot);
    } else {
      yield* this.clone({ repo, access, directory: staging });
    }
    const packageName = yield* this.packageNameIn({ repo, directory: staging });
    const cloned = location(packageRelativePath(packageName));
    yield* this.requireContainedPath({ root: workspaceRoot, relativePath: cloned.relativePath });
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
    yield* e.pipe(fs.makeDirectory(path.dirname(cloned.absolutePath), { recursive: true }), e.Effect.mapError(failToMove(`Failed to create ${path.dirname(cloned.relativePath)}`)));
    yield* e.pipe(fs.rename(staging, cloned.absolutePath), e.Effect.mapError(failToMove(`Failed to move the clone of ${repo.org}/${repo.repo} to ${cloned.relativePath}`)));
    yield* this.stageSubmodule({ repo, workspaceRoot, gitDirectory, relativePath: cloned.relativePath, access });
    return { packageName, location: cloned, outcome: LoadOutcome.Cloned() };
  }

  private *requireContainedPath({ root, relativePath }: { readonly root: string; readonly relativePath: string }): EffectGen<void, BadPreconditionsError> {
    const parts = relativePath.split("/");
    const failure = () => gitConflict("A checkout path or submodule name is unsafe");
    if (path.isAbsolute(relativePath) || /[\\:\0\r\n]/.test(relativePath) ||
        parts.some(part => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) return yield* failure();
    const fs = this.getDependency(e.FileSystem.FileSystem);
    let current = root;
    for (const part of parts) {
      current = path.join(current, part);
      const entry = yield* e.Effect.result(fs.lstat(current));
      if (e.Result.isFailure(entry)) {
        if (entry.failure.reason._tag === "NotFound") return;
        return yield* failure();
      }
      if (entry.success.type !== "Directory") return yield* failure();
    }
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

  private *assertInPlace({ repo, packageName, relativePath }: { readonly repo: RepoIdentifier; readonly packageName: string; readonly relativePath: string }): EffectGen<void, BadPreconditionsError> {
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
  private *uncommittedCheckoutOf({ repo, workspaceRoot }: { readonly repo: RepoIdentifier; readonly workspaceRoot: string }): EffectGen<e.Option.Option<string>, BadPreconditionsError> {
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
      const namesRepo = stdout.split("\n").some(line => e.Option.match(repoOfGitHubRemote(line.slice(line.indexOf(" ") + 1)), {
        onNone: () => false,
        onSome: (named) => sameRepository(named, repo),
      }));
      if (namesRepo) {
        yield* this.requireContainedPath({ root: workspaceRoot, relativePath });
        return e.Option.some(relativePath);
      }
    }
    return e.Option.none();
  }

  /**
   * Registers the checkout at `relativePath` as a submodule, as `git submodule add` would, without staging anything
   * else: the index's .gitmodules gets this one entry (never the working tree's other, uncommitted edits), the index
   * gets the gitlink at the checkout's HEAD, the working tree's .gitmodules gets the entry too, the checkout's git
   * directory moves under the workspace's `.git/modules`, and the submodule is initialised in `.git/config`.
   */
  private *stageSubmodule({ repo, workspaceRoot, gitDirectory, relativePath, access }: {
    readonly access: CheckoutAccess;
    readonly repo: RepoIdentifier;
    readonly workspaceRoot: string;
    readonly gitDirectory: string;
    readonly relativePath: string;
  }): EffectGen<void, BadPreconditionsError> {
    const url = githubHttpsUrl(repo);
    const options = access._tag === "Organization" ? ["--no-lazy-fetch", ...isolatedGitOptions] : [];
    const { stdout: head } = yield* e.pipe(
      e.Effect.gen(() => this.git([...options, "rev-parse", "--verify", "HEAD"], path.join(workspaceRoot, relativePath), "capture")),
      e.Effect.mapError(() => new BadPreconditionsError({ cause: `${relativePath} has no commit yet`, fix: `Commit in ${relativePath}, then run this again` })),
    );
    const fields = { path: relativePath, url };
    const staged = path.join(gitDirectory, STAGED_GITMODULES_FILE);
    yield* e.pipe(
      e.Effect.gen(() => this.stageGitmodulesEntry({ workspaceRoot, staged, relativePath, fields, options })),
      e.Effect.ensuring(e.Effect.ignore(this.getDependency(e.FileSystem.FileSystem).remove(staged, { force: true }))),
    );
    for (const [field, value] of Object.entries(fields)) {
      yield* this.git(["config", "-f", ".gitmodules", `submodule.${relativePath}.${field}`, value], workspaceRoot, "capture");
    }
    yield* this.git([...options, "update-index", "--add", "--cacheinfo", `${GITLINK_MODE},${head.trim()},${relativePath}`], workspaceRoot, "capture");
    yield* this.git([...options, "--literal-pathspecs", "submodule", "absorbgitdirs", "--", relativePath], workspaceRoot, "capture");
    yield* this.git([...options, "--literal-pathspecs", "submodule", "init", "--", relativePath], workspaceRoot, "capture");
  }

  /** Stages the index's .gitmodules plus one entry, copied to `staged` to add it, so the working tree's copy stays out. */
  private *stageGitmodulesEntry({ workspaceRoot, staged, relativePath, fields, options }: {
    readonly options: ReadonlyArray<string>;
    readonly workspaceRoot: string;
    readonly staged: string;
    readonly relativePath: string;
    readonly fields: Readonly<Record<string, string>>;
  }): EffectGen<void, BadPreconditionsError> {
    const git = this.config({ directory: workspaceRoot });
    const fetchOptions = options.length ? ["--no-lazy-fetch"] : [];
    const entry = yield* git.run([...fetchOptions, "ls-files", "--stage", "--", ".gitmodules"]);
    if (entry && !/^100(?:644|755) [0-9a-f]+ 0\t\.gitmodules\n$/.test(entry)) {
      return yield* gitConflict("The indexed .gitmodules is not a regular, unconflicted file");
    }
    const indexed = entry ? yield* git.run([...fetchOptions, "cat-file", "blob", ":.gitmodules"]) : "";
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).writeFileString(staged, indexed),
      e.Effect.mapError(({ message }) => BadPreconditionsError.withoutFix(`Failed to write ${staged}`, message)),
    );
    for (const [field, value] of Object.entries(fields)) {
      yield* this.git(["config", "-f", staged, `submodule.${relativePath}.${field}`, value], workspaceRoot, "capture");
    }
    const { stdout: blob } = yield* this.git(["hash-object", "--no-filters", "-w", staged], workspaceRoot, "capture");
    yield* this.git([...options, "update-index", "--add", "--cacheinfo", `100644,${blob.trim()},.gitmodules`], workspaceRoot, "capture");
  }

  private *isGitlink({ workspaceRoot, relativePath }: { readonly workspaceRoot: string; readonly relativePath: string }): EffectGen<boolean, BadPreconditionsError> {
    const stdout = yield* this.config({ directory: workspaceRoot }).run(["--literal-pathspecs", "ls-files", "--stage", "-z", "--", relativePath]);
    return stdout.split("\0").some(line => line.startsWith(`${GITLINK_MODE} `) && line.endsWith(` 0\t${relativePath}`));
  }

  /** `repository`'s .gitmodules entries; none when it has no .gitmodules. */
  private *submoduleEntries(repository: string): EffectGen<ReadonlyArray<SubmoduleEntry>, BadPreconditionsError> {
    if (!(yield* this.pathExists(path.join(repository, ".gitmodules")))) return [];
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const metadata = yield* e.pipe(fs.lstat(path.join(repository, ".gitmodules")), e.Effect.mapError(() => gitConflict("Cannot read .gitmodules")));
    if (metadata.type !== "File") return yield* gitConflict("Expected .gitmodules to be a regular file");
    const stdout = yield* this.config({ directory: repository }).run(["config", "-f", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.(path|url)$"], true);
    const fieldsByName = new Map<string, { path?: string; url?: string }>();
    const paths = new Set<string>();
    for (const record of stdout.split("\0")) {
      if (!record) continue;
      const match = SUBMODULE_FIELD.exec(record);
      if (match === null) return yield* gitConflict("Invalid submodule name, path or URL in .gitmodules");
      const name = match[1]!;
      const field = match[2]!;
      const value = match[3]!;
      const fields = fieldsByName.get(name) ?? {};
      if (Object.hasOwn(fields, field) || (field === "path" && paths.has(value))) {
        return yield* gitConflict("Ambiguous submodule path or URL in .gitmodules");
      }
      if (field === "path") paths.add(value);
      fieldsByName.set(name, { ...fields, [field]: value });
    }
    return [...fieldsByName].flatMap(([name, fields]) =>
      fields.path !== undefined && fields.url !== undefined ? [{ name, path: fields.path, url: fields.url }] : []);
  }

  private *absoluteGitDirectory(repository: string): EffectGen<string, BadPreconditionsError> {
    const { stdout } = yield* this.git(["rev-parse", "--absolute-git-dir"], repository, "capture");
    return stdout.trim();
  }

  *repositoriesUnder(root: string, { includeUnconfiguredNested = true, organization = false }: WorkspaceRepositoryScope = {}): EffectGen<ReadonlyArray<string>, BadPreconditionsError> {
    const repositories: Array<string> = [];
    const pending = [root];
    while (pending.length > 0) {
      const repository = pending.shift()!;
      repositories.push(repository);
      const git = this.config({ directory: repository });
      if (organization) {
        const indexed = yield* git.run(["--no-lazy-fetch", "ls-files", "--stage", "-z"]);
        const entries = yield* this.submoduleEntries(repository);
        for (const line of indexed.split("\0")) {
          if (!line.startsWith(GITLINK_MODE + " ")) continue;
          const relativePath = line.slice(line.indexOf("\t") + 1);
          if (!line.includes(" 0\t") || !entries.some(entry => entry.path === relativePath)) {
            return yield* gitConflict("A gitlink has no unambiguous entry in .gitmodules");
          }
          yield* this.requireContainedPath({ root: repository, relativePath });
          const directory = path.join(repository, relativePath);
          if (yield* this.pathExists(path.join(directory, ".git"))) pending.push(directory);
        }
      } else {
        const { stdout: submodules } = yield* this.git(["submodule", "--quiet", "foreach", "pwd"], repository, "capture");
        pending.push(...submodules.split("\n").map(line => line.trim()).filter(Boolean));
      }
      // An install script can use a nested checkout even when Git ignores it or collapses its parent directory.
      const untracked = yield* git.run(organization
        ? ["--no-lazy-fetch", "ls-files", "--others", "-z"]
        : ["ls-files", "--others", "--exclude-standard", "-z", "--directory"]);
      for (const entry of untracked.split("\0").filter(line => line.endsWith("/"))) {
        const directory = path.join(repository, entry);
        if (!(yield* this.pathExists(path.join(directory, ".git")))) continue;
        if (organization) yield* this.requireContainedPath({ root: repository, relativePath: entry.slice(0, -1) });
        if (!includeUnconfiguredNested) {
          const { stdout } = yield* this.gitAllowingFailure(["config", "--local", "--get", "gpg.ssh.program"], directory);
          const program = path.basename(stdout.trim());
          if (program !== SIGNING_COMMAND_NAME && program !== (SIGNING_COMMAND_NAME + ".exe")) continue;
        }
        pending.push(directory.replace(/\/$/, ""));
      }
    }
    return repositories;
  }

  *useHttpsSubmoduleUrls(repository: string): EffectGen<number, BadPreconditionsError> {
    return yield* this.rewriteSubmoduleUrls({ repository });
  }

  private *rewriteSubmoduleUrls({ repository, access }: {
    readonly repository: string;
    readonly access?: CheckoutAccess;
  }): EffectGen<number, BadPreconditionsError> {
    if (access?._tag === "Organization" && access.skippedDirectories.has(repository)) return 0;
    let changed = 0;
    for (const { name, url } of yield* this.submoduleEntries(repository)) {
      const maybeRepo = repoOfGitHubRemote(url);
      if (e.Option.isNone(maybeRepo)) continue;
      if (access?._tag === "Organization" && !access.bindings.has(repositoryId(githubName(maybeRepo.value)))) continue;
      const https = githubHttpsUrl(maybeRepo.value);
      if (url === https) continue;
      yield* this.config({ directory: repository }).run(["config", "-f", ".gitmodules", `submodule.${name}.url`, https]);
      changed += 1;
    }
    return changed;
  }

  /** Returns how many submodules it checked out. */
  private *fetchSubmodules({ root, access }: { readonly root: string; readonly access: CheckoutAccess }): EffectGen<number, BadPreconditionsError> {
    let checkedOut = 0;
    if (access._tag === "Organization") {
      // Each pass discovers the next level. Recursive sync would overwrite selected origins.
      for (const entry of yield* this.submoduleEntries(root)) {
        if (!(yield* this.isGitlink({ workspaceRoot: root, relativePath: entry.path }))) continue;
        if (yield* this.pathExists(path.join(root, entry.path, ".git"))) continue;
        if (yield* this.checkoutOrganizationSubmodule({ access, root, entry })) checkedOut++;
      }
      return checkedOut;
    }
    const fetchConfig = yield* this.fetchConfig();
    yield* this.git([...fetchConfig, "submodule", "sync", "--recursive"], root, "capture");
    for (let depth = 0; depth < MAX_SUBMODULE_DEPTH; depth += 1) {
      // Only submodules not checked out (status "-"): `submodule update` on one already checked out would move its HEAD.
      const { stdout } = yield* this.git(["submodule", "status", "--recursive"], root, "capture");
      const missing = stdout.split("\n").flatMap((line) => {
        const match = SUBMODULE_STATUS_LINE.exec(line);
        return match !== null && match[1] === "-" ? [match[2]!] : [];
      });
      if (missing.length === 0) return checkedOut;
      checkedOut += missing.length;
      for (const relativePath of missing) {
        const parent = path.join(root, path.dirname(relativePath));
        const parentRoot = yield* this.repositoryRoot(parent);
        const localPath = path.relative(parentRoot, path.join(root, relativePath));
        yield* this.git([...fetchConfig, "submodule", "update", "--init", "--", localPath], parentRoot);
      }
    }
    return yield* BadPreconditionsError.withoutFix(`Submodules under ${root} nest more than ${MAX_SUBMODULE_DEPTH} deep`);
  }

  *configureRepository({ repository, settings }: { readonly repository: string; readonly settings: RepositorySettings }): EffectGen<void, BadPreconditionsError> {
    if (settings._tag === "Organization") {
      const git = this.config({ directory: repository });
      const maybeOrigin = yield* git.origin();
      // Only prepareOrganizationCheckout can confirm revocation for an existing checkout.
      if (e.Option.isNone(maybeOrigin)) return;
      const id = repositoryId(maybeOrigin.value);
      if (settings.unowned.has(id)) return;
      const binding = settings.bindings.get(id);
      if (!binding) return yield* gitConflict("A repository appeared after organization selection");
      yield* this.verifyBinding({ access: settings, binding });
      yield* git.bind({ binding, sshProgram: settings.sshProgram });
      yield* e.Effect.log(`Configured ${id} with ${binding.organization} / ${binding.connectionId}`);
      return;
    }
    const config = {
      "user.name": settings.gitIdentity.name,
      "user.email": settings.gitIdentity.email,
      "gpg.format": "ssh",
      "user.signingKey": settings.accountKey.publicKeyFile,
      "commit.gpgSign": "true",
      "gpg.ssh.program": yield* this.installedCommand(SIGNING_COMMAND_NAME),
      ...yield* this.sshConfig(),
      [`url.${GITHUB_SSH}.insteadOf`]: GITHUB_HTTPS,
    };
    for (const [key, value] of Object.entries(config)) {
      const options = key === "user.name" || key === "user.email" ? ["--replace-all"] : [];
      yield* this.git(["config", "--local", ...options, "--", key, value], repository, "capture");
    }
  }

  /**
   * Each pass moves every .gitmodules the previous one revealed to https and checks out the submodules it names (a
   * repository git doesn't track can hold submodules of its own), until a pass does neither.
   */
  *checkOutSubmodulesOverHttps({ root, scope, access }: Parameters<IGit["checkOutSubmodulesOverHttps"]>[0]): EffectGen<{ readonly rewritten: number; readonly checkedOut: number }, BadPreconditionsError> {
    let rewritten = 0;
    let checkedOut = 0;
    for (let depth = 0; depth < MAX_SUBMODULE_DEPTH; depth += 1) {
      const repositories = yield* this.repositoriesUnder(root, scope);
      let rewrittenThisPass = 0;
      for (const repository of repositories) {
        rewrittenThisPass += yield* this.rewriteSubmoduleUrls({ repository, access });
      }
      let checkedOutThisPass = 0;
      for (const repository of repositories) {
        checkedOutThisPass += yield* this.fetchSubmodules({ root: repository, access });
      }
      rewritten += rewrittenThisPass;
      checkedOut += checkedOutThisPass;
      if (rewrittenThisPass === 0 && checkedOutThisPass === 0) return { rewritten, checkedOut };
    }
    return yield* BadPreconditionsError.withoutFix(`Submodules under ${root} nest more than ${MAX_SUBMODULE_DEPTH} deep`);
  }

  private *verifyBinding({ access, binding }: { readonly access: OrganizationAccess; readonly binding: ConfiguredRepository }) {
    const { maybeCheckout } = access;
    if (e.Option.isNone(maybeCheckout)) return yield* gitConflict("Missing organization checkout inventory");
    const homeDirectory = yield* this.dependencies.OSPlatform.getHomeDirectory();
    yield* e.pipe(
      e.Effect.gen(() => maybeCheckout.value.verify({ binding, homeDirectory })),
      e.Effect.provideService(e.FileSystem.FileSystem, this.getDependency(e.FileSystem.FileSystem)),
    );
  }

  private *selectedTransport({ repo, access }: { readonly repo: RepoIdentifier; readonly access: OrganizationAccess }): EffectGen<SelectedTransport, BadPreconditionsError> {
    const id = repositoryId(githubName(repo));
    const binding = access.bindings.get(id);
    if (!binding) return yield* gitConflict(`No authorized Git transport for ${id}`);
    const verify = () => this.verifyBinding({ access, binding });
    yield* verify();
    return { binding, sshProgram: access.sshProgram, verify };
  }

  /** Create the destination first so Git can resolve conditional includes for its actual Git directory before fetching. */
  private *newOrganizationRepository({ directory, selected }: { readonly directory: string; readonly selected: SelectedTransport }) {
    if (yield* this.pathExists(directory)) {
      if ((yield* this.readDirectory(directory)).length > 0) return yield* gitConflict(`The directory ${directory} is not empty`);
    } else {
      yield* e.pipe(
        this.getDependency(e.FileSystem.FileSystem).makeDirectory(directory, { recursive: true }),
        e.Effect.mapError(() => gitConflict(`Cannot create ${directory}`)),
      );
    }
    const git = this.config({ directory });
    yield* git.run(["init", "--template=", "."]);
    const { owner, name } = selected.binding.repository;
    yield* git.run(["remote", "add", "origin", githubHttpsUrl(new RepoIdentifier(owner, name))]);
    yield* git.bind(selected);
    yield* this.requireFullClone(git);
    return git;
  }

  private *fetchOrganization({ git, selected, refs }: { readonly git: OrganizationConfig; readonly selected: SelectedTransport; readonly refs: ReadonlyArray<string> }) {
    const options = Object.entries(transportSettings(selected, git.location)).map(([key, value]) => ["-c", `${key}=${value}`]);
    const args = ["--no-lazy-fetch", "fetch", "--no-recurse-submodules", "origin", ...refs];
    const { directory, retained } = git.location;
    yield* this.dependencies.commandEcho.show({
      program: "git",
      optionLines: [["-C", retained?.parent ?? directory], ...options],
      arguments: [...(retained ? [`--git-dir=${retained.gitDirectory}`, `--work-tree=${directory}`] : []), ...args],
    });
    yield* selected.verify();
    yield* git.run([...options.flat(), ...args]);
  }

  /** Never let submodule update choose a cached branch's remote. */
  private *fetchIndexedCommit({ git, selected, target }: {
    readonly git: OrganizationConfig;
    readonly selected: SelectedTransport;
    readonly target: string;
  }): EffectGen<void, BadPreconditionsError> {
    if (git.location.retained && (yield* git.hasCommit(target))) return;
    yield* this.fetchOrganization({ git, selected, refs: [target] });
    if (!(yield* git.hasCommit(target))) return yield* gitConflict("The selected origin did not supply the indexed commit");
  }

  private *indexedCommit({ directory, entry }: { readonly directory: string; readonly entry: SubmoduleEntry }) {
    const parent = this.config({ directory });
    const target = (yield* parent.run(["--no-lazy-fetch", "rev-parse", "--verify", `:${entry.path}`])).trim();
    if (!isCommit(target)) return yield* gitConflict("Invalid gitlink commit");
    return target;
  }

  private *checkoutOrganizationSubmodule({ access, entry, root }: {
    readonly access: OrganizationAccess;
    readonly entry: SubmoduleEntry;
    readonly root: string;
  }): EffectGen<boolean, BadPreconditionsError> {
    const maybeRepo = repoOfGitHubRemote(entry.url);
    if (e.Option.isNone(maybeRepo)) return yield* gitConflict("No verified GitHub submodule URL");
    const repo = maybeRepo.value;
    if (access.unowned.has(repositoryId(githubName(repo)))) return false;
    const location = yield* this.submoduleLocation({ root, entry });
    const selected = yield* this.selectedTransport({ repo, access });
    const parent = this.config({ directory: root });
    yield* parent.checkDestination(selected.binding.transport.url);
    const target = yield* this.indexedCommit({ directory: root, entry });
    if (!e.Option.exists(access.maybeCheckout, checkout => checkout.includes({ repository: githubName(repo), commit: target, kind: "gitlink" }))) {
      return yield* gitConflict("The submodule revision changed after organization selection");
    }
    const submodule = ["--no-lazy-fetch", "--literal-pathspecs", "submodule"];
    if (location.retained) {
      const git = this.config(location);
      yield* this.requireFullClone(git);
      yield* git.bind(selected);
      yield* this.fetchIndexedCommit({ git, selected, target });
      yield* parent.run([...submodule, "init", "--", entry.path]);
      yield* parent.run([...submodule, "update", "--checkout", "--no-fetch", "--", entry.path]);
    } else {
      // Discovery treats .git as an existing checkout. Publish it only after a successful detached checkout.
      const fs = this.getDependency(e.FileSystem.FileSystem);
      if ((yield* this.pathExists(location.directory)) && (yield* this.readDirectory(location.directory)).length > 0) {
        return yield* gitConflict(`The directory ${location.directory} is not empty`);
      }
      yield* e.Effect.scoped(e.Effect.gen({ self: this }, function* () {
        const staging = yield* e.pipe(
          fs.makeTempDirectoryScoped({ directory: yield* this.absoluteGitDirectory(root), prefix: "jive-checkout-" }),
          e.Effect.mapError(() => gitConflict("Cannot stage the submodule checkout")),
        );
        const directory = path.join(staging, "checkout");
        const git = yield* this.newOrganizationRepository({ directory, selected });
        yield* this.fetchIndexedCommit({ git, selected, target });
        yield* git.run(["--no-lazy-fetch", "checkout", "--no-recurse-submodules", "--detach", target]);
        yield* this.verifySubmoduleCheckout({ git, selected, target });
        yield* this.requireContainedPath({ root, relativePath: entry.path });
        yield* e.pipe(
          fs.makeDirectory(path.dirname(location.directory), { recursive: true }),
          e.Effect.andThen(fs.rename(directory, location.directory)),
          e.Effect.mapError(() => gitConflict(`Cannot move the checkout to ${location.directory}`)),
        );
      }));
      yield* parent.run([...submodule, "init", "--", entry.path]);
      yield* parent.run([...submodule, "absorbgitdirs", "--", entry.path]);
    }
    yield* this.verifySubmoduleCheckout({ git: this.config({ directory: location.directory }), selected, target });
    return true;
  }

  private *verifySubmoduleCheckout({ git, selected, target }: {
    readonly git: OrganizationConfig;
    readonly selected: SelectedTransport;
    readonly target: string;
  }): EffectGen<void, BadPreconditionsError> {
    if ((yield* git.run(["--no-lazy-fetch", "rev-parse", "--verify", "HEAD"])).trim() !== target) {
      return yield* gitConflict("The submodule did not check out the indexed commit");
    }
    yield* git.verify(selected, true);
  }

  /** For one git command that fetches a submodule not yet configured: over SSH, through `jive-ssh`. */
  private *fetchConfig(): EffectGen<ReadonlyArray<string>> {
    return [
      ...Object.entries(yield* this.sshConfig()).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
      "-c", `url.${GITHUB_SSH}.insteadOf=${GITHUB_HTTPS}`,
    ];
  }

  /**
   * git runs `core.sshCommand` through a shell, so the path is quoted as a shell needs it (`shellQuote`, the rule the
   * command echo uses too): a path like `/opt/bun-global/node_modules/@jive-sh/jive/bin/jive-ssh` stays bare. `ssh.variant=ssh` tells git it is OpenSSH, so git passes `-o SendEnv=GIT_PROTOCOL` and keeps protocol
   * v2; `simple` would drop git to protocol v0, and the default makes git guess from the command's name.
   */
  private *sshConfig(): EffectGen<Record<string, string>> {
    const command = yield* this.installedCommand(SSH_COMMAND_NAME);
    return {
      "core.sshCommand": shellQuote(command),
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
      let first = 0;
      while (args[first] === "-c" && args[first + 1] !== undefined) {
        optionLines.push(["-c", args[first + 1]!]);
        first += 2;
      }
      yield* this.dependencies.commandEcho.show({ program: "git", optionLines, arguments: args.slice(first) });
    }
    const stdio = output === "inherit" ? "inherit" : "pipe";
    const result = yield* e.pipe(
      e.Effect.gen(() => this.dependencies.OSPlatform.spawnProcess({ command: "git", args, cwd, stdout: stdio, stderr: stdio })),
      e.Effect.mapError(message => BadPreconditionsError.withoutFix(`Failed to run ${commandLine}`, message)),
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
  private *gitAllowingFailure(args: ReadonlyArray<string>, cwd: string): EffectGen<{ stdout: string }, BadPreconditionsError> {
    const result = yield* e.pipe(
      e.Effect.gen(() => this.dependencies.OSPlatform.spawnProcess({ command: "git", args, cwd, stdout: "pipe", stderr: "pipe" })),
      e.Effect.mapError(message => BadPreconditionsError.withoutFix(`Failed to run git ${args.join(" ")}`, message)),
    );
    return { stdout: result.exitCode === 0 ? result.stdout : "" };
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
      e.Effect.map(info => info.type === "Directory"),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }

  private *readDirectory(directory: string): EffectGen<string[], BadPreconditionsError> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).readDirectory(directory),
      e.Effect.mapError(({ message }) => BadPreconditionsError.withoutFix(`Failed to read ${directory} as a directory`, message)),
    );
  }
}

/** Where `jive load` puts the repo, and in which workspace: the nearest git repository, whose level the person chose by where they ran it. */
function logLoading({ repo, workspaceRoot, destination }: { readonly repo: RepoIdentifier; readonly workspaceRoot: string; readonly destination: string }) {
  return e.Effect.log(`Loading ${repo.org}/${repo.repo} into ${destination}, in the workspace at ${workspaceRoot}`);
}
