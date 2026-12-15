import { expect, test } from "bun:test";
import { api, convexUrl } from "@jive-sh/server-client";
import type { FunctionReturnType } from "convex/server";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { modules } from "@/modules";
import { JiveServerImpl } from "./impl";
import type { WorkflowRead } from "@/modules/organizations/workflow-read";
import { type ConnectorGroups, type RepositoryChoices, type RequiredResource } from "./organization-repository";

const required = { name: "infrastructureRepository", provider: "git-host", type: "repository", label: "Infrastructure repository", chosen: false } satisfies RequiredResource;
const grant = { provider: required.provider, resourceType: required.type };
const account = { connectionId: "forge:account-7", enabled: [grant] };
const connector = {
  mount: "forge", offers: [grant], connectHosts: ["app"], connect: { steps: [{ kind: "device-code" }] }, connections: [account],
};
const groups = { canConnect: true, categories: [{ kind: grant.provider, connectors: [connector] }] };
const instance = { name: "Acme/Infra", id: "opaque-id-45", defaultBranch: "main" };
const recorded = { status: "recorded", repository: { owner: "Acme", name: "Infra" } } as const;
const deployment = "https://fixture-org.convex.cloud";
const named = { sessionToken: "machine-session", name: "sample-org" };

async function choose(input: {
  readonly read?: "memberships" | "connectors" | "workflows" | WorkflowRead;
  readonly view?: (path: string) => Response;
  readonly name?: string;
  readonly directory?: unknown;
  readonly workflows?: unknown;
  readonly required?: ReadonlyArray<RequiredResource>;
  readonly groups?: typeof ConnectorGroups.Type;
  readonly choices?: Readonly<Record<string, typeof RepositoryChoices.Type>>;
  readonly record?: FunctionReturnType<typeof api.organizations.chooseRequiredResource>;
  readonly url?: string;
  readonly hosting?: "selfHosted" | "managed";
  readonly role?: "owner" | "member";
  readonly groupResponse?: (authenticated: boolean) => Response;
  readonly access?: unknown;
  readonly failingCall?: string;
} = {}) {
  const calls: Array<{ url: string; path: string; args: e.Schema.JsonObject; authorization: string | undefined }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(async (target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const { path, args } = e.Schema.decodeUnknownSync(e.Schema.Struct({
      path: e.Schema.String, args: e.Schema.JsonObject,
    }))(await request.json());
    const authorization = request.headers.get("Authorization") ?? undefined;
    calls.push({ url: request.url, path, args, authorization });
    expect(request.redirect).toBe("error");
    if (path === "connectors:groups" && input.groupResponse) return input.groupResponse(!!authorization);
    if ((path.startsWith("workflowView:") || path === "workflows:list") && input.view) return input.view(path);
    const value = () => {
      switch (path) {
        case "organizations:requiredResources": return input.required ?? [required];
        case "workflows:list": return input.workflows ?? [{ name: "release", registered: null }, { name: "intake", registered: { version: 5 } }];
        case "organizations:list": return input.directory ?? [{ name: named.name, convexServer: { hosting: input.hosting ?? "managed", url: input.url ?? deployment }, codeRepositories: [] }];
        case "organizationMemberships:list": return { role: input.role ?? "owner", users: [] };
        case "organizations:accessToken": return input.access ?? { token: "organization-token", expiresAt: Date.now() + 600_000 };
        case "connectors:groups": return input.groups ?? groups;
        case "connectors:repositoryChoices": return input.choices?.[typeof args["connection"] === "string" ? args["connection"] : ""] ?? { status: "listed", repositories: [instance] };
        case "organizations:chooseRequiredResource": return input.record ?? recorded;
        default: throw new Error(`Unexpected call ${path}`);
      }
    };
    const body = path === input.failingCall ? { status: "error", errorMessage: "Access denied" } : { status: "success", value: value() };
    return Response.json(body);
  }, { preconnect: globalThis.fetch.preconnect });
  const result = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const server = yield* modules.jiveServer;
      const session = { sessionToken: named.sessionToken, expiresAt: 12345 };
      if (input.read === "memberships") return yield* server.memberOrganizations(session);
      if (input.read === "connectors") return yield* server.listConnectors({ session, name: input.name ?? named.name });
      if (input.read === "workflows") return yield* server.listWorkflows({ session, name: input.name ?? named.name });
      if (input.read !== undefined) return yield* server.readWorkflow({ session, read: input.read });
      return yield* server.chooseOrganizationRepository({ session, name: named.name, repository: { owner: "acme", name: "infra" } });
    }),
    e.Effect.result,
    e.Effect.provide(JiveServerImpl.Layer.pipe(e.Layer.provide(FetchHttpClient.layer))),
    e.Effect.provideService(FetchHttpClient.Fetch, fetch),
  ));
  return { calls, result };
}

