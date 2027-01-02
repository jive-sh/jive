import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers, type FakeRequest } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";
import type { CiJobSession } from "@/modules/session/ci-job";
import type { ConnectRequest } from "./organization-connectors";

const deployment = "https://acme-org.convex.cloud";

const JSON_NULL: unknown = JSON.parse("null");

/** What `connectors:discover` answers, as it is on the wire. */
const sampleCatalog = {
  status: "discovered",
  organization: "acme",
  canManage: true,
  connectors: [
    {
      connector: "maple",
      mount: "maple",
      name: "Maple",
      connect: { inputs: [], steps: [{ kind: "device-code" }] },
      schemaAvailable: true,
      providers: [
        {
          provider: "observability",
          resourceTypes: [
            {
              name: "monitor",
              module: "monitors",
              label: "Monitor",
              description: "Monitors",
              permissions: ["read", "write"],
              requires: {
                create: "write",
                get: "read",
                list: "read",
                update: "write",
                remove: "write",
              },
              spec: {
                type: "object",
                value: {
                  name: { fieldType: { type: "string" }, optional: false },
                },
              },
              resource: {
                type: "object",
                value: {
                  id: { fieldType: { type: "string" }, optional: false },
                },
              },
              changes: {
                type: "object",
                value: {
                  name: { fieldType: { type: "string" }, optional: true },
                },
              },
              parent: {
                type: "object",
                value: {
                  namespace: { fieldType: { type: "string" }, optional: false },
                },
              },
              operations: [],
            },
          ],
        },
      ],
      connections: [
        {
          ref: "maple.prod",
          connector: "maple",
          id: "prod",
          mount: "maple",
          connectionId: "maple:c1",
          account: { id: "acct-1", name: "Acme Maple" },
          expiresAt: JSON_NULL,
          enabled: [{ provider: "observability", resourceType: "monitor" }],
        },
      ],
    },
  ],
  defaults: {
    observability: {
      provider: "observability",
      ref: "maple.prod",
      connector: "maple",
      id: "prod",
      mount: "maple",
      connectionId: "maple:c1",
      source: "first-connected",
    },
  },
  bindings: [],
};

const answeringConnection = {
  ref: "maple.prod",
  connector: "maple",
  id: "prod",
  mount: "maple",
  connectionId: "maple:c1",
};

/** What the organization's Convex server answers to each of its functions. */
function answerOrganizationCall(request: FakeRequest): Response {
  const { path, args } = convexCall(request);
  const id = e.Option.getOrElse(e.Record.get(args, "id"), () => "default");
  switch (path) {
    case "connectors:discover":
      return convexSuccess(sampleCatalog);
    case "connectors:connect":
      if (args["connector"] === "sentry") {
        return convexSuccess({
          status: "installing",
          connector: "sentry",
          package: "jive-connector-sentry",
          version: "0.1.0",
          commit: "abc1234",
          repository: "acme/org",
          alreadyPending: false,
        });
      }
      return convexSuccess({
        status: "waiting",
        connector: "maple",
        mount: "maple",
        id,
        ref: `maple.${String(id)}`,
        requestId: "req-1",
        step: {
          kind: "device-code",
          verificationUrl: "https://maple.example/device",
          userCode: "ABCD-1234",
          expiresAt: Date.now() + 60_000,
          pollAfterMs: 1000,
        },
      });
    case "connectors:pollConnect":
      return convexSuccess({
        status: "connected",
        connector: "maple",
        mount: "maple",
        id,
        ref: `maple.${String(id)}`,
        connectionId: "maple:c2",
        account: { id: "acct-2", name: "Acme Prod" },
      });
    case "connectors:disconnect":
      return convexSuccess({
        status: "disconnected",
        connectionId: "maple:c1",
        ref: "maple.prod",
      });
    case "connectors:on":
      return convexSuccess({
        status: "answered",
        connection: { ...answeringConnection, source: "default" },
        result: { status: "listed", resources: [{ id: "mon-1" }] },
      });
    default:
      throw new Error(`Unexpected org Convex call: ${path}`);
  }
}

function makeServerHarness(answer = answerOrganizationCall) {
  const { requests, layer } = fakeServers((request) => {
    if (request.url.startsWith(deployment)) return answer(request);
    if (!request.url.startsWith(convexUrl)) throw new Error(`Unexpected URL: ${request.url}`);
    const { path } = convexCall(request);
    switch (path) {
      case "organizations:list":
        return convexSuccess([
          {
            name: "zeta",
            convexServer: {
              hosting: "managed",
              url: "https://zeta-org.convex.cloud",
            },
          },
          {
            name: "acme",
            convexServer: { hosting: "managed", url: deployment },
          },
        ]);
      default:
        throw new Error(`Unexpected core call: ${path}`);
    }
  });
  return {
    requests,
    layer: e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer)),
  };
}

