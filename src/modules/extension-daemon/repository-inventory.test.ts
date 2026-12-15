import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import { expect, test } from "bun:test";
import type { FunctionReturnType } from "convex/server";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import type { EffectGen } from "effective-modules";
import { mkdtempSync, rmSync } from "node:fs";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused, IDaemonClient } from "@/modules/daemon-client/interface";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import type { connectorGroups } from "@/modules/jive-server/organization-repository";
import type { connectorRepositoryGet } from "@/modules/jive-server/repository-contract";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import type { RepositoryRead } from "@/modules/organizations/repository-read";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import type { ISession, SignInFailed } from "@/modules/session/interface";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { ExtensionDaemonImpl } from "./impl";
import { RELAYED_REQUESTS } from "./protocol";
import { serveExtensionDaemon } from "./socket-server";

const signedIn = { sessionToken: "fixture-person", expiresAt: 1 };
const repository = { owner: "Team", name: "Site" };
const inventory = { _tag: "Inventory", repositories: [repository, { owner: "TEAM", name: "site" }] } as const;
const studio = { name: "studio", codeRepositories: [repository] };
const docs = { owner: "Team", name: "Docs" };
const dance = { name: "dance", codeRepositories: [docs] };
const managed = (owner: typeof studio) => ({ ...owner, convexServer: { hosting: "managed", url: "https://" + owner.name + ".convex.cloud" } });
const first = { connectionId: "forge:a", accountName: "alice", resources: null, enabled: [{ provider: "git-host", resourceType: "repository" }] };
const second = { ...first, connectionId: "forge:b", accountName: "bob" };
const groups = (connections: Array<typeof first>) => ({
  canConnect: false, categories: [{ kind: "git-host", name: "Git host", connectors: [{
    mount: "forge", name: "GitHub", system: "github", resourceTypes: ["repository"], offers: [], connectHosts: [], connect: null,
    connections, repositories: [{ id: "101", name: "team/site", connectionId: second.connectionId }],
  }] }],
} satisfies FunctionReturnType<typeof connectorGroups>);
const observation = { id: "team/site", immutableId: "101", ownerImmutableId: "51", ...repository };
const docsObservation = { ...observation, ...docs, id: "team/docs", immutableId: "102" };
const foundRepository = ({ id, immutableId, ownerImmutableId, owner, name }: typeof observation) => ({
  status: "found",
  resource: {
    id, immutableId, ownerImmutableId, organization: owner, name, visibility: "private", defaultBranch: "main",
    protected: true, url: "https://github.com/" + id,
  },
} satisfies FunctionReturnType<typeof connectorRepositoryGet>);
const found = foundRepository(observation);
const unclassified = { status: "refused", reason: "private" } as const;
const denied = { ...unclassified, code: "accessDenied" } as const;
const success = (value: unknown) => Response.json({ status: "success", value });
const list = "organizations:list";
const access = "organizations:accessToken";
const catalog = "connectors:groups";
const get = "connectors:call";
const owners = "organizations:registeredRepositoryOwners";

interface Call {
  readonly path: string;
  readonly url: string;
  readonly args: e.Schema.JsonObject;
  readonly authorization: string | null;
  readonly redirect: Request["redirect"];
}
interface Fixture {
  readonly calls: Call[];
  readonly routes: Map<string, (call: Call) => Response | Promise<Response>>;
  readonly session: ISession;
  readonly client: IDaemonClient;
  readonly peer: { installed: boolean };
}

type FixtureError = string | SignInFailed | DaemonDidNotAnswer | DaemonNotRunning | DaemonRefused;