test("the membership projection keeps repository ownership but drops deployment details", async () => {
  const member = { name: "dance", codeRepositories: [{ owner: "another-owner", name: "site" }] };
  const { result, calls } = await choose({ read: "memberships", directory: [{ ...member, convexServer: { hosting: "managed", url: deployment } }] });
  expect(result).toEqual(e.Result.succeed([member]));
  expect(calls).toEqual([{ url: convexUrl + "/api/query", path: "organizations:list", args: { sessionToken: named.sessionToken }, authorization: undefined }]);
  expect((await choose({ read: "memberships", directory: [{ name: "dance" }] })).result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizations:list" })));
});

test.each([
  { label: "newline", name: "studio\nforged" },
  { label: "trailing carriage return", name: "studio\r" },
  { label: "tab", name: "studio\tforged" },
  { label: "escape", name: "studio\u001b[2J" },
  { label: "C1 control", name: "studio\u009b2J" },
  { label: "direction override", name: "studio\u202e" },
  { label: "line separator", name: "studio\u2028forged" },
  { label: "paragraph separator", name: "studio\u2029forged" },
])("the membership directory rejects the entire result for a name containing a $label", async ({ name }) => {
  const directory = [{ name: "dance", codeRepositories: [] }, { name, codeRepositories: [] }];
  const { result } = await choose({ read: "memberships", directory });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "organizations:list" })));
  expect(JSON.stringify(result)).not.toContain("studio");
});

test("connector list queries only the selected member deployment and returns mounts without account details", async () => {
  const { result, calls } = await choose({
    read: "connectors",
    directory: [
      { name: "other", convexServer: { hosting: "managed", url: "https://other.convex.cloud" } },
      { name: named.name, convexServer: { hosting: "managed", url: deployment } },
    ],
    groups: { canConnect: false, categories: [
      { kind: "git-host", connectors: [connector, { ...connector, mount: "archive", connect: null, connectHosts: [], connections: [] }] },
      { kind: "static-site-host", connectors: [connector] },
    ] },
  });
  expect(result).toEqual(e.Result.succeed(["archive", "forge"]));
  expect(calls).toEqual([
    { url: convexUrl + "/api/query", path: "organizations:list", args: { sessionToken: named.sessionToken }, authorization: undefined },
    { url: convexUrl + "/api/action", path: "organizations:accessToken", args: { sessionToken: named.sessionToken, organization: named.name }, authorization: undefined },
    { url: deployment + "/api/query", path: "connectors:groups", args: {}, authorization: "Bearer organization-token" },
  ]);
});

test("a successful empty connector inventory returns no mounts", async () => {
  const { result } = await choose({ read: "connectors", groups: { canConnect: false, categories: [] } });
  expect(result).toEqual(e.Result.succeed([]));
});

