import { expect, test } from "bun:test";
import { getFunctionName, type FunctionReference, type FunctionReturnType } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { JiveServerRefused, JiveServerUnreachable } from "@/modules/jive-server/interface";
import type { connectorGroups } from "@/modules/jive-server/organization-repository";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import { recheckRegisteredConnection, registeredRepositoryInventory, type RepositoryObservation, type RepositoryRead } from "./registered-repositories";

const site = { owner: "Team", name: "Site" };
const docs = { owner: "Team", name: "docs" };
const directory = [{ name: "studio", codeRepositories: [site] }];
type Groups = FunctionReturnType<typeof connectorGroups>;
type Account = Groups["categories"][number]["connectors"][number]["connections"][number];
const first = {
  connectionId: "forge:a", accountName: "alice", enabled: [{ provider: "git-host", resourceType: "repository" }], resources: null,
} satisfies Account;
const second = { ...first, connectionId: "forge:b", accountName: "bob" };
const connector = { mount: "forge", system: "github", resourceTypes: ["repository"], connections: [first] };
const groups = { categories: [{ kind: "git-host", connectors: [connector] }] };
const automation = [{ id: "101", name: "team/site", connectionId: second.connectionId }];
const multiple = { categories: [{ kind: "git-host", connectors: [{
  ...connector, repositories: automation, connections: [second, first, first],
}] }] };
const found = {
  status: "found", resource: {
    id: "team/site", immutableId: "101", ownerImmutableId: "51", organization: site.owner, name: site.name,
    url: "https://github.com/Team/Site", email: "hidden@example.invalid",
  },
};
const observation = { ...site, id: "team/site", immutableId: "101", ownerImmutableId: "51" };
const candidate = {
  organization: "studio", repository: site, immutableId: "101", ownerImmutableId: "51",
  connectionId: first.connectionId, label: first.connectionId,
};
const refused = { status: "refused", reason: "private diagnostics" };
const denied = { ...refused, code: "accessDenied" };
const missing = { status: "missing" };

function reader(input: {
  readonly directory?: MemberOrganizations;
  readonly replies: ReadonlyArray<unknown>;
  readonly registered?: MemberOrganizations | JiveServerRefused;
}) {
  const calls: Array<{ organization: string; kind: string; path: string; args: unknown }> = [];
  const lookups: Array<Array<RepositoryObservation>> = [];
  const source = {
    directory: input.directory ?? directory,
    *read<F extends FunctionReference<"query" | "action">, A>(
      { organization, kind, fn, args, schema }: RepositoryRead<F, A>,
    ): EffectGen<A, JiveServerRefused | JiveServerUnreachable> {
      const reply = input.replies[calls.length];
      const path = getFunctionName(fn);
      calls.push({ organization, kind, path, args });
      if (reply instanceof JiveServerRefused || reply instanceof JiveServerUnreachable) return yield* reply;
      return yield* e.pipe(e.Schema.decodeUnknownEffect(schema)(reply),
        e.Effect.mapError(() => new JiveServerRefused({ call: path, reason: "Unexpected connector response." })));
    },
    *registeredRepositoryOwners(repositories: Array<RepositoryObservation>): EffectGen<MemberOrganizations, JiveServerRefused> {
      lookups.push(repositories);
      if (input.registered instanceof JiveServerRefused) return yield* input.registered;
      return input.registered ?? [];
    },
  };
  return { source, calls, lookups };
}

async function inventory(input: Parameters<typeof reader>[0]) {
  const { source, calls, lookups } = reader(input);
  const result = await e.Effect.runPromise(e.Effect.result(e.Effect.gen(() => registeredRepositoryInventory({
    ...source, repositories: [site, { owner: "TEAM", name: "SITE" }, docs],
  }))));
  return { result, calls, lookups };
}