const gitHostOrganization = {
  provider: "git-host",
  resourceType: "organization",
  connectorMount: "github",
  id: "Acme-Labs",
};

async function userCatalog(answer: unknown) {
  const { layer } = makeServerHarness(() => convexSuccess(answer));
  return e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).discoverOrganizationConnectors({
          session: { sessionToken: "user-session-secret", expiresAt: Date.now() + 3_600_000 },
          organization: "acme",
        });
      }),
      e.Effect.provide(layer),
    ),
  );
}

test("ordinary discovery preserves declarations when provided and accepts older catalogs without them", async () => {
  const declarations = [{ ...gitHostOrganization, name: "Acme", immutableId: "123" }];
  const discovered = await userCatalog({ ...sampleCatalog, declaredResources: declarations });
  expect(discovered).toMatchObject({
    status: "discovered",
    declaredResources: [{ ...gitHostOrganization, name: e.Option.some("Acme"), immutableId: e.Option.some("123") }],
  });
  expect(await userCatalog(sampleCatalog)).not.toHaveProperty("declaredResources");
  expect(await userCatalog({ ...sampleCatalog, declaredResources: [] })).toMatchObject({ declaredResources: [] });
});

test("neither discovery route returns a different organization's catalog", async () => {
  const wrong = { ...sampleCatalog, organization: "elsewhere", declaredResources: [gitHostOrganization] };
  const refusal = { status: "refused", reason: "The server returned a catalog for a different organization." } as const;
  expect(await userCatalog(wrong)).toEqual(refusal);
  const result = await discoverAsJob(() => convexSuccess(wrong));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "connectors:discover" })));
});

async function declaredOwners(answer: unknown) {
  const { requests, layer } = makeServerHarness(() => convexSuccess(answer));
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).declaredGitHostOrganizations({
          session: {
            sessionToken: "user-session-secret",
            expiresAt: Date.now() + 3_600_000,
          },
          organization: "acme",
        });
      }),
      e.Effect.result,
      e.Effect.provide(layer),
    ),
  );
  return { requests, result };
}

test("reads distinct GitHub owner logins only from the requested organization's declared Git host organizations", async () => {
  const { result, requests } = await declaredOwners({
    ...sampleCatalog,
    declaredResources: [
      { ...gitHostOrganization, immutableId: "123", name: "Friendly name" },
      { ...gitHostOrganization, id: "acme-labs" },
      {
        ...gitHostOrganization,
        resourceType: "repository",
        id: "other-owner/repo",
      },
      { ...gitHostOrganization, provider: "observability", id: "other" },
      { ...gitHostOrganization, id: "acme2" },
    ],
  });
  const expectedOrgToken = await deriveOrgSessionToken("user-session-secret", "acme");
  expect(result).toEqual(e.Result.succeed(["Acme-Labs", "acme2"]));
  expect(requests.map(convexCall)).toEqual([
    {
      path: "organizations:list",
      args: { sessionToken: "user-session-secret" },
    },
    { path: "connectors:discover", args: { sessionToken: expectedOrgToken } },
  ]);
  expect(requests.filter(({ url }) => url === `${deployment}/api/query`).map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([e.Option.none()]);
});

test("empty or unrelated declarations grant no GitHub owners and trigger no fallback", async () => {
  for (const declaredResources of [
    [],
    [
      {
        ...gitHostOrganization,
        resourceType: "repository",
        id: "other-owner/repo",
      },
    ],
  ]) {
    const { result, requests } = await declaredOwners({
      ...sampleCatalog,
      declaredResources,
    });
    expect(result).toEqual(e.Result.succeed([]));
    expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", "connectors:discover"]);
  }
});

test("rejects missing declarations, malformed resources and replies for a different organization", async () => {
  for (const answer of [
    sampleCatalog,
    { ...sampleCatalog, declaredResources: JSON_NULL },
    {
      ...sampleCatalog,
      declaredResources: [{ ...gitHostOrganization, connectorMount: JSON_NULL }],
    },
    {
      ...sampleCatalog,
      declaredResources: [{ ...gitHostOrganization, immutableId: 123 }],
    },
    {
      ...sampleCatalog,
      organization: "zeta",
      declaredResources: [gitHostOrganization],
    },
  ]) {
    const { result } = await declaredOwners(answer);
    expect(result).toEqual(
      e.Result.fail(
        expect.objectContaining({
          _tag: "JiveServerRefused",
          call: "connectors:discover",
        }),
      ),
    );
  }
});

test("one invalid GitHub owner login rejects the entire declaration list", async () => {
  for (const id of ["", "*", "acme/repo", " acme", "acme--labs", "-acme", "acme-", "x".repeat(40)]) {
    const { result } = await declaredOwners({
      ...sampleCatalog,
      declaredResources: [gitHostOrganization, { ...gitHostOrganization, id }],
    });
    expect(result).toEqual(
      e.Result.fail(
        expect.objectContaining({
          _tag: "JiveServerRefused",
          call: "connectors:discover",
        }),
      ),
    );
  }
});

test("propagates discovery refusals without exposing credentials echoed by the organization", async () => {
  const expectedOrgToken = await deriveOrgSessionToken("user-session-secret", "acme");
  const denied = await declaredOwners({
    status: "refused",
    reason: "Access denied",
  });
  expect(denied.result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        call: "connectors:discover",
        reason: "Access denied",
      }),
    ),
  );
  const reflected = await declaredOwners({
    status: "refused",
    reason: `bad token ${expectedOrgToken}`,
  });
  expect(reflected.result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        reason: "The server returned a credential in its reply.",
      }),
    ),
  );
});

