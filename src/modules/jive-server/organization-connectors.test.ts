import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { modules } from "@/modules";
import { JiveServerImpl } from "./impl";
import { CI_CONNECTORS_DISCOVER_PATH, CI_CONNECTORS_ON_PATH, type DiscoverResult } from "./organization-connectors";

const deployment = "https://acme-org.convex.cloud";
const actionsOrigin = "https://acme-org.convex.site";

const sampleCatalog: DiscoverResult = {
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
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: { type: "object", value: { name: { fieldType: { type: "string" }, optional: false } } },
              resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
              changes: { type: "object", value: { name: { fieldType: { type: "string" }, optional: true } } },
              parent: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
              operations: [],
            },
          ],
        },
      ],
      offers: [
        { provider: "observability", resourceType: "monitor", label: "Monitor", description: "Monitors", permissions: ["read", "write"] },
      ],
      connections: [
        {
          ref: "maple.prod",
          connector: "maple",
          id: "prod",
          mount: "maple",
          connectionId: "maple:c1",
          account: { id: "acct-1", name: "Acme Maple" },
          expiresAt: null,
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

interface RecordedRequest {
  readonly url: string;
  readonly authorization: string | null;
  readonly redirect: string;
  readonly body: unknown;
}

function makeServerHarness(options: {
  readonly onOrgConvex?: (path: string, args: Record<string, unknown>, auth: string | null) => Response | undefined;
  readonly onCiHttp?: (url: string, body: Record<string, unknown>, auth: string | null) => Response | undefined;
  readonly authenticatedUrlValue?: string | null;
} = {}) {
  const requests: Array<RecordedRequest> = [];
  let accessCount = 0;

  const fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const body = await request.json() as Record<string, unknown>;
    const auth = request.headers.get("Authorization");
    requests.push({ url: request.url, authorization: auth, redirect: request.redirect, body });

    if (request.url.startsWith(convexUrl)) {
      const fnPath = String(body["path"]);
      if (fnPath === "organizations:list") {
        const list = [
          { name: "zeta", convexServer: { hosting: "managed", url: "https://zeta-org.convex.cloud" } },
          { name: "acme", convexServer: { hosting: "managed", url: deployment } },
        ];
        return Response.json({ status: "success", value: convexToJson(list as unknown as Value) });
      }
      if (fnPath === "organizations:accessToken") {
        accessCount += 1;
        return Response.json({
          status: "success",
          value: convexToJson({ token: `org-access-token-${accessCount}`, expiresAt: Date.now() + 600_000 } as unknown as Value),
        });
      }
      if (fnPath === "organizationBuildPlan:authenticatedUrl") {
        const urlValue = options.authenticatedUrlValue === undefined ? deployment : options.authenticatedUrlValue;
        return Response.json({ status: "success", value: convexToJson(urlValue as unknown as Value) });
      }
      throw new Error(`Unexpected core call: ${fnPath}`);
    }

    if (request.url.startsWith(deployment)) {
      const fnPath = String(body["path"]);
      const decodedArgs = jsonToConvex(body["args"] as Parameters<typeof jsonToConvex>[0]) as Record<string, unknown>;
      const custom = options.onOrgConvex?.(fnPath, decodedArgs, auth);
      if (custom !== undefined) return custom;
      switch (fnPath) {
        case "connectors:discover":
          return Response.json({ status: "success", value: convexToJson(sampleCatalog as unknown as Value) });
        case "connectors:connect":
          if (decodedArgs["connector"] === "sentry") {
            return Response.json({
              status: "success",
              value: convexToJson({
                status: "installing",
                connector: "sentry",
                package: "jive-connector-sentry",
                version: "0.1.0",
                commit: "abc1234",
                repository: "acme/org",
                alreadyPending: false,
              } as unknown as Value),
            });
          }
          return Response.json({
            status: "success",
            value: convexToJson({
              status: "waiting",
              connector: "maple",
              mount: "maple",
              id: String(decodedArgs["id"] ?? "default"),
              ref: `maple.${String(decodedArgs["id"] ?? "default")}`,
              requestId: "req-1",
              step: {
                kind: "device-code",
                verificationUrl: "https://maple.example/device",
                userCode: "ABCD-1234",
                expiresAt: Date.now() + 60_000,
                pollAfterMs: 1000,
              },
            } as unknown as Value),
          });
        case "connectors:pollConnect":
          return Response.json({
            status: "success",
            value: convexToJson({
              status: "connected",
              connector: "maple",
              mount: "maple",
              id: String(decodedArgs["id"] ?? "default"),
              ref: `maple.${String(decodedArgs["id"] ?? "default")}`,
              connectionId: "maple:c2",
              account: { id: "acct-2", name: "Acme Prod" },
            } as unknown as Value),
          });
        case "connectors:disconnect":
          return Response.json({
            status: "success",
            value: convexToJson({ status: "disconnected", connectionId: "maple:c1", ref: "maple.prod" } as unknown as Value),
          });
        case "connectors:on":
          return Response.json({
            status: "success",
            value: convexToJson({
              status: "answered",
              connection: {
                ref: "maple.prod",
                connector: "maple",
                id: "prod",
                mount: "maple",
                connectionId: "maple:c1",
                source: "default",
              },
              result: { status: "listed", resources: [{ id: "mon-1" }] },
            } as unknown as Value),
          });
        default:
          throw new Error(`Unexpected org Convex call: ${fnPath}`);
      }
    }

    const customCi = options.onCiHttp?.(request.url, body, auth);
    if (customCi !== undefined) return customCi;
    if (request.url === `${actionsOrigin}${CI_CONNECTORS_DISCOVER_PATH}`) {
      return Response.json(sampleCatalog);
    }
    if (request.url === `${actionsOrigin}${CI_CONNECTORS_ON_PATH}`) {
      return Response.json({
        status: "answered",
        connection: {
          ref: "maple.prod",
          connector: "maple",
          id: "prod",
          mount: "maple",
          connectionId: "maple:c1",
          source: "binding",
        },
        result: { status: "ingested", accepted: 3 },
      });
    }
    throw new Error(`Unexpected URL: ${request.url}`);
  }, { preconnect: globalThis.fetch.preconnect });

  const layer = e.pipe(
    JiveServerImpl.Layer,
    e.Layer.provide(FetchHttpClient.layer),
    e.Layer.provide(e.Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );
  return { requests, layer };
}

test("user session calls org Convex connectors:discover, connect, pollConnect, disconnect, and on with cached org bearer", async () => {
  const { requests, layer } = makeServerHarness();
  const session = { sessionToken: "user-session-secret", expiresAt: Date.now() + 3_600_000 };

  const outcome = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const server = yield* modules.jiveServer;
      const orgs = yield* server.listOrganizations!(session);
      const discovered = yield* server.discoverOrganizationConnectors!({ session, organization: "acme" });
      const installing = yield* server.connectOrganizationConnector!({ session, organization: "acme", connector: "sentry" });
      const waiting = yield* server.connectOrganizationConnector!({
        session,
        organization: "acme",
        connector: "maple",
        id: "prod",
        requested: [{ provider: "observability", resourceType: "monitor" }],
      });
      const polled = yield* server.pollOrganizationConnect!({
        session,
        organization: "acme",
        connector: "maple",
        requestId: "req-1",
        id: "prod",
      });
      const answered = yield* server.invokeOrganizationConnector!({
        session,
        organization: "acme",
        provider: "observability",
        resource: "monitor",
        action: "list",
        args: { parent: { namespace: "prod" } },
      });
      const disconnected = yield* server.disconnectOrganizationConnector!({
        session,
        organization: "acme",
        connection: "maple.prod",
      });
      return { orgs, discovered, installing, waiting, polled, answered, disconnected };
    }),
    e.Effect.provide(layer),
  ));

  expect(outcome.orgs).toEqual(["acme", "zeta"]);
  expect(outcome.discovered.status).toBe("discovered");
  expect(outcome.installing).toMatchObject({ status: "installing", package: "jive-connector-sentry", alreadyPending: false });
  expect(outcome.waiting).toMatchObject({ status: "waiting", ref: "maple.prod", requestId: "req-1" });
  expect(outcome.polled).toMatchObject({ status: "connected", ref: "maple.prod" });
  expect(outcome.answered).toMatchObject({ status: "answered", result: { status: "listed", resources: [{ id: "mon-1" }] } });
  expect(outcome.disconnected).toEqual({ status: "disconnected", connectionId: "maple:c1", ref: "maple.prod" });

  // Only one organizations:accessToken exchange for all 6 org calls.
  const accessTokenCalls = requests.filter((r) => (r.body as { path?: string }).path === "organizations:accessToken");
  expect(accessTokenCalls).toHaveLength(1);
  const orgCalls = requests.filter((r) => r.url.startsWith(deployment));
  expect(orgCalls).toHaveLength(6);
  for (const call of orgCalls) {
    expect(call.authorization).toBe("Bearer org-access-token-1");
    expect(call.redirect).toBe("error");
  }
});

