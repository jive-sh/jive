import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { TestClock } from "effect/testing";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers, type FakeRequest } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";

const session = { sessionToken: "personal-session-secret", expiresAt: Date.now() + 3_600_000 };
const directoryUrl = `${convexUrl}/api/query`;
const managed = (name: string, url = `https://${name}.convex.cloud`) => ({ name, convexServer: { hosting: "managed", url } });

async function memberships(answer: (request: FakeRequest) => Response) {
  const { requests, layer } = fakeServers(answer);
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).listMemberships(session);
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  return { result, requests };
}

test("whoami reads the directory once and asks each organization only for the caller's teams with its own session", async () => {
  const acme = managed("acme");
  const studio = { name: "studio", convexServer: { hosting: "selfHosted", url: "https://studio.example" } };
  const { result, requests } = await memberships(({ url }) => {
    if (url === directoryUrl) return convexSuccess([studio, acme]);
    if (url === `${studio.convexServer.url}/api/query`) return convexSuccess({ teams: [] });
    return convexSuccess({
      account: "private-account-id",
      teams: ["operators", "engineering", "operators"],
      capabilities: ["teams:manage"],
      passkeys: [{ kind: "passkey", rpId: "private.example", action: "read" }],
      resourceGrants: [],
    });
  });
  expect(result).toEqual(
    e.Result.succeed({
      organizations: ["acme", "studio"],
      organizationTeams: [
        { organization: "acme", teams: ["engineering", "operators"] },
        { organization: "studio", teams: [] },
      ],
    }),
  );
  expect(requests).toHaveLength(3);
  expect(requests.filter(({ url }) => url === directoryUrl).map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
  ]);
  for (const { name, convexServer } of [acme, studio]) {
    const scopedToken = await deriveOrgSessionToken(session.sessionToken, name);
    const sent = requests.filter(({ url }) => url === `${convexServer.url}/api/query`);
    expect(sent.map(({ method, maybeAuthorization, redirect, body }) => ({ method, maybeAuthorization, redirect, body }))).toEqual([
      {
        method: "POST",
        maybeAuthorization: e.Option.none(),
        redirect: "error",
        body: { path: "teams:myTeams", args: { sessionToken: scopedToken }, format: "convex_encoded_json" },
      },
    ]);
  }
});

test("a missing, invalid or ambiguous deployment never receives a session, but its organization remains visible", async () => {
  const { requests, result } = await memberships(() =>
    convexSuccess([
      managed("duplicate", "https://first.convex.cloud"),
      { name: "missing" },
      managed("invalid", "https://untrusted.example"),
      managed("duplicate", "https://second.convex.cloud"),
    ]),
  );
  expect(requests.map(({ url }) => url)).toEqual([directoryUrl]);
  expect(result).toEqual(e.Result.succeed({ organizations: ["duplicate", "invalid", "missing"], organizationTeams: [] }));
});

test("unreachable, refused or malformed team replies leave the other organizations' teams intact", async () => {
  const { result } = await memberships(({ url }) => {
    if (url === directoryUrl) return convexSuccess(["offline", "refused", "malformed", "safe"].map((name) => managed(name)));
    if (url === "https://offline.convex.cloud/api/query") throw new TypeError("Connection refused");
    if (url === "https://refused.convex.cloud/api/query") return Response.json({ status: "error", errorMessage: "TeamAccessRefused" });
    if (url === "https://malformed.convex.cloud/api/query") return convexSuccess({ teams: ["valid", "admin\nspoofed"] });
    return convexSuccess({ teams: ["engineering"] });
  });
  expect(result).toEqual(
    e.Result.succeed({
      organizations: ["malformed", "offline", "refused", "safe"],
      organizationTeams: [{ organization: "safe", teams: ["engineering"] }],
    }),
  );
});

