import * as e from "effect";

const RepositoryName = e.Schema.Struct({ owner: e.Schema.NonEmptyString, name: e.Schema.NonEmptyString });

// Seeded names also reach terminal output and shell completion, one per line.
export const MemberOrganizationName = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u));

/** Jive's directory of the current person's memberships. A repository entry identifies an owner, never a grant. */
export const MemberOrganizations = e.Schema.Array(e.Schema.Struct({
  name: MemberOrganizationName,
  codeRepositories: e.Schema.Array(RepositoryName),
}));
export type MemberOrganizations = typeof MemberOrganizations.Type;

export const memberOrganizationNames = (memberships: MemberOrganizations) =>
  [...new Set(memberships.map(({ name }) => name))].sort();

export const OrganizationRepositoryRequest = e.Schema.Struct({ name: e.Schema.NonEmptyString, repository: RepositoryName });
export type OrganizationRepositoryRequest = typeof OrganizationRepositoryRequest.Type;

/** A recorded choice names the repository Jive verified. A satisfied requirement doesn't identify its repository. */
export const RepositorySelection = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("recorded"), repository: RepositoryName, remaining: e.Schema.optionalKey(e.Schema.Array(e.Schema.String)) }),
  e.Schema.Struct({ status: e.Schema.Literal("needsChoice"), reason: e.Schema.String }),
  e.Schema.Struct({ status: e.Schema.Literal("satisfied") }),
]);
export type RepositorySelection = typeof RepositorySelection.Type;