test("both readable accounts survive the automation pin, duplicate checkouts and a duplicate group entry", async () => {
  const { result, calls, lookups } = await inventory({ replies: [multiple, found, found], registered: directory });
  expect(calls).toEqual([
    { organization: "studio", kind: "query", path: "connectors:groups", args: {} },
    ...[first, second].map(({ connectionId }) => ({
      organization: "studio", kind: "action", path: "connectors:call",
      args: { connection: connectionId, module: "repositories", function: "get", args: { id: "team/site" } },
    })),
  ]);
  expect(lookups).toEqual([[observation]]);
  expect(e.Result.getOrThrow(result)).toEqual({ owners: directory, connections: [
    candidate, { ...candidate, connectionId: second.connectionId, label: second.connectionId },
  ] });
  expect(automation).toEqual([{ id: "101", name: "team/site", connectionId: "forge:b" }]);
});

test("each repository has independent read grants even on the same two accounts", async () => {
  const registered = [{ name: "studio", codeRepositories: [site, docs] }];
  const foundDocs = { ...found, resource: { ...found.resource, name: docs.name, id: "team/docs", immutableId: "102", url: "https://github.com/team/docs" } };
  const { result, calls, lookups } = await inventory({
    directory: registered, registered, replies: [multiple, found, denied, { status: "missing" }, foundDocs],
  });
  expect(calls).toHaveLength(5);
  expect(lookups).toEqual([[observation, { ...observation, name: docs.name, id: "team/docs", immutableId: "102" }]]);
  expect(e.Result.getOrThrow(result)).toEqual({ owners: registered, connections: [
    candidate, { ...candidate, repository: docs, immutableId: "102", connectionId: second.connectionId, label: second.connectionId },
  ] });
});

test("a registration lost after a successful GitHub read invalidates discovery", async () => {
  const { result, lookups } = await inventory({ replies: [groups, found] });
  expect(lookups).toEqual([[observation]]);
  expect(e.Result.isFailure(result)).toBe(true);
});

test("even an empty directory requires a successful current registration query", async () => {
  const empty = await inventory({ directory: [], replies: [] });
  expect(empty.calls).toEqual([]);
  expect(empty.lookups).toEqual([[]]);
  expect(e.Result.getOrThrow(empty.result)).toEqual({ owners: [], connections: [] });
  const unavailable = await inventory({ directory: [], replies: [], registered: new JiveServerRefused({
    call: "organizations:registeredRepositoryOwners", reason: "private diagnostics",
  }) });
  expect(e.Result.isFailure(unavailable.result)).toBe(true);
});

test("an identical mounted ID in two organizations is two distinct choices, and a denied read never crosses organizations", async () => {
  const registered = [...directory, { name: "acme", codeRepositories: [site] }];
  const { result, calls, lookups } = await inventory({ directory: registered, registered, replies: [groups, found, groups, found] });
  expect(calls.map(({ organization }) => organization)).toEqual(["studio", "studio", "acme", "acme"]);
  expect(lookups).toEqual([[observation]]);
  expect(e.Result.getOrThrow(result)).toEqual({ owners: registered, connections: [candidate, { ...candidate, organization: "acme" }] });
  const restricted = await inventory({ directory: registered, registered, replies: [groups, found, groups, denied] });
  expect(e.Result.getOrThrow(restricted.result)).toEqual({ owners: registered, connections: [candidate] });
  const revoked = await inventory({ directory: registered, registered: directory, replies: [groups, found, groups, found] });
  expect(e.Result.isFailure(revoked.result)).toBe(true);
});

