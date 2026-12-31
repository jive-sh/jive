import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers, type FakeRequest } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";
import { CI_CONNECTORS_DISCOVER_PATH, CI_CONNECTORS_ON_PATH, type ConnectRequest } from "./organization-connectors";

const deployment = "https://acme-org.convex.cloud";
const actionsOrigin = "https://acme-org.convex.site";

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

/** What the organization's server answers a CI/CD job. */
function answerJob({ url }: FakeRequest): Response {
  if (url === `${actionsOrigin}${CI_CONNECTORS_DISCOVER_PATH}`) return Response.json(sampleCatalog);
  if (url === `${actionsOrigin}${CI_CONNECTORS_ON_PATH}`) {
    return Response.json({
      status: "answered",
      connection: { ...answeringConnection, source: "binding" },
      result: { status: "ingested", accepted: 3 },
    });
  }
  throw new Error(`Unexpected URL: ${url}`);
}

const ANSWERS = {
  answerOrganizationCall,
  answerJob,
  authenticatedUrl: deployment,
};

function makeServerHarness({ answerOrganizationCall, answerJob, authenticatedUrl }: typeof ANSWERS = ANSWERS) {
  const { requests, layer } = fakeServers((request) => {
    if (request.url.startsWith(deployment)) return answerOrganizationCall(request);
    if (!request.url.startsWith(convexUrl)) return answerJob(request);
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
      case "organizationBuildPlan:authenticatedUrl":
        return convexSuccess(authenticatedUrl);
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
  const { layer } = makeServerHarness({ ...ANSWERS, answerOrganizationCall: () => convexSuccess(answer) });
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
  const job = await discoverAsJob({ ...ANSWERS, answerJob: () => Response.json(wrong) });
  expect(job.result).toEqual(e.Result.succeed(refusal));
});

async function declaredOwners(answer: unknown) {
  const { requests, layer } = makeServerHarness({
    ...ANSWERS,
    answerOrganizationCall: () => convexSuccess(answer),
  });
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

test("CI OIDC path resolves org URL with api.jive.sh token and calls /ci/connectors/discover and /ci/connectors/on with org OIDC token", async () => {
  const { requests, layer } = makeServerHarness();
  const audiences: Array<string> = [];

  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const idToken = function* (audience: string) {
          audiences.push(audience);
          return `oidc-jwt-for-${audience}`;
        };
        const discovered = yield* server.discoverOrganizationConnectorsAsCi({
          organization: "acme",
          idToken,
        });
        const invoked = yield* server.invokeOrganizationConnectorAsCi({
          organization: "acme",
          idToken,
          provider: "observability",
          resource: "metric",
          action: "ingestBatch",
          maybeConnector: e.Option.some("maple.prod"),
          args: { id: "prod", samples: [{ name: "cpu", value: 0.5 }] },
        });
        return { discovered, invoked };
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(outcome.discovered.status).toBe("discovered");
  expect(outcome.invoked).toMatchObject({
    status: "answered",
    result: { status: "ingested", accepted: 3 },
  });
  expect(audiences).toEqual(["https://api.jive.sh", "jive-organization:acme", "https://api.jive.sh", "jive-organization:acme"]);
  const maybeAsJive = e.Option.some("Bearer oidc-jwt-for-https://api.jive.sh");
  const maybeAsOrganization = e.Option.some("Bearer oidc-jwt-for-jive-organization:acme");
  expect(
    requests.map(({ url, maybeAuthorization, redirect }) => ({
      url,
      maybeAuthorization,
      redirect,
    })),
  ).toEqual([
    {
      url: `${convexUrl}/api/query`,
      maybeAuthorization: maybeAsJive,
      redirect: "error",
    },
    {
      url: `${actionsOrigin}${CI_CONNECTORS_DISCOVER_PATH}`,
      maybeAuthorization: maybeAsOrganization,
      redirect: "error",
    },
    {
      url: `${convexUrl}/api/query`,
      maybeAuthorization: maybeAsJive,
      redirect: "error",
    },
    {
      url: `${actionsOrigin}${CI_CONNECTORS_ON_PATH}`,
      maybeAuthorization: maybeAsOrganization,
      redirect: "error",
    },
  ]);
  expect(requests.filter(({ url }) => url.startsWith(actionsOrigin)).map(({ body }) => body)).toEqual([
    {},
    {
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      connector: "maple.prod",
      args: { id: "prod", samples: [{ name: "cpu", value: 0.5 }] },
    },
  ]);
});

/** `discoverOrganizationConnectorsAsCi` on servers answering as `answers` says, and each audience a token was asked for. */
async function discoverAsJob(answers: typeof ANSWERS) {
  const audiences: Array<string> = [];
  const { layer } = makeServerHarness(answers);
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).discoverOrganizationConnectorsAsCi({
          organization: "acme",
          *idToken(audience) {
            audiences.push(audience);
            return `secret-jwt-${audience}`;
          },
        });
      }),
      e.Effect.result,
      e.Effect.provide(layer),
    ),
  );
  return { result, audiences };
}

test("CI OIDC path rejects echoed OIDC tokens and refuses invalid org origins before minting an org token", async () => {
  const echoed = await discoverAsJob({
    ...ANSWERS,
    answerJob: ({ maybeAuthorization }) =>
      Response.json(
        {
          status: "refused",
          reason: `bad token ${e.Option.getOrElse(maybeAuthorization, () => "")}`,
        },
        { status: 403 },
      ),
  });
  expect(echoed.result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        _tag: "JiveServerRefused",
        reason: "The server returned a credential in its reply.",
      }),
    ),
  );
  expect(JSON.stringify(echoed.result)).not.toContain("secret-jwt");

  const unsafe = await discoverAsJob({
    ...ANSWERS,
    authenticatedUrl: "https://evil.example.com/",
  });
  expect(e.Result.isFailure(unsafe.result)).toBe(true);
  expect(unsafe.audiences).toEqual(["https://api.jive.sh"]);
});

test("a job's answer counts with HTTP 200, a refusal with any status, and nothing else", async () => {
  const answering = (body: object, status: number) =>
    discoverAsJob({
      ...ANSWERS,
      answerJob: () => Response.json(body, { status }),
    });
  expect((await answering({ status: "refused", reason: "Not this repository" }, 403)).result).toEqual(
    e.Result.succeed({ status: "refused", reason: "Not this repository" }),
  );
  expect(e.Result.isFailure((await answering(sampleCatalog, 500)).result)).toBe(true);
  expect(e.Result.isFailure((await answering({ note: "neither" }, 200)).result)).toBe(true);
});

test("user connect rejects an echoed direct credential blob", async () => {
  const { layer } = makeServerHarness({
    ...ANSWERS,
    answerOrganizationCall: () =>
      Response.json({
        status: "error",
        errorMessage: "rejected blob super-secret-blob-value",
      }),
  });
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