test("CI OIDC path resolves org URL with api.jive.sh token and calls /ci/connectors/discover and /ci/connectors/on with org OIDC token", async () => {
  const { requests, layer } = makeServerHarness();
  const audiences: Array<string> = [];

  const outcome = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const server = yield* modules.jiveServer;
      const idToken = function* (audience: string) {
        audiences.push(audience);
        return `oidc-jwt-for-${audience}`;
      };
      const discovered = yield* server.discoverOrganizationConnectorsAsCi!({ organization: "acme", idToken });
      const invoked = yield* server.invokeOrganizationConnectorAsCi!({
        organization: "acme",
        idToken,
        provider: "observability",
        resource: "metric",
        action: "ingestBatch",
        connector: "maple.prod",
        args: { id: "prod", samples: [{ name: "cpu", value: 0.5 }] },
      });
      return { discovered, invoked };
    }),
    e.Effect.provide(layer),
  ));

  expect(outcome.discovered.status).toBe("discovered");
  expect(outcome.invoked).toMatchObject({ status: "answered", result: { status: "ingested", accepted: 3 } });
  expect(audiences).toEqual([
    "https://api.jive.sh",
    "jive-organization:acme",
    "https://api.jive.sh",
    "jive-organization:acme",
  ]);
  expect(requests.map((r) => ({ url: r.url, authorization: r.authorization, redirect: r.redirect }))).toEqual([
    { url: `${convexUrl}/api/query`, authorization: "Bearer oidc-jwt-for-https://api.jive.sh", redirect: "error" },
    { url: `${actionsOrigin}${CI_CONNECTORS_DISCOVER_PATH}`, authorization: "Bearer oidc-jwt-for-jive-organization:acme", redirect: "error" },
    { url: `${convexUrl}/api/query`, authorization: "Bearer oidc-jwt-for-https://api.jive.sh", redirect: "error" },
    { url: `${actionsOrigin}${CI_CONNECTORS_ON_PATH}`, authorization: "Bearer oidc-jwt-for-jive-organization:acme", redirect: "error" },
  ]);
  expect(requests[1]!.body).toEqual({});
  expect(requests[3]!.body).toEqual({
    provider: "observability",
    resource: "metric",
    action: "ingestBatch",
    connector: "maple.prod",
    args: { id: "prod", samples: [{ name: "cpu", value: 0.5 }] },
  });
});