test.each([
  { reason: "an older connector", answer: refused },
  { reason: "an untyped denial", answer: { status: "refused", reason: "accessDenied" } },
  { reason: "an unknown refusal", answer: { ...refused, code: "timeout" } },
  { reason: "a malformed denial", answer: { status: "refused", code: "accessDenied" } },
  { reason: "a contradictory denial", answer: { ...denied, resource: found.resource } },
  { reason: "a missing reply with a resource", answer: { ...missing, resource: found.resource } },
  { reason: "a missing reply with a refusal", answer: { ...missing, reason: "private diagnostics" } },
  { reason: "a contradictory result", answer: { ...found, code: "accessDenied" } },
  { reason: "a failed request", answer: new JiveServerRefused({ call: "connectors:call", reason: "private diagnostics" }) },
  { reason: "an outage", answer: new JiveServerUnreachable({ call: "connectors:call", url: "private diagnostics", transportFailure: "private diagnostics" }) },
])("a readable account cannot hide $reason on another account or organization", async ({ answer }) => {
  const both = [...directory, { name: "acme", codeRepositories: [site] }];
  for (const input of [
    { directory, replies: [multiple, found, answer] },
    { directory: both, replies: [groups, found, groups, answer] },
  ]) {
    const { result, calls, lookups } = await inventory({ ...input, registered: input.directory });
    expect(calls).toHaveLength(input.replies.length);
    expect(lookups).toEqual([]);
    expect(e.Result.isFailure(result)).toBe(true);
    if (answer instanceof JiveServerUnreachable && e.Result.isFailure(result)) expect(result.failure._tag).toBe("JiveServerUnreachable");
    expect(JSON.stringify(result)).not.toContain("private diagnostics");
  }
});

test.each([
  { reason: "a new organization", registered: [...directory, { name: "acme", codeRepositories: [site] }] },
  { reason: "an unobserved name", registered: [{ name: "studio", codeRepositories: [site, docs] }] },
  { reason: "a duplicate organization", registered: [...directory, ...directory] },
  { reason: "a duplicate repository", registered: [{ name: "studio", codeRepositories: [site, site] }] },
])("rejects $reason in the current registration response", async ({ registered }) => {
  const { result } = await inventory({ replies: [groups, found], registered });
  expect(e.Result.isFailure(result)).toBe(true);
});

test.each([
  { reason: "missing", answer: missing },
  { reason: "denied", answer: denied },
])("a repository that is $reason on every account leaves other verified choices intact", async ({ answer }) => {
  const { result, lookups } = await inventory({
    directory: [{ name: "studio", codeRepositories: [site, docs] }], registered: directory,
    replies: [multiple, found, answer, answer, answer],
  });
  expect(lookups).toEqual([[observation]]);
  expect(e.Result.getOrThrow(result)).toEqual({ owners: directory, connections: [candidate] });
  expect(JSON.stringify(result)).not.toContain("private diagnostics");
});

test("provider and mounted connection IDs work without system names or account logins", async () => {
  const other = { mount: "other", resourceTypes: ["repository"], connections: [{ connectionId: "other:a", enabled: first.enabled }] };
  const accounts = { ...connector, system: "another-implementation", connections: [
    first, { ...first, accountName: "changed" }, { ...second, accountName: "hidden@example.invalid" },
  ] };
  const group = { kind: "git-host", connectors: [other, accounts] };
  const { result } = await inventory({ replies: [{ categories: [group] }, found, found, found], registered: directory });
  expect(e.Result.getOrThrow(result).connections).toEqual([
    candidate, { ...candidate, connectionId: "forge:b", label: "forge:b" }, { ...candidate, connectionId: "other:a", label: "other:a" },
  ]);
  expect(JSON.stringify(result)).not.toContain("hidden@example.invalid");
});

test.each([
  { reason: "another resource", change: { resourceTypes: ["site"], connections: [{ ...first, enabled: [] }] } },
  { reason: "disconnected", change: { connections: [], repositories: automation } },
  { reason: "disabled", change: { connections: [{ ...first, enabled: [] }] } },
])("a complete group with $reason has no eligible connections", async ({ change }) => {
  const group = { kind: "git-host", connectors: [{ ...connector, ...change }] };
  const { result, calls, lookups } = await inventory({ replies: [{ categories: [group] }] });
  expect(e.Result.getOrThrow(result)).toEqual({ owners: [], connections: [] });
  expect(calls).toHaveLength(1);
  expect(lookups).toEqual([[]]);
});

test.each([
  { reason: "another mount", change: { mount: "other" } },
  { reason: "conflicting resource types", change: { resourceTypes: ["site"] } },
  { reason: "conflicting enablement", change: { connections: [first, { ...first, enabled: [] }] } },
  { reason: "absent enablement", change: { connections: [first, { connectionId: "forge:b", accountName: "bob" }] } },
])("no guessed connection or false no-owner result for $reason", async ({ change }) => {
  const group = { kind: "git-host", connectors: [{ ...connector, ...change }] };
  const { result, calls, lookups } = await inventory({ replies: [{ categories: [group] }] });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(calls).toHaveLength(1);
  expect(lookups).toEqual([]);
});