test.each([
  { label: "typed nonmember name", name: "other", last: "organizations:list" },
  { label: "no deployment", directory: [{ name: named.name }], last: "organizations:list" },
  { label: "ambiguous organization", directory: [named, named].map(({ name }) => ({ name, convexServer: { hosting: "managed", url: deployment } })), last: "organizations:list" },
  { label: "self-hosted", hosting: "selfHosted" as const, last: "organizations:list" },
  { label: "untrusted host", url: deployment + ".invalid", last: "organizations:list" },
  { label: "membership revoked", failingCall: "organizations:accessToken", last: "organizations:accessToken" },
  { label: "expired token", access: { token: "organization-token", expiresAt: 1 }, last: "organizations:accessToken" },
])("connector list stops at the authority for $label", async (input) => {
  const { result, calls } = await choose({ ...input, read: "connectors" });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: input.last })));
  expect(calls.at(-1)?.path).toBe(input.last);
  expect(calls.every(({ url }) => url.startsWith(convexUrl + "/api/"))).toBe(true);
  for (const sensitive of ["Access denied", "organization-token", named.sessionToken]) expect(JSON.stringify(result)).not.toContain(sensitive);
});

test("workflow list sends a scoped bearer only to the directory's managed server and returns only names", async () => {
  const { result, calls } = await choose({ read: "workflows" });
  expect(result).toEqual(e.Result.succeed(["release", "intake"]));
  expect(calls).toEqual([
    { url: convexUrl + "/api/query", path: "organizations:list", args: { sessionToken: named.sessionToken }, authorization: undefined },
    { url: convexUrl + "/api/action", path: "organizations:accessToken", args: { sessionToken: named.sessionToken, organization: named.name }, authorization: undefined },
    { url: deployment + "/api/query", path: "workflows:list", args: {}, authorization: "Bearer organization-token" },
  ]);
});

test.each([
  { name: "not-a-membership", last: "organizations:list" },
  { url: "https://fixture-org.convex.cloud.example.invalid", last: "organizations:list" },
  { access: { token: "organization-token", expiresAt: 1 }, last: "organizations:accessToken" },
  { failingCall: "workflows:list", last: "workflows:list" },
  { workflows: [{ name: "organization-token" }], last: "workflows:list" },
  { workflows: [{ name: 123 }], last: "workflows:list" },
])("a refused or malformed workflow read stops at $last and never repeats credentials", async (input) => {
  const { result, calls } = await choose({ ...input, read: "workflows" });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: input.last })));
  expect(calls.at(-1)?.path).toBe(input.last);
  expect(JSON.stringify(result)).not.toContain("organization-token");
  expect(JSON.stringify(result)).not.toContain(named.sessionToken);
});

test.each([
  { label: "a second line", name: "release\nextra" },
  { label: "a tab", name: "review\tforged" },
  { label: "an escape", name: "release\u001b[2J" },
  { label: "a C1 control", name: "release\u009b2J" },
  { label: "a directional override", name: "re\u202elease" },
  { label: "a blank name", name: "   " },
])("workflow list rejects the entire directory for $label", async ({ name }) => {
  const { result } = await choose({ read: "workflows", workflows: [{ name: "valid" }, { name }] });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "workflows:list", reason: expect.stringContaining("unexpected response") })));
});

test.each([
  { body: { status: "error", errorMessage: "private stack", errorData: "private data" }, reason: "unexpected response" },
  { body: { status: "error", errorMessage: "private stack", errorData: { tag: "WorkflowAccessRefused" } }, reason: "refused access" },
  { body: { status: "success", value: [{ name: named.sessionToken }] }, reason: "credential" },
  { body: { status: "success", value: [{ name: "release", [named.sessionToken]: "private" }] }, reason: "credential" },
  { body: { status: "success", value: [{ name: "release", ["organization-token"]: "private" }] }, reason: "credential" },
  { body: { status: "error", errorMessage: "private organization-token" }, reason: "credential" },
])("workflow listing screens credentials and reports only fixed reasons ($reason)", async ({ body, reason }) => {
  const { result, calls } = await choose({ read: "workflows", view: () => Response.json(body) });
  expect(calls).toHaveLength(3);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "workflows:list", reason: expect.stringContaining(reason) })));
  for (const sensitive of ["private", "organization-token", named.sessionToken]) expect(JSON.stringify(result)).not.toContain(sensitive);
});

