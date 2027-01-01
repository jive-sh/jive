import type * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadPreconditionsError } from "@/errors";
import type { GitIdentity } from "@/modules/git/identity";
import type { CheckoutRequest, Gitlink } from "@/modules/git/inventory";
import type { RepoIdentifier } from "@/modules/tool-state/repo-identifier";

export interface RepositorySelection {
  readonly repo: RepoIdentifier;
  readonly organization: string;
}

export interface VerifiedAuthor extends RepositorySelection {
  readonly gitIdentity: GitIdentity;
}

export interface CheckoutTree extends RepositorySelection {
  readonly complete: boolean;
  readonly commit: string;
  readonly gitlinks: ReadonlyArray<Gitlink>;
}

/**
 * Read-only capabilities for one invocation. The adapter must verify the current sign-in, organization and
 * selected connection, decode the entire response and refuse a changed binding. No credential enters a plan.
 */
export interface IGitSetupReader {
  /** None unless the same connection verifies both fields together for this repository. */
  author(selection: RepositorySelection): EffectGen<e.Option.Option<VerifiedAuthor>, BadPreconditionsError>;
  /** All direct gitlinks at the requested commit, or at the resolved default head for a new clone. */
  checkoutTree(input: RepositorySelection & { readonly maybeCommit: e.Option.Option<string> }): EffectGen<CheckoutTree, BadPreconditionsError>;
}

export interface PlannedRepository extends VerifiedAuthor {
  readonly relativePath: string;
  /** Existing working trees keep their own HEAD. A fetch must check out this exact commit. */
  readonly maybeCommit: e.Option.Option<string>;
}

export interface GitSetupPlan {
  readonly maybeRoot: e.Option.Option<string>;
  readonly repositories: ReadonlyArray<PlannedRepository>;
}

export interface IGitPreflight {
  /** Run before key caching, clone, adoption, staging, URL changes, Git configuration or package installation. */
  plan(request: CheckoutRequest): EffectGen<GitSetupPlan, BadPreconditionsError>;
}
