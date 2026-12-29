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
