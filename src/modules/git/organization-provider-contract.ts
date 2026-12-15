import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { GitCommit } from "@/modules/jive-server/declared-git-protocol";
import { RepositoryRead } from "@/modules/organizations/repository-read";
import { validGitIdentity } from "@/modules/organizations/resolve-repositories";
import { OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { GITHUB_HTTPS } from "./github-remote";
import { validRepositoryContext } from "./organization-config";

// The existing command arguments and remote parser support one host. A connector's system name
// says nothing about which host issued the IDs. Never accept a different namespace under the same name.
export const checkoutHost = new URL(GITHUB_HTTPS).hostname;
const observed = RepositoryRead.members[1].fields.candidate.fields;
const target = { host: e.Schema.Literal(checkoutHost), id: e.Schema.NonEmptyString };
export interface GitTarget {
  readonly host: string;
  readonly id: string;
}

const Match = e.Schema.Struct({
  ...target,
  accountId: e.Schema.NonEmptyString,
  organizationId: OrganizationPublicKey.fields.organizationId,
  organization: OrganizationPublicKey.fields.organization,
  connectionId: observed.connectionId,
  immutableId: observed.immutableId,
  ownerImmutableId: observed.ownerImmutableId,
  observationId: observed.observationId,
  url: e.Schema.NonEmptyString,
}).check(e.Schema.makeFilter(({ host: _host, id: _id, observationId: _observation, ...context }) =>
  validRepositoryContext(context)));
export type GitSetupMatch = typeof Match.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeDirectory = e.Schema.decodeUnknownOption(e.Schema.Array(e.Schema.Union([
  e.Schema.Struct({ ...target, complete: e.Schema.Literal(true), status: e.Schema.Literal("noMatch"), accountId: Match.fields.accountId }),
  e.Schema.Struct({ ...target, complete: e.Schema.Literal(true), status: e.Schema.Literal("matched"), matches: e.Schema.NonEmptyArray(Match) }),
])), strict);

const Author = e.Schema.Struct({ name: e.Schema.NonEmptyString, email: e.Schema.NonEmptyString })
  .check(e.Schema.makeFilter(validGitIdentity));
export const decodeAuthor = e.Schema.decodeUnknownOption(e.Schema.Struct({
  status: e.Schema.Literal("found"), gitIdentity: Author,
}), strict);

export const Commit = GitCommit;
const Tree = e.Schema.Struct({
  status: e.Schema.Literal("complete"),
  match: Match,
  commit: Commit,
  gitlinks: e.Schema.Array(e.Schema.Struct({ ...target, commit: Commit })),
});
export type CheckoutTree = typeof Tree.Type;
export const decodeTree = e.Schema.decodeUnknownOption(Tree, strict);

export const decodeAuthorization = e.Schema.decodeUnknownOption(e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("authorized"), match: Match, publicKey: e.Schema.NonEmptyString,
    signing: e.Schema.Literal(true), transport: e.Schema.Literal(true),
  }),
  e.Schema.Struct({ status: e.Schema.Literal("revoked"), match: Match, gitIdentity: Author }),
]), strict);

type Read = EffectGen<unknown, "unavailable" | "refused">;

/**
 * Proposed installed-client projection. Each invocation is bound to one personal sign-in and live
 * membership directory. The daemon owns deployment addresses, credentials and opaque observation IDs.
 * This cannot be implemented by ReadRegisteredRepositories, which only checks deployment registrations.
 */
export interface IOrganizationGitSession {
  readonly accountId: string;
  /** Require this account, the original session generation and the complete live membership list.
   * Names only check consistency across reads. The trusted directory still resolves the stable IDs. */
  isCurrent(input: { readonly accountId: string; readonly memberNames: ReadonlyArray<string> }): EffectGen<boolean>;
  /**
   * Project gitSetupMatches only after every member deployment answers. Each target needs a matched
   * row with all eligible connections or explicit noMatch. A complete result includes all live
   * membership, ownership and setup grant checks. Never infer eligibility from repositories.get.
   */
  gitSetupMatches(targets: ReadonlyArray<GitTarget>): Read;
  /** The organization resolves the exact mounted connection and caller for GitHostConnectionHooks.commitIdentity. */
  commitIdentity(input: {
    readonly match: GitSetupMatch;
    readonly id: string;
    readonly pin: { readonly repositoryImmutableId: string; readonly ownerImmutableId: string };
  }): Read;
  /** Read all immediate gitlinks at the indexed commit or resolved default HEAD under this grant. */
  checkoutTree(input: { readonly match: GitSetupMatch; readonly maybeCommit: e.Option.Option<string> }): Read;
  /**
   * Recheck ownership and both operation grants at their sources. Only a confirmed loss of this exact
   * prior binding can return revoked. A refusal, stale observation or unavailable check is a failed read.
   * This setup check never authorizes a subsequent signature or SSH operation.
   */
  recheckGitSetupMatch(match: GitSetupMatch): EffectGen<unknown, "unavailable" | "refused" | "readOnly">;
}