const workflowTarget = { name: named.name, workflow: "release" };
const taskRead = { _tag: "Task", ...workflowTarget, task: "t1" } as const;
const taskRecord = { id: "t1", workflow: "release", fields: {}, files: [], places: [], stepRuns: [] };

test("a task listing keeps one member identity across pages and sends only the scoped bearer to the selected deployment", async () => {
  let page = 0;
  const { result, calls } = await choose({
    read: { _tag: "Tasks", ...workflowTarget },
    directory: [
      { name: "other", convexServer: { hosting: "managed", url: "https://other.convex.cloud" } },
      { name: named.name, convexServer: { hosting: "managed", url: deployment } },
    ],
    view: () => Response.json({ status: "success", value: page++ === 0
      ? { page: ["t1"], isDone: false, continueCursor: "next" }
      : { page: ["t2"], isDone: true, continueCursor: "" } }),
  });
  expect(result).toEqual(e.Result.succeed({ _tag: "Tasks", value: ["t1", "t2"] }));
  expect(calls).toEqual([
    { url: convexUrl + "/api/query", path: "organizations:list", args: { sessionToken: named.sessionToken }, authorization: undefined },
    { url: convexUrl + "/api/action", path: "organizations:accessToken", args: { sessionToken: named.sessionToken, organization: named.name }, authorization: undefined },
    ...[null, "next"].map((cursor) => ({
      url: deployment + "/api/query", path: "workflowView:taskIds",
      args: { workflow: "release", paginationOpts: { numItems: 100, cursor } }, authorization: "Bearer organization-token",
    })),
  ]);
});

test("a deployment without the retained ID query fails without falling back to graph counts or places", async () => {
  const { result, calls } = await choose({
    read: { _tag: "Tasks", ...workflowTarget },
    view: () => Response.json({ code: "FunctionPathNotFound", message: "Could not find public function for 'workflowView:taskIds'." }, { status: 404 }),
  });
  expect(calls.map(({ path }) => path)).toEqual(["organizations:list", "organizations:accessToken", "workflowView:taskIds"]);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ reason: "This deployment does not export the member query workflowView:taskIds." })));
});

test.each([
  { label: "missing membership", directory: [], last: "organizations:list" },
  { label: "no deployment", directory: [{ name: named.name }], last: "organizations:list" },
  { label: "self-hosted", hosting: "selfHosted" as const, last: "organizations:list" },
  { label: "untrusted host", url: deployment + ".invalid", last: "organizations:list" },
  { label: "membership revoked", failingCall: "organizations:accessToken", last: "organizations:accessToken" },
  { label: "expired grant", access: { token: "organization-token", expiresAt: 1 }, last: "organizations:accessToken" },
])("a task read stops at the authority for $label", async (input) => {
  const { result, calls } = await choose({ ...input, read: taskRead });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: input.last })));
  expect(calls.at(-1)?.path).toBe(input.last);
  expect(calls.every(({ url }) => url.startsWith(convexUrl + "/api/"))).toBe(true);
});

