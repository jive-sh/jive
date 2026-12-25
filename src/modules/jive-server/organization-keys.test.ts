import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { modules } from "@/modules";
import { JiveServerImpl } from "./impl";
import { organizationDeploymentUrl } from "./organization-keys";

const deployment = "https://acme-org.convex.cloud";
const passkey = { credentialId: "AQIDBAUGBwgJCgsMDQ4PEA", publicKeySpki: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE", rpId: "www.npmjs.com" };
const sshPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData12345678901234567890123456789012 jive.sh";

interface RecordedCall {
  readonly url: string;
  readonly path: string;
  readonly args: Record<string, unknown>;
  readonly authorization: string | undefined;
}

function makeHarness(options: {
  readonly servers?: ReadonlyArray<{ readonly name: string; readonly convexServer?: { readonly hosting: "managed" | "selfHosted"; readonly url: string } }>;
  readonly nextToken?: (callNumber: number, sessionToken: string, organization: string) => { readonly token: string; readonly expiresAt: number };
  readonly onOrgCall?: (call: RecordedCall, count: number) => Response | undefined;
} = {}) {
  const calls: Array<RecordedCall> = [];
  let tokenCount = 0;
  let orgCallCount = 0;
  const fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    expect(request.redirect).toBe("error");
    const body = await request.json() as { path: string; args: Record<string, unknown>; format: string };
    expect(body.format).toBe("convex_encoded_json");
    const decodedArgs = jsonToConvex(body.args as Parameters<typeof jsonToConvex>[0]) as Record<string, unknown>;
    const call: RecordedCall = {
      url: request.url,
      path: body.path,
      args: decodedArgs,
      authorization: request.headers.get("Authorization") ?? undefined,
    };
    calls.push(call);

    if (request.url.startsWith(convexUrl)) {
      if (body.path === "organizations:list") {
        const list = options.servers ?? [{ name: "acme", convexServer: { hosting: "managed", url: deployment } }];
        return Response.json({ status: "success", value: convexToJson(list as unknown as Value) });
      }
      if (body.path === "organizations:accessToken") {
        tokenCount += 1;
        const issued = options.nextToken
          ? options.nextToken(tokenCount, String(decodedArgs["sessionToken"]), String(decodedArgs["organization"]))
          : { token: `org-token-${tokenCount}`, expiresAt: Date.now() + 600_000 };
        return Response.json({ status: "success", value: convexToJson(issued as unknown as Value) });
      }
      throw new Error(`Unexpected core call: ${body.path}`);
    }

    orgCallCount += 1;
    const custom = options.onOrgCall?.(call, orgCallCount);
    if (custom !== undefined) return custom;

    switch (body.path) {
      case "keys:createPasskey":
        return Response.json({ status: "success", value: convexToJson({ ...passkey, rpId: String(decodedArgs["rpId"]) }) });
      case "keys:lookupPasskey":
        return Response.json({ status: "success", value: convexToJson(decodedArgs["rpId"] === passkey.rpId ? passkey : null) });
      case "keys:listPasskeys":
        return Response.json({ status: "success", value: convexToJson([passkey]) });
      case "keys:signPasskeyAssertion": {
        const raw = new Uint8Array(64).fill(0x5a).buffer;
        return Response.json({ status: "success", value: convexToJson({ signature: raw }) });
      }
      case "keys:sshPublicKey":
        return Response.json({ status: "success", value: convexToJson({ publicKey: sshPublicKey }) });
      case "keys:signWithSshKey": {
        const wire = new Uint8Array([0, 0, 0, 11, 1, 2, 3, 4]).buffer;
        return Response.json({ status: "success", value: convexToJson({ signature: wire }) });
      }
      default:
        throw new Error(`Unexpected org call: ${body.path}`);
    }
  }, { preconnect: globalThis.fetch.preconnect });

  const layer = e.pipe(
    JiveServerImpl.Layer,
    e.Layer.provide(FetchHttpClient.layer),
    e.Layer.provide(e.Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );
  return { calls, layer };
}