test("a directory failure is distinct from belonging to no organizations", async () => {
  const empty = await memberships(() => convexSuccess([]));
  expect(empty.result).toEqual(e.Result.succeed({ organizations: [], organizationTeams: [] }));
  expect(empty.requests).toHaveLength(1);
  const refused = await memberships(() => Response.json({ status: "error", errorMessage: "Signed out" }));
  expect(e.Result.isFailure(refused.result)).toBe(true);
  expect(refused.requests).toHaveLength(1);
});

test("a late directory and a stalled team server still return the organizations before the daemon timeout", async () => {
  const listing = Promise.withResolvers<void>();
  const directory = Promise.withResolvers<Response>();
  const asking = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();
  const { layer } = fakeServers(({ url }) => {
    if (url === directoryUrl) {
      listing.resolve();
      return directory.promise;
    }
    asking.resolve();
    return stalled.promise;
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const pending = yield* e.Effect.forkChild(e.Effect.gen(() => server.listMemberships(session)));
        yield* e.Effect.promise(() => listing.promise);
        yield* TestClock.adjust(e.Duration.seconds(6));
        directory.resolve(convexSuccess([managed("studio")]));
        yield* e.Effect.promise(() => asking.promise);
        yield* TestClock.adjust(e.Duration.millis(1_500));
        return yield* e.Fiber.join(pending);
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
      e.Effect.provide(TestClock.layer()),
    ),
  );
  expect(result).toEqual({ organizations: ["studio"], organizationTeams: [] });
});

test("whoami decodes optional org uuid and domain while ignoring invalid or .convex.site values", async () => {
  const acmeUuid = "11111111-2222-4333-8444-555555555555";
  const studioUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const { result } = await memberships(({ url }) => {
    if (url === directoryUrl) {
      return convexSuccess([
        { ...managed("acme"), uuid: acmeUuid, domain: `${acmeUuid}.org.jive.sh` },
        { ...managed("studio"), uuid: studioUuid.toUpperCase() },
        { ...managed("unsafe"), domain: "unsafe.convex.site" },
        { ...managed("legacy") },
      ]);
    }
    return convexSuccess({ teams: ["engineering"] });
  });
  expect(result).toEqual(
    e.Result.succeed({
      organizations: ["acme", "legacy", "studio", "unsafe"],
      organizationTeams: [
        { organization: "acme", teams: ["engineering"] },
        { organization: "legacy", teams: ["engineering"] },
        { organization: "studio", teams: ["engineering"] },
        { organization: "unsafe", teams: ["engineering"] },
      ],
      organizationDomains: [
        { organization: "acme", uuid: acmeUuid, domain: `${acmeUuid}.org.jive.sh` },
        { organization: "studio", uuid: studioUuid, domain: `${studioUuid}.org.jive.sh` },
      ],
    }),
  );
});

test("organizationIdentity decodes uuid/domain from organizations:list, reuses the directory cache, and refuses .convex.site", async () => {
  const acmeUuid = "22222222-3333-4444-8555-666666666666";
  const studioUuid = "99999999-8888-4777-8666-555555555555";
  const { requests, layer } = fakeServers(({ url }) => {
    if (url === directoryUrl) {
      return convexSuccess([
        { ...managed("acme"), uuid: acmeUuid, domain: `${acmeUuid}.org.jive.sh` },
        { ...managed("studio"), uuid: studioUuid },
        { ...managed("convex-only"), domain: "convex-only.convex.site" },
        managed("legacy"),
      ]);
    }
    return convexSuccess({
      status: "discovered",
      organization: "acme",
      canManage: true,
      connectors: [],
      defaults: {},
      bindings: [],
    });
  });

  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        yield* server.discoverOrganizationConnectors({ session, organization: "acme" });
        const maybeAcme = yield* server.organizationIdentity({ session, organization: "acme" });
        const maybeStudio = yield* server.organizationIdentity({ session, organization: "studio" });
        const maybeConvexOnly = yield* server.organizationIdentity({ session, organization: "convex-only" });
        const maybeLegacy = yield* server.organizationIdentity({ session, organization: "legacy" });
        return { maybeAcme, maybeStudio, maybeConvexOnly, maybeLegacy };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );

  expect(outcome).toEqual({
    maybeAcme: e.Option.some({ uuid: acmeUuid, domain: `${acmeUuid}.org.jive.sh` }),
    maybeStudio: e.Option.some({ uuid: studioUuid, domain: `${studioUuid}.org.jive.sh` }),
    maybeConvexOnly: e.Option.none(),
    maybeLegacy: e.Option.none(),
  });
  // `acme` hit the cache populated by `discoverOrganizationConnectors` (no extra organizations:list call for acme).
  const directoryCalls = requests.filter(({ url }) => url === directoryUrl);
  expect(directoryCalls).toHaveLength(4);
});