test.each([
  { status: 404, body: { code: "FunctionPathNotFound", message: "Could not find public function for 'workflowView:task'." }, reason: "does not export" },
  { status: 200, body: { status: "error", errorMessage: "[Request ID: bdaccbbea0952e10] Server Error\nCould not find public function for 'workflowView:task'.\n" }, reason: "does not export" },
  { status: 200, body: { status: "error", errorMessage: "private", errorData: { tag: "WorkflowAccessRefused" } }, reason: "refused access" },
  { status: 401, body: { code: "NoAuthProvider", message: "private" }, reason: "refused access" },
  { status: 403, body: { status: "success", value: taskRecord }, reason: "refused access" },
  { status: 200, body: { status: "error", errorMessage: "private", errorData: { tag: "WorkflowNotRegistered" } }, reason: "no registered workflow" },
  { status: 200, body: { status: "success", value: { ...taskRecord, fields: { key: "organization-token" } } }, reason: "credential" },
  { status: 200, body: { status: "success", value: { ...taskRecord, fields: { [named.sessionToken]: "private" } } }, reason: "credential" },
  { status: 200, body: { status: "error", errorMessage: "Bearer organization-token" }, reason: "credential" },
  { status: 200, body: { status: "success", value: { id: "t1" } }, reason: "unexpected response" },
])("the member query fails without fallback or disclosure on HTTP $status ($reason)", async ({ status, body, reason }) => {
  const { calls, result } = await choose({ read: taskRead, view: () => Response.json(body, { status }) });
  expect(calls).toHaveLength(3);
  expect(calls.at(-1)).toEqual({
    url: deployment + "/api/query", path: "workflowView:task", args: { workflow: "release", task: "t1" }, authorization: "Bearer organization-token",
  });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "workflowView:task", reason: expect.stringContaining(reason) })));
  for (const sensitive of ["private", "organization-token", named.sessionToken]) expect(JSON.stringify(result)).not.toContain(sensitive);
});

test("an unreachable member deployment fails without trying another host or returning the transport error text", async () => {
  const { calls, result } = await choose({
    read: taskRead,
    view: () => { throw new TypeError("private organization-token"); },
  });
  expect(calls.map(({ path }) => path)).toEqual(["organizations:list", "organizations:accessToken", "workflowView:task"]);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerUnreachable", call: "workflowView:task" })));
  for (const sensitive of ["private", "organization-token", named.sessionToken]) expect(JSON.stringify(result)).not.toContain(sensitive);
});

test("only an eligible connection sees the scoped token and Jive records the instance ID it listed", async () => {
  const other = { ...account, connectionId: "forge:other" };
  const { calls, result } = await choose({
    groups: { ...groups, categories: [
      { kind: "other-provider", connectors: [connector] },
      { kind: "git-host", connectors: [
        { ...connector, offers: [] },
        { ...connector, connections: [other, { connectionId: "forge:disabled", enabled: [] }, { ...account, connectionId: "another:account-7" }, account] },
      ] },
    ] },
    choices: { [other.connectionId]: { status: "listed", repositories: [
      { ...instance, name: "DifferentOwner/Infra" }, { ...instance, name: "Acme/Infrastructure" },
    ] } },
  });
  expect(result).toEqual(e.Result.succeed(recorded));
  expect(calls).toEqual([
    { url: convexUrl + "/api/query", path: "organizations:requiredResources", args: named, authorization: undefined },
    { url: convexUrl + "/api/query", path: "organizations:list", args: { sessionToken: named.sessionToken }, authorization: undefined },
    { url: convexUrl + "/api/action", path: "organizations:accessToken", args: { sessionToken: named.sessionToken, organization: named.name }, authorization: undefined },
    { url: deployment + "/api/query", path: "connectors:groups", args: {}, authorization: "Bearer organization-token" },
    ...[other, account].map(({ connectionId }) => ({
      url: deployment + "/api/action", path: "connectors:repositoryChoices", authorization: "Bearer organization-token",
      args: { resource: required.name, connection: connectionId },
    })),
    { url: convexUrl + "/api/action", path: "organizations:chooseRequiredResource", authorization: undefined,
      args: { ...named, resource: required.name, connection: account.connectionId, instance: instance.id } },
  ]);
});