function run(check: (fixture: Fixture) => EffectGen<void, FixtureError>) {
  const home = mkdtempSync("node_modules/repo-ipc-");
  const calls: Call[] = [];
  const peer = { installed: true };
  const routes: Fixture["routes"] = new Map();
  routes.set(list, () => success([managed(studio)]));
  routes.set(access, ({ args }) => success({ token: "bearer-" + args["organization"], expiresAt: Date.now() + 600_000 }));
  routes.set(catalog, () => success(groups([second, first])));
  routes.set(get, () => success(found));
  routes.set(owners, ({ args }) => {
    const repositories = args["repositories"];
    const observed = (expected: typeof observation) =>
      Array.isArray(repositories) && repositories.some((entry) => e.Equal.equals(entry, expected));
    return success([...(observed(observation) ? [studio] : []), ...(observed(docsObservation) ? [dance] : [])]);
  });
  routes.set("pipelineSessions:signIn", () => success({ status: "signedIn", sessionToken: "job", expiresAt: Date.now() + 60_000 }));
  const fetch: typeof globalThis.fetch = Object.assign(async (target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const body = e.Schema.decodeUnknownSync(e.Schema.Struct({ path: e.Schema.String, args: e.Schema.JsonObject }))(await request.json());
    const call = { ...body, url: request.url, authorization: request.headers.get("authorization"), redirect: request.redirect };
    calls.push(call);
    const route = routes.get(call.path);
    if (!route) throw new Error("Unexpected server request");
    return route(call);
  }, { preconnect: globalThis.fetch.preconnect });
  const layer = e.pipe(
    ExtensionDaemonImpl.Layer,
    e.Layer.provideMerge(DaemonClientImpl.Layer),
    e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
    e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.mockLayer({})),
    e.Layer.provideMerge(MachineSignInImpl.mockLayer({})),
    e.Layer.provideMerge(MachineIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({ *idToken() { return "fixture-job"; } })),
    e.Layer.provideMerge(JiveServerImpl.Layer),
    e.Layer.provideMerge(FetchHttpClient.layer),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );
  return e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const session = yield* modules.session;
      yield* session.adopt(signedIn);
      yield* serveExtensionDaemon(jiveHomePaths(home).daemonSocket, () => peer.installed);
      yield* check({ calls, routes, session, client: yield* modules.daemonClient, peer });
    }),
    e.Effect.scoped,
    e.Effect.provide(layer),
    e.Effect.provideService(FetchHttpClient.Fetch, fetch),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
}

function* refused({ client, read }: { client: IDaemonClient; read: RepositoryRead }) {
  const result = yield* e.Effect.result(e.Effect.gen(() => client.readRegisteredRepositories(read)));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "DaemonRefused" })));
  for (const secret of ["fixture-person", "bearer-", "private", "convex.cloud"]) expect(JSON.stringify(result)).not.toContain(secret);
}