const connecting = (connector: string): ConnectRequest => ({
  connector,
  maybeId: e.Option.none(),
  maybeMethod: e.Option.none(),
  inputs: {},
  requested: [],
  maybeBlob: e.Option.none(),
  reach: [],
});

test("user session calls org Convex connectors:discover, connect, pollConnect, disconnect, and on with a locally derived session token", async () => {
  const { requests, layer } = makeServerHarness();
  const session = {
    sessionToken: "user-session-secret",
    expiresAt: Date.now() + 3_600_000,
  };

  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const orgs = yield* server.listOrganizations(session);
        const discovered = yield* server.discoverOrganizationConnectors({
          session,
          organization: "acme",
        });
        const installing = yield* server.connectOrganizationConnector({
          session,
          organization: "acme",
          ...connecting("sentry"),
        });
        const waiting = yield* server.connectOrganizationConnector({
          session,
          organization: "acme",
          ...connecting("maple"),
          maybeId: e.Option.some("prod"),
          maybeMethod: e.Option.some("jive-app"),
          requested: [{ provider: "observability", resourceType: "monitor" }],
        });
        const polled = yield* server.pollOrganizationConnect({
          session,
          organization: "acme",
          connector: "maple",
          requestId: "req-1",
          id: "prod",
        });
        const answered = yield* server.invokeOrganizationConnector({
          session,
          organization: "acme",
          provider: "observability",
          resource: "monitor",
          action: "list",
          maybeConnector: e.Option.none(),
          maybeWorkflow: e.Option.none(),
          args: { parent: { namespace: "prod" } },
        });
        const disconnected = yield* server.disconnectOrganizationConnector({
          session,
          organization: "acme",
          connection: "maple.prod",
          forgetUnreadable: false,
        });
        return {
          orgs,
          discovered,
          installing,
          waiting,
          polled,
          answered,
          disconnected,
        };
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(outcome.orgs).toEqual(["acme", "zeta"]);
  expect(outcome.discovered.status).toBe("discovered");
  expect(outcome.installing).toMatchObject({
    status: "installing",
    package: "jive-connector-sentry",
    alreadyPending: false,
  });
  expect(outcome.waiting).toMatchObject({
    status: "waiting",
    ref: "maple.prod",
    requestId: "req-1",
  });
  expect(outcome.polled).toMatchObject({
    status: "connected",
    ref: "maple.prod",
  });
  expect(outcome.answered).toMatchObject({
    status: "answered",
    result: { status: "listed", resources: [{ id: "mon-1" }] },
  });
  expect(outcome.disconnected).toEqual({
    status: "disconnected",
    connectionId: "maple:c1",
    ref: e.Option.some("maple.prod"),
  });

  expect(requests.filter(({ url }) => url.startsWith(convexUrl)).map((request) => convexCall(request).path)).toEqual(["organizations:list"]);
  const expectedOrgToken = await deriveOrgSessionToken(session.sessionToken, "acme");
  const orgCalls = requests.filter((r) => r.url.startsWith(deployment));
  expect(orgCalls.map((request) => convexCall(request).args)).toEqual([
    { sessionToken: expectedOrgToken },
    { connector: "sentry", sessionToken: expectedOrgToken },
    {
      connector: "maple",
      id: "prod",
      method: "jive-app",
      requested: [{ provider: "observability", resourceType: "monitor" }],
      sessionToken: expectedOrgToken,
    },
    {
      connector: "maple",
      requestId: "req-1",
      id: "prod",
      sessionToken: expectedOrgToken,
    },
    {
      provider: "observability",
      resource: "monitor",
      action: "list",
      args: { parent: { namespace: "prod" } },
      sessionToken: expectedOrgToken,
    },
    { connection: "maple.prod", sessionToken: expectedOrgToken },
  ]);
  for (const call of orgCalls) {
    expect(call.maybeAuthorization).toEqual(e.Option.none());
    expect(call.redirect).toBe("error");
  }
});