test.each([
  { label: "no connector", connectors: [] },
  { label: "no connection", connectors: [{ ...connector, connections: [] }] },
  { label: "another provider's type", connectors: [{ ...connector, offers: [{ ...grant, provider: "other" }] }] },
  { label: "no repository grant", connectors: [{ ...connector, connections: [{ ...account, enabled: [{ ...grant, resourceType: "organization" }] }] }] },
  { label: "an extension-only connector", connectors: [{ ...connector, connectHosts: ["extension"] }] },
])("$label leaves the choice to the owner", async ({ connectors }) => {
  const { calls, result } = await choose({ groups: { canConnect: true, categories: [{ kind: "git-host", connectors }] } });
  expect(result).toEqual(e.Result.succeed({ status: "needsChoice", reason: expect.stringContaining("No git host connection") }));
  expect(calls.at(-1)?.path).toBe("connectors:groups");
});

test.each([
  { label: "no matching full name", repositories: [{ ...instance, name: "Infra" }], reason: "No eligible connection lists" },
  { label: "two matching instances", repositories: [instance, { ...instance, id: "other-id" }], reason: "More than one" },
])("$label leaves the choice unrecorded", async ({ repositories, reason }) => {
  const { result, calls } = await choose({ choices: { [account.connectionId]: { status: "listed", repositories } } });
  expect(result).toEqual(e.Result.succeed({ status: "needsChoice", reason: expect.stringContaining(reason) }));
  expect(calls.at(-1)?.path).toBe("connectors:repositoryChoices");
});

test("a match on two connections is ambiguous even when they return the same repository ID", async () => {
  const second = { ...connector, mount: "second", connections: [{ ...account, connectionId: "second:account" }] };
  const { result, calls } = await choose({ groups: { canConnect: true, categories: [{ kind: "git-host", connectors: [connector, second] }] } });
  expect(result).toEqual(e.Result.succeed({ status: "needsChoice", reason: expect.stringContaining("More than one") }));
  expect(calls.at(-1)?.path).toBe("connectors:repositoryChoices");
});

test("a listing refusal on another connection keeps a partial search from recording a match", async () => {
  const second = { ...account, connectionId: "forge:second" };
  const { result, calls } = await choose({
    groups: { canConnect: true, categories: [{ kind: "git-host", connectors: [{ ...connector, connections: [account, second] }] }] },
    choices: { [second.connectionId]: { status: "refused", reason: "Reconnect the account." } },
  });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ reason: "Reconnect the account." })));
  expect(calls.at(-1)?.path).toBe("connectors:repositoryChoices");
});

test.each([
  { label: "the default branch changed", reason: "That repository's default branch must be main." },
  { label: "another organization holds it", reason: "That repository is already registered." },
])("$label surfaces the server's refusal", async ({ reason }) => {
  const { result } = await choose({ record: { status: "refused", reason } });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizations:chooseRequiredResource", reason })));
});

