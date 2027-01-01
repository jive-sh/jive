import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadArgumentError, BadPreconditionsError } from "@/errors";
import type { FirstCommitSelection } from "@/modules/first-commit/interface";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import type { RepoLocation } from "@/modules/tool-state/interface";
import type { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { FirstCommitIntent, FirstCommitPins, FirstCommitPlan, FirstCommitRequest, FirstCommitTarget, VerifiedFirstCommit } from "./first-commit";
import type { GitIdentity } from "./identity";

/** A GitHub repo the workspace's root `.gitmodules` lists. */
export interface LoadedRepository {
  readonly repo: RepoIdentifier;
  /** The submodule's name in `.gitmodules`, which also names its git directory under `.git/modules`. */
  readonly submoduleName: string;
  readonly location: RepoLocation;
}

/** How `loadAsSubmodule` got the repo to its place. */
export type LoadOutcome = e.Data.TaggedEnum<{
  /** Cloned from GitHub and added as a submodule. */
  Cloned: {};
  /** The worktree was already there, as a checkout or as files written by pkg create. */
  Adopted: {};
  /** It was already a submodule at its place; nothing was added. */
  AlreadyLoaded: {};
}>;
export const LoadOutcome = e.Data.taggedEnum<LoadOutcome>();

/** What `configureRepository` sets a repository up with: the organization's signing key and the workspace's git identity. */
export interface RepositorySettings {
  readonly organizationKey: OrganizationSshKey;
  readonly gitIdentity: GitIdentity;
}

export interface LoadedSubmodule {
  readonly packageName: string;
  readonly location: RepoLocation;
  readonly outcome: LoadOutcome;
}

export interface WorkspaceRepositoryScope {
  /** Include stand-alone repositories discovered inside the workspace before Jive has configured them. */
  readonly includeUnconfiguredNested: boolean;
}

/** Resolve a GitHub owner through the signed-in user's Jive organization servers. */
export type ResolveGitHostOrganization = (owner: string) => EffectGen<string, BadPreconditionsError>;

export interface IGit {
  /** The GitHub orgs of the workspace's loaded repos. */
  localOrgs(): EffectGen<string[], BadPreconditionsError>;
  localRepos(org: string): EffectGen<RepoIdentifier[], BadArgumentError | BadPreconditionsError>;
  /** Where a loaded repo is, failing when the workspace's `.gitmodules` doesn't list it or it isn't checked out. */
  loadedRepository(repo: RepoIdentifier): EffectGen<LoadedRepository, BadArgumentError | BadPreconditionsError>;
  /** Remember the repository chosen at creation in this worktree's private Git directory until load attaches its history. */
  recordCreatedPackage(input: {
    readonly workspaceRoot: string;
    readonly repo: RepoIdentifier;
    readonly packageName: string;
    readonly generation: string;
  }): EffectGen<void, BadPreconditionsError>;
  /** Only the creator can finish its hook. A retry can only reopen the same completed selection. */
  repositorySetup(input: {
    readonly workspaceRoot: string;
    readonly selection: FirstCommitSelection;
    readonly maybeGeneration: e.Option.Option<string>;
  }): EffectGen<string, BadPreconditionsError>;
  /** Resolve the original creation before prepare. A retry supplies the stored IDs and any signed root. */
  firstCommitIntent(request: FirstCommitRequest): EffectGen<FirstCommitIntent, BadPreconditionsError>;
  /** Pin both IDs before signing or returning an incomplete protection response. Never replace a previous pin. */
  pinFirstCommit(input: FirstCommitPins): EffectGen<FirstCommitPlan, BadPreconditionsError>;
  /** Reopen a pinned target. An ordinary, unpinned creation cannot authorize signing. */
  firstCommitFor(target: FirstCommitTarget): EffectGen<FirstCommitPlan, BadPreconditionsError>;
  /** Bind the signer's root in the workspace object database to this creation before allowing a push. */
  recordSignedRoot(input: { readonly plan: FirstCommitPlan; readonly signedRoot: string }): EffectGen<void, BadPreconditionsError>;
  /** Create an empty, organization-signed root without staging the package or touching the workspace index. */
  signInitialCommit(plan: FirstCommitPlan, settings: RepositorySettings): EffectGen<string, BadPreconditionsError>;
  /** Publish only a previously recorded root to its requested branch. A lost answer requires provider readback. */
  pushInitialCommit(plan: FirstCommitPlan): EffectGen<void, BadPreconditionsError>;
  /**
   * Makes the repo a submodule of the workspace at `packages/<its package.json name>`. It clones the repository or
   * attaches it to a matching local package or checkout. Only its own `.gitmodules` entry and gitlink are staged. Nothing
   * else in the index changes, so uncommitted edits to `.gitmodules` stay unstaged. It logs where the repo goes, and
   * leaves its submodules and its config to `jive init`, which `jive load` runs in it afterwards. On a repo already
   * loaded it changes nothing.
   */
  loadAsSubmodule(
    repo: RepoIdentifier,
    organization: string,
    maybeVerified?: e.Option.Option<VerifiedFirstCommit>,
  ): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError>;
  /** Clones the repo by its https URL into `directory`, fetching over SSH through `jive org <organization> ssh`. */
  clone(input: { readonly repo: RepoIdentifier; readonly directory: string }, organization: string): EffectGen<void, BadPreconditionsError>;
  removeSubmodule(repo: RepoIdentifier): EffectGen<void, BadArgumentError | BadPreconditionsError>;
  /** The top of the git repository `directory` is in. */
  repositoryRoot(directory: string): EffectGen<string, BadPreconditionsError>;
  /** The name and email `repository`'s own git config sets (`git config --local`); none unless it sets both. */
  localIdentity(repository: string): EffectGen<e.Option.Option<GitIdentity>, BadPreconditionsError>;
  /** The owner from the repository's origin URL, or none before an origin is set. Other hosts and ambiguous origins fail. */
  gitHostOrganization(repository: string): EffectGen<e.Option.Option<string>, BadPreconditionsError>;
  /** Repositories without a remote can record the author without choosing a signing key. */
  configureIdentity(repository: string, gitIdentity: GitIdentity): EffectGen<void, BadPreconditionsError>;
  /** Makes `directory` a new git repository whose first branch is `main` (`git init -b main`). */
  createRepository(directory: string): EffectGen<void, BadPreconditionsError>;
  /** `root`, every submodule checked out under it, and every repository inside it that git doesn't track, at any depth. */
  repositoriesUnder(root: string, scope: WorkspaceRepositoryScope): EffectGen<ReadonlyArray<string>, BadPreconditionsError>;
  /**
   * Rewrites every GitHub URL in the .gitmodules `repository` has to `https://github.com/<owner>/<repo>`, in the
   * working tree only; a repository with no .gitmodules gets none. Returns how many URLs it rewrote.
   */
  useHttpsSubmoduleUrls(repository: string): EffectGen<number, BadPreconditionsError>;
  /**
   * Does `useHttpsSubmoduleUrls` in `root` and every repository under it, syncs the URLs into git config, and checks out
   * every submodule not yet checked out, at any depth, through its own `jive org <organization> ssh`. A submodule already checked
   * out keeps its HEAD and working tree. Returns how many URLs it rewrote and how many submodules it checked out.
   */
  checkOutSubmodulesOverHttps(
    root: string,
    scope: WorkspaceRepositoryScope,
    resolve: ResolveGitHostOrganization,
  ): EffectGen<{ readonly rewritten: number; readonly checkedOut: number }, BadPreconditionsError>;
  /**
   * Sets exactly what jive needs in `repository`: commits made as the workspace's git identity and signed with the
   * organization key through `jive-ssh-sign`, and GitHub's https URLs fetched and pushed through `jive org <organization> ssh`.
   */
  configureRepository(input: { readonly repository: string; readonly settings: RepositorySettings }): EffectGen<void, BadPreconditionsError>;
}