test("exchanges sessionToken via organizations:accessToken once, caches until near expiry, and calls all org keys APIs", async () => {
  const { calls, layer } = makeHarness();
  const session = { sessionToken: "session-1", expiresAt: Date.now() + 3_600_000 };
  const signedBytes = Uint8Array.from([10, 20, 30, 40]);
  const sshData = Uint8Array.from([1, 2, 3, 4, 5]);

  const outcome = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const server = yield* modules.jiveServer;
      const created = yield* server.createOrganizationPasskey({
        session,
        organization: "acme",
        rpId: "www.npmjs.com",
        origin: "https://www.npmjs.com",
        challenge: "Y2hhbGxlbmdl",
      });
      const found = yield* server.lookupOrganizationPasskey({ session, organization: "acme", rpId: "www.npmjs.com" });
      const missing = yield* server.lookupOrganizationPasskey({ session, organization: "acme", rpId: "example.com" });
      const listed = yield* server.listOrganizationPasskeys({ session, organization: "acme" });
      const assertion = yield* server.signOrganizationPasskeyAssertion({
        session,
        organization: "acme",
        rpId: "www.npmjs.com",
        credentialId: passkey.credentialId,
        signedBytes,
      });
      const pub = yield* server.organizationSshPublicKey({ session, organization: "acme" });
      const sshSig = yield* server.signWithOrganizationSshKey({ session, organization: "acme", data: sshData });
      return { created, found, missing, listed, assertion, pub, sshSig };
    }),
    e.Effect.provide(layer),
  ));

  expect(outcome.created).toEqual(passkey);
  expect(outcome.found).toEqual(e.Option.some(passkey));
  expect(outcome.missing).toEqual(e.Option.none());
  expect(outcome.listed).toEqual([passkey]);
  expect(outcome.assertion).toEqual(new Uint8Array(64).fill(0x5a));
  expect(outcome.pub).toEqual(e.Option.some(sshPublicKey));
  expect(outcome.sshSig).toEqual(Uint8Array.from([0, 0, 0, 11, 1, 2, 3, 4]));

  // Only one organizations:list + organizations:accessToken exchange for all 7 org-server calls.
  expect(calls.filter((call) => call.path === "organizations:list")).toHaveLength(1);
  expect(calls.filter((call) => call.path === "organizations:accessToken")).toHaveLength(1);

  const orgCalls = calls.filter((call) => call.url.startsWith(deployment));
  expect(orgCalls.map((call) => ({ path: call.path, authorization: call.authorization }))).toEqual([
    { path: "keys:createPasskey", authorization: "Bearer org-token-1" },
    { path: "keys:lookupPasskey", authorization: "Bearer org-token-1" },
    { path: "keys:lookupPasskey", authorization: "Bearer org-token-1" },
    { path: "keys:listPasskeys", authorization: "Bearer org-token-1" },
    { path: "keys:signPasskeyAssertion", authorization: "Bearer org-token-1" },
    { path: "keys:sshPublicKey", authorization: "Bearer org-token-1" },
    { path: "keys:signWithSshKey", authorization: "Bearer org-token-1" },
  ]);

  const signCall = orgCalls.find((call) => call.path === "keys:signPasskeyAssertion")!;
  expect(signCall.args["signedBytes"]).toBeInstanceOf(ArrayBuffer);
  expect(new Uint8Array(signCall.args["signedBytes"] as ArrayBuffer)).toEqual(signedBytes);
  const sshCall = orgCalls.find((call) => call.path === "keys:signWithSshKey")!;
  expect(sshCall.args["data"]).toBeInstanceOf(ArrayBuffer);
  expect(new Uint8Array(sshCall.args["data"] as ArrayBuffer)).toEqual(sshData);
});

