import * as e from "effect";
import { MemberOrganizationName } from "./repository";

const Repository = e.Schema.Struct({
  owner: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9-]+$/)),
  name: e.Schema.String.check(e.Schema.isPattern(/^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/)),
});
export const RepositoryOwners = e.Schema.Array(e.Schema.Struct({
  name: MemberOrganizationName, codeRepositories: e.Schema.Array(Repository),
}));

export const GitHubId = e.Schema.String.check(e.Schema.isPattern(/^[1-9][0-9]{0,15}$/));
const ObservationId = e.Schema.String.check(e.Schema.isPattern(/^[a-f0-9]{64}$/));
const ObservedConnection = e.Schema.Struct({
  organization: MemberOrganizationName,
  repository: Repository,
  immutableId: GitHubId,
  ownerImmutableId: GitHubId,
  connectionId: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/)),
  label: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_:-]+$/)),
  observationId: ObservationId,
});
export type ObservedConnection = typeof ObservedConnection.Type;

// Only a repository name or a complete previous observation can enter through the socket.
export const RepositoryRead = e.Schema.Union([
  e.Schema.TaggedStruct("Inventory", { repositories: e.Schema.Array(Repository) }),
  e.Schema.TaggedStruct("Recheck", { candidate: ObservedConnection }),
]);
export type RepositoryRead = typeof RepositoryRead.Type;

export const RepositoryAnswer = e.Schema.Union([
  e.Schema.TaggedStruct("Inventory", { owners: RepositoryOwners, connections: e.Schema.Array(ObservedConnection) }),
  e.Schema.TaggedStruct("Recheck", { observationId: ObservationId }),
]);
export type RepositoryAnswer = typeof RepositoryAnswer.Type;
