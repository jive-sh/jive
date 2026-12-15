import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { checkoutHost } from "@/modules/git/organization-provider-contract";
import { validGitIdentity } from "@/modules/organizations/resolve-repositories";
import { DeclaredConnection, GitCommit } from "./declared-git-protocol";

// Proposed tenant actions. Never dispatch a generic connector operation or pass identity in the arguments.
const fields = DeclaredConnection.fields;
const scope = {
  organization: fields.organization, organizationId: fields.organizationId, accountId: e.Schema.NonEmptyString,
  expiresAt: e.Schema.Int,
};
const id = e.Schema.String.check(e.Schema.makeFilter(value => gitHost.resourceTypes.repository.id.parse(value)?.id === value));
const remoteId = e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/));
const Repository = e.Schema.Struct({
  host: e.Schema.String.check(e.Schema.isPattern(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/), e.Schema.makeFilter(e.Schema.is(e.Schema.DomainName))),
  id, immutableId: remoteId, ownerImmutableId: remoteId,
});
const selection = { repository: Repository, connectionId: fields.connectionId };
export type GitSetupSelection = { repository: typeof Repository.Type; connectionId: string };
const access = { ...scope, ...selection };
const strict = { onExcessProperty: "error" } as const;
export const setup = {
  repositories: makeFunctionReference<"action", Record<string, never>>("gitSetup:repositories"),
  access: makeFunctionReference<"action", GitSetupSelection>("gitSetup:access"),
  identity: makeFunctionReference<"action", GitSetupSelection>("gitSetup:identity"),
  tree: makeFunctionReference<"action", GitSetupSelection & { commit?: string }>("gitSetup:tree"),
};
export const decodeRepositories = e.Schema.decodeUnknownOption(e.Schema.Struct({
  ...scope, complete: e.Schema.Literal(true),
  repositories: e.Schema.Array(e.Schema.Struct({
    ...Repository.fields, connections: e.Schema.NonEmptyArray(fields.connectionId).check(e.Schema.isUnique()),
  })),
}), strict);
export const decodeAccess = e.Schema.decodeUnknownOption(e.Schema.Struct(access), strict);
export const decodeIdentity = e.Schema.decodeUnknownOption(e.Schema.Struct({
  ...access, gitIdentity: e.Schema.Struct({ name: e.Schema.NonEmptyString, email: e.Schema.NonEmptyString })
    .check(e.Schema.makeFilter(validGitIdentity)),
}), strict);
export const decodeCheckoutTree = e.Schema.decodeUnknownOption(e.Schema.Struct({
  ...access, commit: GitCommit,
  gitlinks: e.Schema.Array(e.Schema.Struct({ host: e.Schema.Literal(checkoutHost), id, commit: GitCommit })),
}), strict);
export const canonicalId = e.Schema.is(id);
