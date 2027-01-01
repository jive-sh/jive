import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadPreconditionsError } from "@/errors";
import type { GitIdentity } from "@/modules/git/identity";
import type { CheckoutRequest, Gitlink } from "@/modules/git/inventory";
import type { GitAuthorFailure } from "@/modules/jive-server/git-author";
import type { Session } from "@/modules/jive-server/interface";
import type { RepoIdentifier } from "@/modules/tool-state/repo-identifier";

export interface RepositorySelection {
  readonly repo: RepoIdentifier;
  readonly organization: string;
}

export interface AuthorSelection extends RepositorySelection {
  readonly connectionId: string;
  readonly mount: string;
}

export interface VerifiedAuthor extends AuthorSelection {
  readonly gitIdentity: GitIdentity;
}

export const ActiveRepositoryRead = e.Schema.Struct({
  status: e.Schema.Literal("active"),
  source: e.Schema.Literals(["binding", "unique"]),
  connectionId: e.Schema.String.check(e.Schema.isPattern(/^[^:@/\\\s\p{Cc}\p{Cf}\p{Cs}]+:[^:@/\\\s\p{Cc}\p{Cf}\p{Cs}]+$/u)),
  ref: e.Schema.String.check(e.Schema.isPattern(/^github\.[^:@/\\\s\p{Cc}\p{Cf}\p{Cs}]+$/u)),
  mount: e.Schema.NonEmptyString,
});
export type ActiveRepositoryRead = typeof ActiveRepositoryRead.Type;

export type RepositoryReadResult =
  | ActiveRepositoryRead
  | { readonly status: "unavailable" | "unbound" | "ambiguous" | "conflict" | "refused"; readonly reason: string };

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
  /** Resolve the exact selection on the server using the member session. Only the validator's local diagnoses may cross this boundary. */
  author(input: {
    readonly selection: AuthorSelection;
    readonly session: Session;
  }): EffectGen<e.Result.Result<VerifiedAuthor, GitAuthorFailure>, BadPreconditionsError>;
  /** Only the organization can see both disconnected and numeric bindings. A missing query fails closed. */
  resolveRepositoryReadConnection(
    input: RepositorySelection & {
      readonly session: Session;
    },
  ): EffectGen<RepositoryReadResult, BadPreconditionsError>;
  /** Read exactly this repository and connection once, under the same member session. */
  checkoutTree(
    input: RepositorySelection & {
      readonly session: Session;
      readonly connection: ActiveRepositoryRead;
      readonly maybeCommit: e.Option.Option<string>;
    },
  ): EffectGen<CheckoutTree, BadPreconditionsError>;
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