test("one CLI batch reads all managed member accounts with scoped credentials, then checks one exact selection", () =>
  run(function* ({ calls, routes, client }) {
    routes.set(list, () => success([managed(studio), managed(dance), { name: "Legacy QA", codeRepositories: [] }]));
    routes.set(get, ({ url }) => success(url === managed(dance).convexServer.url + "/api/action" ? foundRepository(docsObservation) : found));
    const result = yield* client.readRegisteredRepositories({ ...inventory, repositories: [...inventory.repositories, docs] });
    if (result._tag !== "Inventory") return yield* e.Effect.die("Expected an inventory");
    expect(result.owners).toEqual([studio, dance]);
    expect(result.connections.map(({ organization, connectionId, label }) => ({ organization, connectionId, label }))).toEqual([
      { organization: "studio", connectionId: "forge:a", label: "forge:a" },
      { organization: "studio", connectionId: "forge:b", label: "forge:b" },
      { organization: "dance", connectionId: "forge:a", label: "forge:a" },
      { organization: "dance", connectionId: "forge:b", label: "forge:b" },
    ]);
    expect(new Set(result.connections.map(({ observationId }) => observationId)).size).toBe(4);
    for (const secret of ["fixture-person", "bearer-", "private", "convex.cloud", "gitIdentity", "signing", "transport"]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    const core = ({ path, args }: { path: string; args: e.Schema.JsonObject }): Call => ({
      path, args, authorization: null, url: convexUrl + (path === access ? "/api/action" : "/api/query"), redirect: "error",
    });
    const directory = core({ path: list, args: { sessionToken: signedIn.sessionToken } });
    const ownership = (repositories: Array<typeof observation>) => core({ path: owners, args: { sessionToken: signedIn.sessionToken, repositories } });
    const member = ({ org, accounts, id }: { org: typeof studio; accounts: string[]; id: string }): Call[] => {
      const authorization = "Bearer bearer-" + org.name;
      const url = managed(org).convexServer.url;
      return [
        core({ path: access, args: { sessionToken: signedIn.sessionToken, organization: org.name } }),
        directory,
        { path: catalog, url: url + "/api/query", args: {}, authorization, redirect: "error" },
        ...accounts.flatMap((connection): Call[] => [
          directory,
          { path: get, url: url + "/api/action", authorization, redirect: "error",
            args: { connection, module: "repositories", function: "get", args: { id } } },
        ]),
      ];
    };
    const accounts = ["forge:a", "forge:b"];
    expect(calls).toEqual([
      directory, ...member({ org: studio, accounts, id: "team/site" }), ...member({ org: dance, accounts, id: "team/docs" }),
      ownership([observation, docsObservation]), directory,
    ]);
    calls.length = 0;
    const candidate = result.connections[2]!;
    expect(yield* client.readRegisteredRepositories({ _tag: "Recheck", candidate })).toEqual({
      _tag: "Recheck", observationId: candidate.observationId,
    });
    expect(calls).toEqual([directory, ...member({ org: dance, accounts: ["forge:a"], id: "team/docs" }), ownership([docsObservation]), directory]);
  }));

test("the peer must be the installed CLI and the saved session must be personal", () =>
  run(function* ({ peer, client, session, calls }) {
    const relayed: readonly string[] = RELAYED_REQUESTS;
    expect(relayed).not.toContain("ReadRegisteredRepositories");
    peer.installed = false;
    yield* refused({ client, read: inventory });
    peer.installed = true;
    yield* session.forget();
    yield* refused({ client, read: inventory });
    yield* session.signInAsPipeline();
    yield* refused({ client, read: inventory });
    expect(calls.map(({ path }) => path)).toEqual(["pipelineSessions:signIn"]);
  }));

test.each([
  { name: "the core query is not deployed", path: owners, answer: () => Response.json({ code: "FunctionPathNotFound", message: "private" }, { status: 404 }) },
  { name: "authorization failed", path: access, answer: () => Response.json({ status: "error", errorMessage: "private" }) },
  { name: "a member token expired", path: access, answer: () => success({ token: "expired", expiresAt: 1 }) },
  { name: "the deployment is self-hosted", path: list, answer: () => success([{ ...studio, convexServer: { hosting: "selfHosted", url: managed(studio).convexServer.url } }]) },
  { name: "the URL has a deceptive suffix", path: list, answer: () => success([{ ...studio, convexServer: { hosting: "managed", url: "https://studio.convex.cloud.private" } }]) },
  { name: "the directory is ambiguous", path: list, answer: () => success([managed(studio), managed(studio)]) },
  { name: "a membership contains a line break", path: list, answer: () => success([managed(studio), { name: "QA\nTeam", codeRepositories: [] }]) },
  { name: "the connector query is missing", path: catalog, answer: () => Response.json({ status: "error", errorMessage: "private" }) },
  { name: "the credential appears as a key", path: catalog, answer: () => success({ ...groups([first]), [signedIn.sessionToken]: "" }) },
  { name: "a token appears in metadata", path: get, answer: () => success({ ...found, diagnostic: "bearer-studio" }) },
  { name: "the organization is unreachable", path: get, answer: () => Promise.reject(new TypeError("private")) },
  { name: "a malformed ownership result", path: owners, answer: () => success([{ name: "private" }]) },
])("no partial results, diagnostics, grants or unauthenticated retries when $name", ({ path, answer }) =>
  run(function* ({ client, routes, calls }) {
    routes.set(path, answer);
    yield* refused({ client, read: inventory });
    expect(calls.at(-1)?.path).toBe(path);
    expect(calls.filter((call) => call.path === path)).toHaveLength(1);
  }));

test("even a zero-match answer requires the live ownership query", () =>
  run(function* ({ client, routes, calls }) {
    routes.set(list, () => success([]));
    expect(yield* client.readRegisteredRepositories(inventory)).toEqual({ _tag: "Inventory", owners: [], connections: [] });
    expect(calls.map(({ path }) => path)).toEqual([list, owners, list]);
    expect(calls[1]?.args).toEqual({ sessionToken: signedIn.sessionToken, repositories: [] });
    routes.set(owners, () => Response.json({ status: "error", errorMessage: "private" }));
    yield* refused({ client, read: inventory });
  }));

test("a confirmed denial excludes just that account, and revocation invalidates the selected account", () =>
  run(function* ({ client, calls, routes }) {
    routes.set(get, ({ args }) => success(args["connection"] === first.connectionId ? found : denied));
    const result = yield* client.readRegisteredRepositories(inventory);
    if (result._tag !== "Inventory") return yield* e.Effect.die("Expected an inventory");
    expect(result.owners).toEqual([studio]);
    expect(result.connections.map(({ connectionId }) => connectionId)).toEqual([first.connectionId]);
    expect(calls.filter(({ path }) => path === get).map(({ args }) => args["connection"])).toEqual([first.connectionId, second.connectionId]);
    expect(JSON.stringify(result)).not.toContain(denied.reason);

    calls.length = 0;
    routes.set(get, () => success(denied));
    yield* refused({ client, read: { _tag: "Recheck", candidate: result.connections[0]! } });
    expect(calls.filter(({ path }) => path === get).map(({ args }) => args["connection"])).toEqual([first.connectionId]);
    expect(calls.filter(({ path }) => path === owners).map(({ args }) => args)).toEqual([
      { sessionToken: signedIn.sessionToken, repositories: [] },
    ]);
    expect(yield* client.readRegisteredRepositories(inventory)).toEqual({ _tag: "Inventory", owners: [], connections: [] });
  }));

test("an unclassified refusal invalidates the batch even after another account answered", () =>
  run(function* ({ client, calls, routes }) {
    routes.set(get, ({ args }) => success(args["connection"] === first.connectionId ? found : unclassified));
    yield* refused({ client, read: inventory });
    expect(calls.filter(({ path }) => path === get).map(({ args }) => args["connection"])).toEqual([first.connectionId, second.connectionId]);
    expect(calls.some(({ path }) => path === owners)).toBe(false);
  }));

test("a swapped connection, replacement deployment or new sign-in invalidates a selection before any tenant call", () =>
  run(function* ({ session, client, calls, routes }) {
    const result = yield* client.readRegisteredRepositories(inventory);
    if (result._tag !== "Inventory") return yield* e.Effect.die("Expected an inventory");
    const candidate = result.connections[0]!;
    const read = { _tag: "Recheck", candidate } as const;
    calls.length = 0;
    yield* refused({ client, read: { ...read, candidate: { ...candidate, connectionId: second.connectionId, label: second.connectionId } } });
    routes.set(list, () => success([{ ...studio, convexServer: managed(dance).convexServer }]));
    yield* refused({ client, read });
    routes.set(list, () => success([managed(studio)]));
    yield* session.forget();
    yield* session.adopt(signedIn);
    yield* refused({ client, read });
    yield* session.adopt({ ...signedIn, sessionToken: "different-person" });
    yield* refused({ client, read });
    expect(calls.map(({ path }) => path)).toEqual([list, list, list, list]);
  }));

test.each([
  { path: access, expected: [list, access, list] },
  { path: catalog, expected: [list, access, list, catalog, list] },
  { path: get, expected: [list, access, list, catalog, list, get, owners, list] },
  { path: owners, expected: [list, access, list, catalog, list, get, owners, list] },
])("inventory and recheck reject a deployment replaced during $path before returning or using the bearer again", ({ path, expected }) =>
  run(function* ({ client, calls, routes }) {
    routes.set(catalog, () => success(groups([first])));
    const result = yield* client.readRegisteredRepositories(inventory);
    if (result._tag !== "Inventory") return yield* e.Effect.die("Expected an inventory");
    const original = routes.get(path)!;
    routes.set(path, (call) => {
      routes.set(list, () => success([{ ...studio, convexServer: managed(dance).convexServer }]));
      return original(call);
    });
    for (const read of [inventory, { _tag: "Recheck", candidate: result.connections[0]! } as const]) {
      calls.length = 0;
      routes.set(list, () => success([managed(studio)]));
      yield* refused({ client, read });
      expect(calls.map(({ path }) => path)).toEqual([...expected]);
      expect(calls.filter(({ authorization }) => authorization !== null).map(({ path }) => path))
        .toEqual(expected.filter((path) => path === catalog || path === get));
    }
  }));

test.each([
  { name: "a lost membership", directory: [] },
  { name: "a missing deployment", directory: [studio] },
  { name: "self-hosting at the same URL", directory: [{ ...studio, convexServer: { ...managed(studio).convexServer, hosting: "selfHosted" } }] },
  { name: "an ambiguous destination", directory: [managed(studio), { ...studio, codeRepositories: [] }] },
  { name: "a removed registration", directory: [{ ...managed(studio), codeRepositories: [] }] },
  { name: "another requested repository becoming registered", directory: [managed(studio), managed(dance)] },
])("a directory change during issuance prevents any bearer use for $name", ({ directory }) =>
  run(function* ({ client, calls, routes }) {
    const issue = routes.get(access)!;
    routes.set(access, (call) => {
      routes.set(list, () => success(directory));
      return issue(call);
    });
    yield* refused({ client, read: { ...inventory, repositories: [repository, docs] } });
    expect(calls.map(({ path }) => path)).toEqual([list, access, list]);
    expect(calls.every(({ authorization }) => authorization === null)).toBe(true);
  }));

test("an empty discovery cannot hide a registration added during the ownership query", () =>
  run(function* ({ client, calls, routes }) {
    routes.set(list, () => success([]));
    routes.set(owners, () => {
      routes.set(list, () => success([managed(studio)]));
      return success([]);
    });
    yield* refused({ client, read: inventory });
    expect(calls.map(({ path }) => path)).toEqual([list, owners, list]);
  }));

test("seeded membership names survive recheck and unrelated registrations do not invalidate discovery", () =>
  run(function* ({ client, calls, routes }) {
    const seeded = { ...studio, name: "QA" };
    const deployment = { ...managed(studio), name: seeded.name };
    routes.set(list, () => success([{ name: "Legacy team", codeRepositories: [] }, deployment]));
    routes.set(catalog, () => {
      routes.set(list, () => success([{ ...deployment, codeRepositories: [docs, { owner: "TEAM", name: "site" }] }]));
      return success(groups([first]));
    });
    routes.set(owners, ({ args }) => success(e.Equal.equals(args["repositories"], [observation]) ? [seeded] : []));
    const result = yield* client.readRegisteredRepositories(inventory);
    if (result._tag !== "Inventory") return yield* e.Effect.die("Expected an inventory");
    expect(result.owners).toEqual([seeded]);
    const candidate = result.connections[0]!;
    expect(candidate.organization).toBe(seeded.name);
    expect(yield* client.readRegisteredRepositories({ _tag: "Recheck", candidate })).toEqual({
      _tag: "Recheck", observationId: candidate.observationId,
    });
    expect(calls.filter(({ path }) => path === access).map(({ args }) => args["organization"])).toEqual([seeded.name, seeded.name]);
  }));

test.each([
  { name: "disconnection", path: catalog, value: groups([second]) },
  { name: "membership removal", path: owners, value: [] },
  { name: "an unclassified refusal", path: get, value: unclassified },
  { name: "repository transfer", path: get, value: { ...found, resource: { ...found.resource, ownerImmutableId: "52" } } },
])("recheck never consults a different account after $name", ({ path, value }) =>
  run(function* ({ client, calls, routes }) {
    const result = yield* client.readRegisteredRepositories(inventory);
    if (result._tag !== "Inventory") return yield* e.Effect.die("Expected an inventory");
    calls.length = 0;
    routes.set(path, () => success(value));
    yield* refused({ client, read: { _tag: "Recheck", candidate: result.connections[0]! } });
    expect(calls.filter((call) => call.path === get).map(({ args }) => args["connection"])).toEqual(path === catalog ? [] : ["forge:a"]);
  }));

test.each([
  { path: access, after: list },
  { path: list, after: access },
  { path: catalog, after: access },
  { path: owners, after: get },
  { path: list, after: owners },
])("logout during $path after $after discards the in-flight result", ({ path, after }) =>
  run(function* ({ session, client, calls, routes }) {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const original = routes.get(path)!;
    routes.set(path, async (call) => {
      if (!calls.some((previous) => previous.path === after)) return original(call);
      started.resolve();
      await resume.promise;
      return original(call);
    });
    const pending = yield* e.Effect.forkChild(e.Effect.gen(() => refused({ client, read: inventory })));
    yield* e.Effect.promise(() => started.promise);
    const sent = calls.length;
    yield* session.forget();
    yield* session.adopt(signedIn);
    resume.resolve();
    yield* e.Fiber.join(pending);
    expect(calls).toHaveLength(sent);
  }));