test.each([
  { reason: "transport refusal", answer: new JiveServerRefused({ call: "connectors:call", reason: "private diagnostics" }) },
  { reason: "untyped refusal", answer: refused },
  { reason: "wrong host ID", answer: { ...found, resource: { ...found.resource, id: "another/site" } } },
  { reason: "another host with the same IDs", answer: { ...found, resource: { ...found.resource, url: "https://elsewhere.invalid/team/site" } } },
  { reason: "a credential in the URL", answer: { ...found, resource: { ...found.resource, url: "https://private@github.com/team/site" } } },
  { reason: "renamed owner", answer: { ...found, resource: { ...found.resource, organization: "another" } } },
  { reason: "bad owner ID", answer: { ...found, resource: { ...found.resource, ownerImmutableId: "private diagnostics" } } },
])("an incomplete lookup ($reason) cannot become a partial inventory", async ({ answer }) => {
  const { calls, result, lookups } = await inventory({ replies: [groups, answer] });
  expect(calls).toHaveLength(2);
  expect(lookups).toEqual([]);
  expect(e.Result.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private diagnostics");
});

test("a transfer or name reuse between connection reads cannot mix two repository identities", async () => {
  for (const change of [{ immutableId: "201" }, { ownerImmutableId: "999" }]) {
    const { result, lookups } = await inventory({ replies: [multiple, found, { ...found, resource: { ...found.resource, ...change } }] });
    expect(e.Result.isFailure(result)).toBe(true);
    expect(lookups).toEqual([]);
  }
});

test("a core refusal after host reads never exposes diagnostic text or the preliminary candidates", async () => {
  const registered = new JiveServerRefused({ call: "organizations:registeredRepositoryOwners", reason: "private diagnostics" });
  const { result } = await inventory({ replies: [groups, found], registered });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain("private diagnostics");
});

test("rechecking a local selection never reads the other account, including when CI uses that account", async () => {
  const both = [{ name: "other", codeRepositories: [site] }, ...directory];
  const { source, calls } = reader({ directory: both, replies: [multiple, found], registered: both });
  const current = await e.Effect.runPromise(e.Effect.gen(() => recheckRegisteredConnection({ ...source, candidate })));
  expect(current).toEqual(candidate);
  expect(calls.map(({ organization }) => organization)).toEqual(["studio", "studio"]);
  expect(calls.map(({ args }) => args)).toEqual([
    {}, { connection: "forge:a", module: "repositories", function: "get", args: { id: "team/site" } },
  ]);
});

test.each([
  { reason: "read grant revoked", replies: [multiple, denied], registered: [] },
  { reason: "host reports missing", replies: [multiple, missing], registered: [] },
  { reason: "read unavailable", replies: [multiple, refused], registered: [] },
  { reason: "membership removed", replies: [multiple, found], registered: [] },
  { reason: "repository replaced", replies: [multiple, { ...found, resource: { ...found.resource, immutableId: "201" } }], registered: directory },
  { reason: "repository transferred", replies: [multiple, { ...found, resource: { ...found.resource, ownerImmutableId: "52" } }], registered: directory },
  { reason: "connection detached", replies: [{ categories: [{ kind: "git-host", connectors: [{ ...connector, connections: [second] }] }] }], registered: [] },
])("the selected connection fails closed after $reason", async ({ replies, registered }) => {
  const { source, calls } = reader({ replies, registered });
  const result = await e.Effect.runPromise(e.Effect.result(e.Effect.gen(() => recheckRegisteredConnection({ ...source, candidate }))));
  expect(e.Result.isFailure(result)).toBe(true);
  expect(calls.length).toBeLessThanOrEqual(2);
  expect(JSON.stringify(calls)).not.toContain(second.connectionId);
});