test("refreshes a cached access token when near expiry, on session change, on explicit clear, and on org-server refusal", async () => {
  let rejectSecondOrgCall = false;
  const { calls, layer } = makeHarness({
    nextToken: (callNumber) => ({
      token: `org-token-${callNumber}`,
      // Token 1 is within the 60s refresh window, so the next call refreshes it; subsequent tokens have 10m TTL.
      expiresAt: Date.now() + (callNumber === 1 ? 30_000 : 600_000),
    }),
    onOrgCall: (call, count) => {
      if (rejectSecondOrgCall && count === 4) {
        rejectSecondOrgCall = false;
        return Response.json({ code: "InvalidAuthHeader", message: "token rejected" }, { status: 401 });
      }
      if (call.path === "keys:sshPublicKey") return undefined;
      return undefined;
    },
  });

  const sessionA = { sessionToken: "session-a", expiresAt: Date.now() + 3_600_000 };
  const sessionB = { sessionToken: "session-b", expiresAt: Date.now() + 3_600_000 };

  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const server = yield* modules.jiveServer;
      // 1st org call -> issues token-1 (near expiry)
      yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
      // 2nd org call -> near expiry, refreshes to token-2
      yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
      // 3rd org call -> reuses cached token-2
      yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
      // 4th org call -> org server rejects cached token-2 (401), clears cache, refreshes to token-3, retries (5th org call)
      rejectSecondOrgCall = true;
      yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
      // 6th org call -> session changed to session-b, clears cache, issues token-4
      yield* server.organizationSshPublicKey({ session: sessionB, organization: "acme" });
      // Explicit clear forces token-5 on next call
      server.clearOrganizationAccessCache?.();
      yield* server.organizationSshPublicKey({ session: sessionB, organization: "acme" });
    }),
    e.Effect.provide(layer),
  ));

  const orgAuthHeaders = calls
    .filter((call) => call.url.startsWith(deployment))
    .map((call) => call.authorization);
  expect(orgAuthHeaders).toEqual([
    "Bearer org-token-1",
    "Bearer org-token-2",
    "Bearer org-token-2",
    "Bearer org-token-2",
    "Bearer org-token-3",
    "Bearer org-token-4",
    "Bearer org-token-5",
  ]);
});

test("extracts ConvexError object messages and rejects reflected organization access tokens", async () => {
  const { layer } = makeHarness({
    onOrgCall: (call) => {
      if (call.path === "keys:lookupPasskey") {
        return Response.json({ status: "error", errorMessage: "Server Error", errorData: { tag: "KeyAccessRefused", message: "Only owners may sign." } });
      }
      return Response.json({ status: "error", errorMessage: `Rejected ${call.authorization}` });
    },
  });
  const session = { sessionToken: "session-1", expiresAt: Date.now() + 3_600_000 };

  const [domainError, reflected] = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const server = yield* modules.jiveServer;
      const first = yield* e.Effect.result(e.Effect.gen(() => server.lookupOrganizationPasskey({ session, organization: "acme", rpId: "www.npmjs.com" })));
      const second = yield* e.Effect.result(e.Effect.gen(() => server.organizationSshPublicKey({ session, organization: "acme" })));
      return [first, second] as const;
    }),
    e.Effect.provide(layer),
  ));

  expect(domainError).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: "Only owners may sign." })));
  expect(reflected).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: "The server returned a credential in its reply." })));
});

test("accepts valid managed and self-hosted org deployment URLs and rejects unsafe ones", () => {
  expect(organizationDeploymentUrl({ hosting: "managed", url: "https://acme-1.convex.cloud" })).toEqual(e.Option.some("https://acme-1.convex.cloud"));
  expect(organizationDeploymentUrl({ hosting: "managed", url: "https://evil.example.com" })).toEqual(e.Option.none());
  expect(organizationDeploymentUrl({ hosting: "selfHosted", url: "https://convex.acme.example/" })).toEqual(e.Option.some("https://convex.acme.example"));
  expect(organizationDeploymentUrl({ hosting: "selfHosted", url: "http://127.0.0.1:3210/" })).toEqual(e.Option.some("http://127.0.0.1:3210"));
  expect(organizationDeploymentUrl({ hosting: "selfHosted", url: "http://example.com:3210" })).toEqual(e.Option.none());
  expect(organizationDeploymentUrl({ hosting: "selfHosted", url: "https://user:pass@convex.acme.example" })).toEqual(e.Option.none());
});
