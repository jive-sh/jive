import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadArgumentError, BadPreconditionsError } from "@/errors";
import type { AccountKey } from "@/modules/account-key/interface";
import type { RepoLocation } from "@/modules/tool-state/interface";
import type { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { GitIdentity } from "./identity";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { CheckoutAccess, OrganizationAccess } from "./organization-access";
import type { GitLocation } from "./organization-config";
import type { CheckoutRevision } from "./organization-provider";

/** Use the same recursion limit for inventory and checkout. */
export const MAX_SUBMODULE_DEPTH = 16;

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
  /** A checkout of the repo was already at its place; it was added as a submodule as it is, uncommitted work included. */
  Adopted: {};
  /** It was already a submodule at its place; nothing was added. */
  AlreadyLoaded: {};
}>;
export const LoadOutcome = e.Data.taggedEnum<LoadOutcome>();

/** Only legacy account access carries a workspace-wide author identity. */
export type RepositorySettings =
  | { readonly _tag: "Account"; readonly accountKey: AccountKey; readonly gitIdentity: GitIdentity }
  | OrganizationAccess;

export interface CheckoutInventory {
  readonly repositories: ReadonlyArray<GitHubRepositoryName>;
  readonly existing: ReadonlyArray<{ readonly location: GitLocation; readonly maybeOrigin: e.Option.Option<GitHubRepositoryName> }>;
  readonly fetches: ReadonlyArray<CheckoutRevision & { readonly directory: string }>;
}

export type CheckoutRequest =
  | { readonly _tag: "Init"; readonly root: e.Option.Option<string>; readonly scope: WorkspaceRepositoryScope }
  | { readonly _tag: "Load"; readonly root: e.Option.Option<string>; readonly repo: RepoIdentifier };

export interface LoadedSubmodule {
  readonly packageName: string;
  readonly location: RepoLocation;
  readonly outcome: LoadOutcome;
}

export interface WorkspaceRepositoryScope {
  /** Include stand-alone repositories discovered inside the workspace before Jive has configured them. */
  readonly includeUnconfiguredNested?: boolean;
  /** Inspect gitlinks and nested checkouts without invoking hooks before organization selection. */
  readonly organization?: boolean;
}

export interface IGit {
  /** The GitHub orgs of the workspace's loaded repos. */
  localOrgs(): EffectGen<string[], BadPreconditionsError>;
  localRepos(org: string): EffectGen<RepoIdentifier[], BadArgumentError | BadPreconditionsError>;
  /** Where a loaded repo is, failing when the workspace's `.gitmodules` doesn't list it or it isn't checked out. */
  loadedRepository(repo: RepoIdentifier, purpose?: "on" | "unload"): EffectGen<LoadedRepository, BadArgumentError | BadPreconditionsError>;
  /**
   * Makes the repo a submodule of the workspace at `packages/<its package.json name>`: cloned through the chosen transport, or a
   * checkout of it already there adopted as it is. Only its own `.gitmodules` entry and its gitlink are staged; nothing
   * else in the index changes, so uncommitted edits to `.gitmodules` stay unstaged. Organization access is checked
   * for adoption as well as for a fresh fetch. An existing submodule keeps its HEAD.
   */
  loadAsSubmodule(input: { readonly repo: RepoIdentifier; readonly access: CheckoutAccess }): EffectGen<LoadedSubmodule, BadArgumentError | BadPreconditionsError>;
  /** Clones the repo into `directory` through the selected transport. */
  clone(input: { readonly repo: RepoIdentifier; readonly directory: string; readonly access: CheckoutAccess }): EffectGen<void, BadPreconditionsError>;
  removeSubmodule(repo: RepoIdentifier): EffectGen<void, BadArgumentError | BadPreconditionsError>;
  /** The top of the git repository `directory` is in. */
  repositoryRoot(directory: string): EffectGen<string, BadPreconditionsError>;
  /** Collect existing checkouts and retained Git directories before asking for any organization choices. */
  checkoutInventory(request: CheckoutRequest): EffectGen<CheckoutInventory, BadPreconditionsError>;
  /** The name and email `repository`'s own git config sets (`git config --local`); none unless it sets both. */
  localIdentity(repository: string): EffectGen<e.Option.Option<GitIdentity>, BadPreconditionsError>;
  /** Makes `directory` a new git repository whose first branch is `main` (`git init -b main`). */
  createRepository(directory: string): EffectGen<void, BadPreconditionsError>;
  /** `root`, every submodule checked out under it, and every repository inside it that git doesn't track, at any depth. */
  repositoriesUnder(root: string, scope?: WorkspaceRepositoryScope): EffectGen<ReadonlyArray<string>, BadPreconditionsError>;
  /**
   * Rewrites every GitHub URL in the .gitmodules `repository` has to `https://github.com/<owner>/<repo>`, in the
   * working tree only; a repository with no .gitmodules gets none. Returns how many URLs it rewrote.
   */
  useHttpsSubmoduleUrls(repository: string): EffectGen<number, BadPreconditionsError>;
  /**
   * Normalize tracked GitHub URLs and check out missing submodules through the active authority. In organization
   * mode each submodule needs its own binding. A checkout already present keeps its HEAD and working tree.
   */
  checkOutSubmodulesOverHttps(input: { readonly root: string; readonly scope: WorkspaceRepositoryScope; readonly access: CheckoutAccess }): EffectGen<{ readonly rewritten: number; readonly checkedOut: number }, BadPreconditionsError>;
  /** Apply local Git settings for one checkout only. */
  configureRepository(input: { readonly repository: string; readonly settings: RepositorySettings }): EffectGen<void, BadPreconditionsError>;
}