const moved = "https://new-acme.convex.cloud";

function movingOrganization(call: string, reply: () => Response) {
  let currentUrl = deployment;
  return fakeServers((request) => {
    const { path } = convexCall(request);
    if (path === "organizations:list") return convexSuccess([{ name: "acme", convexServer: { hosting: "managed", url: currentUrl } }]);
    if (path === call && request.url.startsWith(`${deployment}/api/`)) {
      currentUrl = moved;
      return reply();
    }
    return answerOrganizationCall(request);
  });
}

test.each([
  { name: "malformed", reply: () => convexSuccess({ status: "answered" }) },
  { name: "unreadable", reply: () => new Response("{") },
])("a $name action reply leaves the new deployment for the next discovery", async ({ reply }) => {
  const { requests, layer } = movingOrganization("connectors:on", reply);
  const member = { session: { sessionToken: "user-session-secret", expiresAt: Date.now() + 3_600_000 }, organization: "acme" };
  const action = {
    ...member,
    provider: "observability",
    resource: "monitor",
    action: "create",
    maybeConnector: e.Option.none<string>(),
    maybeWorkflow: e.Option.none<string>(),
    args: { spec: { name: "latency" } },
  };
  await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        yield* server.discoverOrganizationConnectors(member);
        const result = yield* e.Effect.result(e.Effect.gen(() => server.invokeOrganizationConnector(action)));
        expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:on" })));
        expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", "connectors:discover", "connectors:on"]);
        const next = yield* server.discoverOrganizationConnectors(member);
        expect(next.status).toBe("discovered");
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(requests.map(({ url }) => url)).toEqual([
    `${convexUrl}/api/query`,
    `${deployment}/api/query`,
    `${deployment}/api/action`,
    `${convexUrl}/api/query`,
    `${moved}/api/query`,
  ]);
});

test("a failed discovery at a cached deployment can still recover after a move", async () => {
  const { requests, layer } = movingOrganization("connectors:discover", () => convexSuccess({}));
  const session = { sessionToken: "user-session-secret", expiresAt: Date.now() + 3_600_000 };
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        yield* server.listOrganizations(session);
        return yield* server.discoverOrganizationConnectors({ session, organization: "acme" });
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(result.status).toBe("discovered");
  expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/query`, `${convexUrl}/api/query`, `${moved}/api/query`]);
});

const job: CiJobSession = {
  organization: "acme",
  url: deployment,
  sessionToken: "issued-job-session-secret",
  expiresAt: Date.now() + 3_600_000,
};

const jobAction = {
  organization: "acme",
  provider: "observability",
  resource: "monitor",
  action: "list",
  maybeConnector: e.Option.some("maple.prod"),
  args: { parent: { namespace: "prod" } },
};

test("a CI job uses the same Convex functions as a person with the issued token and no workflow override", async () => {
  const { requests, layer } = makeServerHarness();
  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const discovered = yield* server.discoverOrganizationConnectorsAsCi({ organization: "acme", session: job });
        const request = { ...jobAction, session: job, maybeWorkflow: e.Option.some("another-workflow"), workflow: "another-workflow" };
        const invoked = yield* server.invokeOrganizationConnectorAsCi(request);
        return { discovered, invoked };
      }),
      e.Effect.provide(layer),
    ),
  );
  expect(outcome.discovered).toMatchObject({ status: "discovered", organization: "acme" });
  expect(outcome.invoked).toMatchObject({ status: "answered", result: { status: "listed", resources: [{ id: "mon-1" }] } });
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/query`, `${deployment}/api/action`]);
  expect(requests.map(convexCall)).toEqual([
    { path: "connectors:discover", args: { sessionToken: job.sessionToken } },
    {
      path: "connectors:on",
      args: {
        sessionToken: job.sessionToken,
        provider: jobAction.provider,
        resource: jobAction.resource,
        action: jobAction.action,
        connector: "maple.prod",
        args: jobAction.args,
      },
    },
  ]);
  for (const request of requests) {
    expect(request.method).toBe("POST");
    expect(request.body["format"]).toBe("convex_encoded_json");
    expect(request.maybeAuthorization).toEqual(e.Option.none());
    expect(request.redirect).toBe("error");
  }
});

