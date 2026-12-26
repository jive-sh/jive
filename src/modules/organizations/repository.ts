import * as e from "effect";

const RepositoryName = e.Schema.Struct({ owner: e.Schema.NonEmptyString, name: e.Schema.NonEmptyString });

export const OrganizationRepositoryRequest = e.Schema.Struct({ name: e.Schema.NonEmptyString, repository: RepositoryName });
export type OrganizationRepositoryRequest = typeof OrganizationRepositoryRequest.Type;

/** A recorded choice names the repository Jive verified. A satisfied requirement doesn't identify its repository. */
export const RepositorySelection = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("recorded"),
    repository: RepositoryName,
    remaining: e.Schema.OptionFromOptionalKey(e.Schema.Array(e.Schema.String)),
  }),
  e.Schema.Struct({ status: e.Schema.Literal("needsChoice"), reason: e.Schema.String }),
  e.Schema.Struct({ status: e.Schema.Literal("satisfied") }),
]);
export type RepositorySelection = typeof RepositorySelection.Type;
