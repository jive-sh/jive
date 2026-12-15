import * as e from "effect";
import { MemberOrganizationName } from "../organizations/repository";
import { RepositoryRead } from "../organizations/repository-read";

// The native host imports the daemon schema. Keep this module independent of Node and the Git host client.
const observed = RepositoryRead.members[1].fields.candidate.fields;
const bound = { binding: observed.observationId };
const selected = { ...bound, id: e.Schema.NonEmptyString, observationId: observed.observationId };
export const GitCommit = e.Schema.String.check(e.Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));

/** An installed CLI can name a repository or refer to an observation. It cannot supply a connection or destination. */
export const DeclaredGitRead = e.Schema.Union([
  e.Schema.TaggedStruct("Open", {}),
  e.Schema.TaggedStruct("Current", bound),
  e.Schema.TaggedStruct("Matches", { ...bound, ids: e.Schema.NonEmptyArray(selected.id) }),
  e.Schema.TaggedStruct("Identity", selected),
  e.Schema.TaggedStruct("Tree", { ...selected, commit: e.Schema.optionalKey(GitCommit) }),
  e.Schema.TaggedStruct("Recheck", selected),
]);
export type DeclaredGitRead = typeof DeclaredGitRead.Type;

const stableId = e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_-]+$/));
export const DeclaredConnection = e.Schema.Struct({
  organization: MemberOrganizationName,
  organizationId: stableId,
  connectionId: observed.connectionId,
  immutableId: observed.immutableId,
  ownerImmutableId: observed.ownerImmutableId,
  observationId: observed.observationId,
});
export type DeclaredConnection = typeof DeclaredConnection.Type;

const GitIdentity = e.Schema.Struct({ name: e.Schema.NonEmptyString, email: e.Schema.NonEmptyString });

export const DeclaredGitAnswer = e.Schema.Union([
  e.Schema.TaggedStruct("Open", {
    ...bound, accountId: stableId, memberNames: e.Schema.NonEmptyArray(MemberOrganizationName),
  }),
  e.Schema.TaggedStruct("Empty", bound),
  e.Schema.TaggedStruct("Current", bound),
  e.Schema.TaggedStruct("Matches", {
    ...bound,
    rows: e.Schema.Array(e.Schema.Struct({
      id: selected.id, complete: e.Schema.Literal(true), connections: e.Schema.Array(DeclaredConnection),
    })),
  }),
  e.Schema.TaggedStruct("Identity", {
    ...selected, gitIdentity: GitIdentity,
  }),
  e.Schema.TaggedStruct("Tree", {
    ...selected, commit: GitCommit, gitlinks: e.Schema.Array(e.Schema.Struct({ id: selected.id, commit: GitCommit })),
  }),
  // A live declaration and repository read confer no signing or transport permission.
  e.Schema.TaggedStruct("Recheck", { ...selected, status: e.Schema.Literal("readOnly"), gitIdentity: GitIdentity }),
]);
export type DeclaredGitAnswer = typeof DeclaredGitAnswer.Type;