test.each([
  { change: "session", sessionToken: "next-personal-session", url: "https://moved.convex.cloud" },
  { change: "deployment", sessionToken: session.sessionToken, url: "https://newest.convex.cloud" },
])("a late passkey refusal preserves the cached URL and identity when the $change changes", async ({ sessionToken, url }) => {
  const next = { ...session, sessionToken };
  const organization = "acme";
  const original = managed(organization);
  const moved = managed(organization, "https://moved.convex.cloud");
  const current = managed(organization, url);
  const uuid = "22222222-3333-4444-8555-666666666666";
  const oldToken = await deriveOrgSessionToken(session.sessionToken, organization);
  const nextToken = await deriveOrgSessionToken(next.sessionToken, organization);
  const retryStarted = Promise.withResolvers<void>();
  const retryReply = Promise.withResolvers<Response>();
  let directoryReads = 0;
  const { requests, layer } = fakeServers((request) => {
    const { path, args } = convexCall(request);
    const token = args["sessionToken"];
    if (request.url === directoryUrl && path === "organizations:list") {
      directoryReads += 1;
      if (directoryReads === 1 && token === session.sessionToken) return convexSuccess([original]);
      if (directoryReads === 2 && token === session.sessionToken) return convexSuccess([moved]);
      // Each case changes exactly one of the two values used to guard cache eviction.
      if (token === next.sessionToken) return convexSuccess([{ ...current, uuid }]);
    }
    if (path === "keys:listPasskeys") {
      if (request.url === `${original.convexServer.url}/api/query` && token === oldToken) {
        return Response.json({ status: "error", errorMessage: "Deployment moved" });
      }
      if (request.url === `${moved.convexServer.url}/api/query` && token === oldToken) {
        retryStarted.resolve();
        return retryReply.promise;
      }
      if (request.url === `${current.convexServer.url}/api/query` && token === nextToken) return convexSuccess([]);
    }
    throw new Error("Unexpected directory or passkey request");
  });

  const { failed, keys, maybeIdentity } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        yield* server.listOrganizations(session);
        const pending = yield* e.Effect.forkChild(
          e.pipe(
            e.Effect.gen(() => server.listOrganizationPasskeys({ session, organization })),
            e.Effect.result,
            // A missing retry should fail the assertions without hanging the test.
            e.Effect.ensuring(e.Effect.sync(() => retryStarted.resolve())),
          ),
        );
        yield* e.Effect.promise(() => retryStarted.promise);
        yield* server.listOrganizations(next);
        retryReply.resolve(Response.json({ status: "error", errorMessage: "Late retry refused" }));
        const failed = yield* e.Fiber.join(pending);
        const keys = yield* server.listOrganizationPasskeys({ session: next, organization });
        const maybeIdentity = yield* server.organizationIdentity({ session: next, organization });
        return { failed, keys, maybeIdentity };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );

  expect(failed).toEqual(
    e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "keys:listPasskeys", reason: "Late retry refused" })),
  );
  expect(keys).toEqual([]);
  expect(maybeIdentity).toEqual(e.Option.some({ uuid, domain: `${uuid}.org.jive.sh` }));
  expect(directoryReads).toBe(3);
  expect(requests.map((request) => request.url)).toEqual([
    directoryUrl,
    `${original.convexServer.url}/api/query`,
    directoryUrl,
    `${moved.convexServer.url}/api/query`,
    directoryUrl,
    `${current.convexServer.url}/api/query`,
  ]);
});
