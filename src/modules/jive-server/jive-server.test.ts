import { expect, test } from "bun:test";
import * as e from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import { convexUrl } from "@jive-sh/server-client";
import { version } from "../../../package.json";
import { modules } from "@/modules";
import { JiveServerImpl } from "./impl";

test("a machine's sign-in request says which version of jive makes it", async () => {
  const sent: Array<unknown> = [];
  const server = e.Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag === "Uint8Array") sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));
      const opened = { requestId: "r", claimSecret: "c", loginUrl: "https://jive.sh/login?request=r", expiresAt: 1, approvalDevices: 0 };
      return e.Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ status: "opened", request: opened })));
    }),
  );
  await e.Effect.runPromise(
    e.pipe(
      effunct(function* () {
        const jiveServer = yield* modules.jiveServer;
        return yield* jiveServer.openMachineSignInRequest({
          maybePreviousSession: e.Option.none(),
          machine: { publicKey: "key", osName: "This computer", keyStorage: "file" },
          signedAt: 1,
          signature: "signature",
          callers: [{ executableNames: ["jive"] }],
        });
      })(),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(server))),
    ),
  );
  expect(sent).toEqual([
    {
      machine: { publicKey: "key", osName: "This computer", keyStorage: "file" },
      signedAt: 1,
      signature: "signature",
      callers: [{ programs: [], executableNames: ["jive"] }],
      jiveVersion: version,
    },
  ]);
});

test("joining a pending sign-in forwards the executable names to the server", async () => {
  const sent: unknown[] = [];
  const server = e.Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag === "Uint8Array") sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));
      return e.Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ status: "success", value: "added" })));
    }),
  );
  const caller = { executableNames: ["bash", "bun"] };
  await e.Effect.runPromise(
    e.pipe(
      effunct(function* () {
        return yield* (yield* modules.jiveServer).addSignInCaller({
          request: { requestId: "r", claimSecret: "test-claim-secret", loginUrl: "https://jive.example/r", expiresAt: 1, approvalDevices: 0 },
          caller,
        });
      })(),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(server))),
    ),
  );
  expect(sent).toEqual([
    {
      path: "signInRequests:addCaller",
      args: { requestId: "r", claimSecret: "test-claim-secret", caller: { programs: [], ...caller } },
      format: "convex_encoded_json",
    },
  ]);
});

const organizations = [
  { hosting: "managed", convexServer: { hosting: "managed" }, url: "https://acme.convex.example" },
  { hosting: "selfHosted", convexServer: { hosting: "selfHosted", url: "http://127.0.0.1:3210", adminKey: "acme|admin-secret" }, url: "http://127.0.0.1:3210" },
] as const;
test.each(organizations)(
  "creating a $hosting organization calls organizations:create with the session and the choice",
  async ({ hosting, convexServer, url }) => {
    const sent: Array<unknown> = [];
    const server = e.Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        if (request.body._tag === "Uint8Array") sent.push({ url: request.url, body: JSON.parse(new TextDecoder().decode(request.body.body)) });
        return e.Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ status: "success", value: { name: "acme", convexServer: { hosting, url } } })),
        );
      }),
    );
    const created = await e.Effect.runPromise(
      e.pipe(
        effunct(function* () {
          return yield* (yield* modules.jiveServer).createOrganization({ session: { sessionToken: "token", expiresAt: 1 }, name: "acme", convexServer });
        })(),
        e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(server))),
      ),
    );
    expect(created).toEqual({ url });
    expect(sent).toEqual([
      {
        url: `${convexUrl}/api/action`,
        body: { path: "organizations:create", args: { sessionToken: "token", name: "acme", convexServer }, format: "convex_encoded_json" },
      },
    ]);
  },
);

test.each([
  {
    value: '{"gitUsername":"Profile Name","gitEmail":"profile@example.com"}',
    maybeIdentity: e.Option.some({ name: "Profile Name", email: "profile@example.com" }),
  },
  { value: '{"gitUsername":null,"gitEmail":"profile@example.com"}', maybeIdentity: e.Option.none() },
  { value: '{"gitUsername":"Profile Name","gitEmail":null}', maybeIdentity: e.Option.none() },
])("reading Git identity uses only the account session and requires both fields: $value", async ({ value, maybeIdentity }) => {
  const sent: Array<unknown> = [];
  const server = e.Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag === "Uint8Array") sent.push({ url: request.url, body: JSON.parse(new TextDecoder().decode(request.body.body)) });
      return e.Effect.succeed(HttpClientResponse.fromWeb(request, new Response(`{"status":"success","value":${value}}`)));
    }),
  );
  const maybeGot = await e.Effect.runPromise(
    e.pipe(
      effunct(function* () {
        return yield* (yield* modules.jiveServer).gitIdentityOf({ sessionToken: "test-token", expiresAt: 1 });
      })(),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(server))),
    ),
  );
  expect(maybeGot).toEqual(maybeIdentity);
  expect(sent).toEqual([
    {
      url: convexUrl + "/api/query",
      body: { path: "accounts:gitIdentity", args: { sessionToken: "test-token" }, format: "convex_encoded_json" },
    },
  ]);
});
