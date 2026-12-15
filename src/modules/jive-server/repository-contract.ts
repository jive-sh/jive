import { makeFunctionReference, type FunctionArgs, type FunctionReturnType } from "convex/server";
import type { GitHostComponentApi } from "jive-abstract-resource-provider-git-host";
import type { RepositoryObservation } from "@/modules/git/registered-repositories";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import type { connectorGroups } from "./organization-repository";

// Pending in @jive-sh/server-client. Replace only this reference with api.organizations.registeredRepositoryOwners
// after publication. A missing function is a failed read, even when the observation list is empty.
export const registeredRepositoryOwners = makeFunctionReference<"query", {
  sessionToken: string;
  repositories: Array<RepositoryObservation>;
}, MemberOrganizations>("organizations:registeredRepositoryOwners");

type Mount = FunctionReturnType<typeof connectorGroups>["categories"][number]["connectors"][number];
type Get = GitHostComponentApi["repositories"]["get"];

// The tenant supplies caller and component connection. Narrow its generic action to the provider's one read.
export const connectorRepositoryGet = makeFunctionReference<"action", {
  connection: Mount["connections"][number]["connectionId"];
  module: "repositories";
  function: "get";
  args: Omit<FunctionArgs<Get>, "caller" | "connection">;
}, FunctionReturnType<Get>>("connectors:call");

export type RepositoryFunction = typeof connectorGroups | typeof connectorRepositoryGet;