test("an owner check failure stops before listing and a failed record is never reported as success", async () => {
  const denied = await choose({ groups: { ...groups, canConnect: false } });
  expect(denied.result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:groups" })));
  expect(denied.calls.at(-1)?.path).toBe("connectors:groups");
  const failed = await choose({ failingCall: "organizations:chooseRequiredResource" });
  expect(failed.result).toEqual(e.Result.fail(expect.objectContaining({ reason: "Access denied" })));
});

test.each([
  { url: "https://example.invalid" },
  { url: "https://fixture-org.convex.cloud.example.invalid" },
  { url: "https://fixture-org.convex.cloud@other.convex.cloud" },
  { url: deployment, hosting: "selfHosted" as const },
])("only a directory entry for a managed tenant origin can receive a token (%j)", async (target) => {
  const { result, calls } = await choose(target);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizations:list" })));
  expect(calls.at(-1)?.path).toBe("organizations:list");
});

// Captured from an empty loopback Convex backend, with and without production error redaction.
const noProvider = { code: "NoAuthProvider", message: "No auth provider found matching the given token" };
const noProvidersConfigured = { ...noProvider, message: noProvider.message + " (no providers configured). Check convex/auth.config.ts." };
const missingPath = { code: "FunctionPathNotFound", message: "Could not find public function for 'connectors:groups'." };
const serverError = "[Request ID: bdaccbbea0952e10] Server Error";
const missingQuery = { status: "error", errorMessage: `${serverError}\n${missingPath.message}\n` };

const connectorReply = (mount: string) => ({
  status: "success", value: { canConnect: false, categories: [{ kind: grant.provider, connectors: [{ ...connector, mount }] }] },
});

test.each([
  { status: 404, body: missingPath, reason: "does not export" },
  { status: 200, body: missingQuery, reason: "does not export" },
  { status: 401, body: noProvider, reason: "refused access" },
  { status: 403, body: connectorReply("forge"), reason: "refused access" },
  { status: 200, body: { status: "error", errorMessage: "private", errorData: "private" }, reason: "refused" },
  { status: 200, body: { status: "success", value: { canConnect: true } }, reason: "invalid response" },
  { status: 200, body: connectorReply("forge\nprivate"), reason: "invalid connector list" },
  { status: 200, body: connectorReply(named.sessionToken), reason: "credential" },
  { status: 200, body: { ...connectorReply("forge"), [named.sessionToken]: "private" }, reason: "credential" },
  { status: 200, body: connectorReply("organization-token"), reason: "credential" },
  { status: 500, body: { status: "error", errorMessage: "Bearer organization-token" }, reason: "credential" },
])("connector list stops after one authenticated query on HTTP $status ($reason)", async ({ status, body, reason }) => {
  const { result, calls } = await choose({ read: "connectors", groupResponse: () => Response.json(body, { status }) });
  expect(calls.slice(2)).toEqual([
    { url: deployment + "/api/query", path: "connectors:groups", args: {}, authorization: "Bearer organization-token" },
  ]);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:groups", reason: expect.stringContaining(reason) })));
  for (const sensitive of ["private", "organization-token", named.sessionToken]) expect(JSON.stringify(result)).not.toContain(sensitive);
});

test("an unreachable connector deployment fails without fallback or disclosure", async () => {
  const { result, calls } = await choose({
    read: "connectors",
    groupResponse: () => { throw new TypeError("private organization-token"); },
  });
  expect(calls.map(({ path }) => path)).toEqual(["organizations:list", "organizations:accessToken", "connectors:groups"]);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerUnreachable", call: "connectors:groups" })));
  for (const sensitive of ["private", "organization-token", named.sessionToken]) expect(JSON.stringify(result)).not.toContain(sensitive);
});

const pending = { status: "needsChoice", reason: expect.stringContaining("after server setup") } as const;

test.each([
  { auth: noProvidersConfigured, status: 200, body: missingQuery },
  { auth: noProvider, status: 404, body: missingPath },
])("a missing connector query on a new organization leaves the owner an app choice ($status)", async ({ auth, status, body }) => {
  const { result, calls } = await choose({ groupResponse: (authenticated) =>
    authenticated ? Response.json(auth, { status: 401 }) : Response.json(body, { status }) });
  expect(result).toEqual(e.Result.succeed(pending));
  expect(calls.slice(3)).toEqual([
    { url: deployment + "/api/query", path: "connectors:groups", args: {}, authorization: "Bearer organization-token" },
    { url: deployment + "/api/query", path: "connectors:groups", args: {}, authorization: undefined },
    { url: convexUrl + "/api/query", path: "organizationMemberships:list", args: named, authorization: undefined },
  ]);
});

test("a missing query after successful authentication still requires the owner's role on core", async () => {
  const groupResponse = () => Response.json(missingPath, { status: 404 });
  expect((await choose({ groupResponse })).result).toEqual(e.Result.succeed(pending));
  const { result, calls } = await choose({ groupResponse, role: "member" });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizationMemberships:list" })));
  expect(calls).toHaveLength(5);
});

test.each([
  { label: "a redacted server error", status: 200, body: { status: "error", errorMessage: serverError } },
  { label: "an application refusal quoting the missing query", status: 200, body: { ...missingQuery, errorData: "Access denied" } },
  { label: "a different missing function", status: 404, body: { ...missingPath, message: "Could not find public function for 'other:groups'." } },
  { label: "a redirect", status: 307, body: missingPath },
  { label: "a malformed reply", status: 200, body: {} },
  { label: "a deployed query", status: 200, body: { status: "success", value: groups } },
])("a provider mismatch followed by $label preserves the authentication failure", async ({ status, body }) => {
  const { result, calls } = await choose({ groupResponse: (authenticated) =>
    authenticated ? Response.json(noProvider, { status: 401 }) : Response.json(body, { status }) });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:groups", reason: expect.stringContaining("HTTP 401") })));
  expect(calls.at(-1)?.authorization).toBeUndefined();
  expect(calls).toHaveLength(5);
});

test.each([
  { status: 403, body: noProvider }, { status: 401, body: { code: "InvalidAuthHeader", message: noProvider.message } },
  { status: 401, body: { ...noProvider, message: "The configured provider rejected this audience." } },
  { status: 200, body: { status: "error", errorData: missingPath.message, errorMessage: "Access denied" } },
  { status: 500, body: { status: "success", value: groups } },
])("a real connector failure is never retried anonymously or accepted (%j)", async ({ status, body }) => {
  const { result, calls } = await choose({ groupResponse: () => Response.json(body, { status }) });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:groups" })));
  expect(calls).toHaveLength(4);
});

test("a lost anonymous check never becomes a deferred choice", async () => {
  const { result } = await choose({ groupResponse: (authenticated) => {
    if (authenticated) return Response.json(noProvider, { status: 401 });
    throw new TypeError("Connection lost");
  } });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerUnreachable", call: "connectors:groups" })));
});

test("reflected credentials stay out of refusals and an invalid token reply never reaches the tenant", async () => {
  const tenant = await choose({ choices: { [account.connectionId]: { status: "refused", reason: "Rejected Bearer organization-token" } } });
  expect(tenant.result).toEqual(e.Result.fail(expect.objectContaining({ reason: "The server returned a credential in its reply." })));
  const core = await choose({ record: { status: "refused", reason: `Rejected ${named.sessionToken}` } });
  expect(JSON.stringify(core.result)).not.toContain(named.sessionToken);
  for (const access of [{ token: named.sessionToken, expiresAt: Date.now() + 60_000 }, { token: "missing-expiry" }, { token: "expired", expiresAt: 0 }]) {
    const denied = await choose({ access });
    expect(denied.result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizations:accessToken" })));
    expect(denied.calls.at(-1)?.url).toBe(convexUrl + "/api/action");
  }
});

test("the flag satisfies only the infrastructure repository when other generic resources are pending", async () => {
  const other = { ...required, name: "sourceMirror", label: "Source mirror" };
  const { result, calls } = await choose({ required: [other, required] });
  expect(result).toEqual(e.Result.succeed({ ...recorded, remaining: ["Source mirror"] }));
  expect(calls.at(-1)?.args["resource"]).toBe(required.name);
});

test.each([
  { label: "no required resources", resources: [], status: "satisfied" },
  { label: "already chosen", resources: [{ ...required, chosen: true }], status: "satisfied" },
  { label: "a different repository requirement", resources: [{ ...required, name: "otherRepository" }], status: "needsChoice" },
  { label: "a different provider for this name", resources: [{ ...required, provider: "another-provider" }], status: "needsChoice" },
])("$label queries requirements without binding the flag to another resource", async ({ resources, status }) => {
  const { result, calls } = await choose({ required: resources });
  expect(result).toEqual(e.Result.succeed(expect.objectContaining({ status })));
  expect(calls).toHaveLength(1);
});