test("an invalid job session never reaches a directory or an organization", async () => {
  for (const session of [
    { ...job, organization: "zeta" },
    { ...job, expiresAt: 0 },
    { ...job, sessionToken: "" },
    { ...job, url: "https://evil.example.com" },
    { ...job, url: "https://acme-org.convex.cloud.evil.example.com" },
    { ...job, url: `${deployment}/other` },
  ]) {
    const { requests, layer } = makeServerHarness();
    const results = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          const discovery = yield* e.Effect.result(e.Effect.gen(() => server.discoverOrganizationConnectorsAsCi({ organization: "acme", session })));
          const action = yield* e.Effect.result(e.Effect.gen(() => server.invokeOrganizationConnectorAsCi({ ...jobAction, session })));
          return { discovery, action };
        }),
        e.Effect.provide(layer),
      ),
    );
    expect(results.discovery).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "connectors:discover" })));
    expect(results.action).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "connectors:on" })));
    expect(requests).toEqual([]);
  }
});

async function discoverAsJob(answer: () => Response) {
  const { requests, layer } = makeServerHarness(answer);
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).discoverOrganizationConnectorsAsCi({ organization: "acme", session: job });
      }),
      e.Effect.result,
      e.Effect.provide(layer),
    ),
  );
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/query`]);
  return result;
}

test("CI discovery preserves refusals and never retries a failed or mismatched reply through the directory", async () => {
  const refused = { status: "refused", reason: "Not this repository" } as const;
  expect(await discoverAsJob(() => convexSuccess(refused))).toEqual(e.Result.succeed(refused));
  for (const answer of [
    () => convexSuccess({ ...sampleCatalog, organization: "zeta" }),
    () => convexSuccess({ note: "neither" }),
    () => Response.json({ status: "success", value: sampleCatalog }, { status: 500 }),
    () => Response.json({ status: "error", errorMessage: "Session revoked" }),
  ]) {
    expect(e.Result.isFailure(await discoverAsJob(answer))).toBe(true);
  }
});

test("CI replies cannot echo the job session in a failure, a refusal or a successful result", async () => {
  for (const answer of [
    () => Response.json({ status: "error", errorMessage: `rejected ${job.sessionToken}` }),
    () => convexSuccess({ status: "refused", reason: `bad token ${job.sessionToken}` }),
    () => convexSuccess({ ...sampleCatalog, defaults: { [job.sessionToken]: sampleCatalog.defaults.observability } }),
  ]) {
    const result = await discoverAsJob(answer);
    expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: "The server returned a credential in its reply." })));
    expect(JSON.stringify(result)).not.toContain(job.sessionToken);
  }
});

test("an echoed session in a CI action result is refused without retrying the action", async () => {
  const { requests, layer } = makeServerHarness(() =>
    convexSuccess({
      status: "answered",
      connection: { ...answeringConnection, source: "binding" },
      result: { records: [{ value: job.sessionToken }] },
    }),
  );
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).invokeOrganizationConnectorAsCi({ ...jobAction, session: job });
      }),
      e.Effect.result,
      e.Effect.provide(layer),
    ),
  );
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: "The server returned a credential in its reply." })));
  expect(JSON.stringify(result)).not.toContain(job.sessionToken);
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/action`]);
});

test("user connect rejects an echoed direct credential blob", async () => {
  const { layer } = makeServerHarness(() =>
    Response.json({
      status: "error",
      errorMessage: "rejected blob super-secret-blob-value",
    }),
  );
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).connectOrganizationConnector({
          session: {
            sessionToken: "session-1",
            expiresAt: Date.now() + 3_600_000,
          },
          organization: "acme",
          ...connecting("maple"),
          maybeBlob: e.Option.some("super-secret-blob-value"),
        });
      }),
      e.Effect.result,
      e.Effect.provide(layer),
    ),
  );
  expect(result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        _tag: "JiveServerRefused",
        reason: "The server returned a credential in its reply.",
      }),
    ),
  );
  expect(JSON.stringify(result)).not.toContain("super-secret-blob-value");
});
