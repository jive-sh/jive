import { expect, test } from "bun:test";
import type { api } from "@jive-sh/server-client";
import { getFunctionName, type FunctionArgs, type FunctionReference, type FunctionReturnType } from "convex/server";
import * as e from "effect";
import { Groups, Repository } from "@/modules/git/registered-repositories";
import { RepositoryOwners, RepositoryRead } from "@/modules/organizations/repository-read";
import { connectorGroups } from "./organization-repository";
import { connectorRepositoryGet, registeredRepositoryOwners } from "./repository-contract";
import { RepositoryDirectory } from "./repository-inventory";

// Check the generated reference as soon as the pinned client includes it. Until then only the pending
// declaration and the wire fixtures are checked. Convex's dynamic api proxy cannot prove deployment.
type OwnershipQuery = typeof api.organizations extends { registeredRepositoryOwners: infer F }
  ? F : typeof registeredRepositoryOwners;
type Accepts<F, S extends e.Schema.Top> = F extends FunctionReference<"query" | "action">
  ? FunctionReturnType<F> extends S["Type"] ? true : false
  : false;
type AcceptsObservations<F> = F extends FunctionReference<"query">
  ? FunctionArgs<typeof registeredRepositoryOwners> extends FunctionArgs<F> ? true : false
  : false;

test("the inventory projections accept the directory, registration, member and provider contracts", () => {
  const contracts: {
    directory: Accepts<typeof api.organizations.list, typeof RepositoryDirectory>;
    arguments: AcceptsObservations<OwnershipQuery>;
    owners: Accepts<OwnershipQuery, typeof RepositoryOwners>;
    groups: Accepts<typeof connectorGroups, typeof Groups>;
    get: Accepts<typeof connectorRepositoryGet, typeof Repository>;
  } = { directory: true, arguments: true, owners: true, groups: true, get: true };
  expect(Object.values(contracts).every(Boolean)).toBe(true);
  expect(getFunctionName(registeredRepositoryOwners)).toBe("organizations:registeredRepositoryOwners");
  expect(getFunctionName(connectorGroups)).toBe("connectors:groups");
  expect(getFunctionName(connectorRepositoryGet)).toBe("connectors:call");
});

test("only repository names and exact observations survive a wire round trip", () => {
  const wire = e.Schema.fromJsonString(RepositoryRead);
  const repo = { owner: "Team", name: "Site" };
  const input = { _tag: "Inventory", repositories: [repo] } as const;
  const untrusted = { sessionToken: "private", url: "https://elsewhere.invalid", directory: [], module: "connection", function: "allow" };
  const decoded = e.Schema.decodeUnknownSync(wire)(JSON.stringify({ ...input, ...untrusted, repositories: [{ ...repo, ...untrusted }] }));
  expect(decoded).toEqual(input);
  expect(e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(decoded))).toEqual(input);
  for (const read of [
    { _tag: "Recheck", candidate: { repository: repo, connectionId: "forge:a" } },
    { _tag: "Inventory", repositories: [{ owner: "Team", name: "../Site" }] },
    { _tag: "Call", ...untrusted },
  ]) expect(e.Option.isNone(e.Schema.decodeUnknownOption(RepositoryRead)(read))).toBe(true);
});