test("CI OIDC path rejects echoed OIDC tokens and refuses invalid org origins before minting an org token", async () => {
  const { layer: echoingLayer } = makeServerHarness({
    onCiHttp: (_url, _body, auth) => Response.json({ status: "refused", reason: `bad token ${auth}` }, { status: 403 }),
  });

  const echoed = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.jiveServer).discoverOrganizationConnectorsAsCi!({
        organization: "acme",
        *idToken(audience) { return `secret-jwt-${audience}`; },
      });
    }),
    e.Effect.result,
    e.Effect.provide(echoingLayer),
  ));
  expect(echoed).toEqual(e.Result.fail(expect.objectContaining({
    _tag: "JiveServerRefused",
    reason: "The server returned a credential in its reply.",
  })));
  expect(JSON.stringify(echoed)).not.toContain("secret-jwt");

  const { layer: unsafeOriginLayer } = makeServerHarness({
    authenticatedUrlValue: "https://evil.example.com/",
  });
  const audiences: Array<string> = [];
  const unsafe = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.jiveServer).discoverOrganizationConnectorsAsCi!({
        organization: "acme",
        *idToken(audience) {
          audiences.push(audience);
          return `secret-jwt-${audience}`;
        },
      });
    }),
    e.Effect.result,
    e.Effect.provide(unsafeOriginLayer),
  ));
  expect(e.Result.isFailure(unsafe)).toBe(true);
  expect(audiences).toEqual(["https://api.jive.sh"]);
});

test("user connect rejects an echoed direct credential blob", async () => {
  const { layer } = makeServerHarness({
    onOrgConvex: () => Response.json({ status: "error", errorMessage: "rejected blob super-secret-blob-value" }),
  });
  const result = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.jiveServer).connectOrganizationConnector!({
        session: { sessionToken: "session-1", expiresAt: Date.now() + 3_600_000 },
        organization: "acme",
        connector: "maple",
        blob: "super-secret-blob-value",
      });
    }),
    e.Effect.result,
    e.Effect.provide(layer),
  ));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({
    _tag: "JiveServerRefused",
    reason: "The server returned a credential in its reply.",
  })));
  expect(JSON.stringify(result)).not.toContain("super-secret-blob-value");
});
