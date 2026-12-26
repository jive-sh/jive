import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { organizationDeploymentUrl } from "./organization-keys";

const deployment = "https://acme-org.convex.cloud";
const passkey = { credentialId: "AQIDBAUGBwgJCgsMDQ4PEA", publicKeySpki: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE", rpId: "www.npmjs.com" };
const sshPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyData12345678901234567890123456789012 jive.sh";
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const rawSignature = new Uint8Array(64).fill(0x5a);
const wireSignature = Uint8Array.from([0, 0, 0, 11, 1, 2, 3, 4]);

interface OrganizationCall {
  readonly path: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly maybeAuthorization: e.Option.Option<string>;
}

/** What the organization's server answers when a test says nothing else. */
function keysAnswer({ path, args }: OrganizationCall): Response {
  switch (path) {
    case "keys:createPasskey":
      return convexSuccess({ ...passkey, rpId: args["rpId"] });
    case "keys:lookupPasskey":
      return args["rpId"] === passkey.rpId ? convexSuccess(passkey) : new Response('{"status":"success","value":null}');
    case "keys:listPasskeys":
      return convexSuccess([passkey]);
    case "keys:signPasskeyAssertion":
      return convexSuccess({ signature: { $bytes: base64(rawSignature) } });
    case "keys:sshPublicKey":
      return convexSuccess({ publicKey: sshPublicKey });
    case "keys:signWithSshKey":
      return convexSuccess({ signature: { $bytes: base64(wireSignature) } });
    default:
      throw new Error(`Unexpected organization call: ${path}`);
  }
}

/** Jive's server, naming acme's and giving out numbered tokens for it, and acme's own, which `answer` answers. */
function makeHarness({
  tokenLastsMs,
  answer,
}: {
  readonly tokenLastsMs: (callNumber: number) => number;
  readonly answer: (call: OrganizationCall, callNumber: number) => Response;
}) {
  const coreCalls: Array<string> = [];
  const organizationCalls: Array<OrganizationCall> = [];
  let tokens = 0;
  const { layer } = fakeServers((request) => {
    expect(request.redirect).toBe("error");
    expect(request.body["format"]).toBe("convex_encoded_json");
    const { path, args } = convexCall(request);
    if (request.url.startsWith(deployment)) {
      const call = { path, args, maybeAuthorization: request.maybeAuthorization };
      organizationCalls.push(call);
      return answer(call, organizationCalls.length);
    }
    expect(request.url).toStartWith(convexUrl);
    coreCalls.push(path);
    if (path === "organizations:list") return convexSuccess([{ name: "acme", convexServer: { hosting: "managed", url: deployment } }]);
    if (path !== "organizations:accessToken") throw new Error(`Unexpected core call: ${path}`);
    tokens += 1;
    return convexSuccess({ token: `org-token-${tokens}`, expiresAt: Date.now() + tokenLastsMs(tokens) });
  });
  return { coreCalls, organizationCalls, layer: e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer)) };
}
const TEN_MINUTES = 600_000;

test("exchanges sessionToken via organizations:accessToken once, caches until near expiry, and calls all org keys APIs", async () => {
  const { coreCalls, organizationCalls, layer } = makeHarness({ tokenLastsMs: () => TEN_MINUTES, answer: keysAnswer });
  const session = { sessionToken: "session-1", expiresAt: Date.now() + 3_600_000 };
  const signedBytes = Uint8Array.from([10, 20, 30, 40]);
  const sshData = Uint8Array.from([1, 2, 3, 4, 5]);

  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return {
          created: yield* server.createOrganizationPasskey({
            session,
            organization: "acme",
            rpId: "www.npmjs.com",
            origin: "https://www.npmjs.com",
            challenge: "Y2hhbGxlbmdl",
          }),
          maybeFound: yield* server.lookupOrganizationPasskey({ session, organization: "acme", rpId: "www.npmjs.com" }),
          maybeMissing: yield* server.lookupOrganizationPasskey({ session, organization: "acme", rpId: "example.com" }),
          listed: yield* server.listOrganizationPasskeys({ session, organization: "acme" }),
          assertion: yield* server.signOrganizationPasskeyAssertion({
            session,
            organization: "acme",
            rpId: "www.npmjs.com",
            credentialId: passkey.credentialId,
            signedBytes,
          }),
          maybeSshKey: yield* server.organizationSshPublicKey({ session, organization: "acme" }),
          sshSignature: yield* server.signWithOrganizationSshKey({ session, organization: "acme", data: sshData }),
        };
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(outcome).toEqual({
    created: passkey,
    maybeFound: e.Option.some(passkey),
    maybeMissing: e.Option.none(),
    listed: [passkey],
    assertion: rawSignature,
    maybeSshKey: e.Option.some(sshPublicKey),
    sshSignature: wireSignature,
  });
  // Only one organizations:list + organizations:accessToken exchange for all 7 org-server calls.
  expect(coreCalls).toEqual(["organizations:list", "organizations:accessToken"]);
  const maybeAuthorization = e.Option.some("Bearer org-token-1");
  expect(organizationCalls).toEqual([
    { path: "keys:createPasskey", args: { rpId: "www.npmjs.com", origin: "https://www.npmjs.com", challenge: "Y2hhbGxlbmdl" }, maybeAuthorization },
    { path: "keys:lookupPasskey", args: { rpId: "www.npmjs.com" }, maybeAuthorization },
    { path: "keys:lookupPasskey", args: { rpId: "example.com" }, maybeAuthorization },
    { path: "keys:listPasskeys", args: {}, maybeAuthorization },
    {
      path: "keys:signPasskeyAssertion",
      args: { rpId: "www.npmjs.com", credentialId: passkey.credentialId, signedBytes: { $bytes: base64(signedBytes) } },
      maybeAuthorization,
    },
    { path: "keys:sshPublicKey", args: {}, maybeAuthorization },
    { path: "keys:signWithSshKey", args: { data: { $bytes: base64(sshData) } }, maybeAuthorization },
  ]);
});

test("refreshes a cached access token when near expiry, on session change, on explicit clear, and on org-server refusal", async () => {
  const { organizationCalls, layer } = makeHarness({
    // Token 1 is within the 60s refresh window, so the next call refreshes it; subsequent tokens have 10m TTL.
    tokenLastsMs: (callNumber) => (callNumber === 1 ? 30_000 : TEN_MINUTES),
    answer: (call, callNumber) =>
      callNumber === 4 ? Response.json({ code: "InvalidAuthHeader", message: "token rejected" }, { status: 401 }) : keysAnswer(call),
  });
  const sessionA = { sessionToken: "session-a", expiresAt: Date.now() + 3_600_000 };
  const sessionB = { sessionToken: "session-b", expiresAt: Date.now() + 3_600_000 };

  await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        // 1st org call -> issues token-1 (near expiry)
        yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
        // 2nd org call -> near expiry, refreshes to token-2
        yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
        // 3rd org call -> reuses cached token-2
        yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
        // 4th org call -> org server rejects cached token-2 (401), clears cache, refreshes to token-3, retries (5th org call)
        yield* server.organizationSshPublicKey({ session: sessionA, organization: "acme" });
        // 6th org call -> session changed to session-b, clears cache, issues token-4
        yield* server.organizationSshPublicKey({ session: sessionB, organization: "acme" });
        // Explicit clear forces token-5 on next call
        server.clearOrganizationAccessCache();
        yield* server.organizationSshPublicKey({ session: sessionB, organization: "acme" });
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(organizationCalls.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual(
    [1, 2, 2, 2, 3, 4, 5].map((token) => e.Option.some(`Bearer org-token-${token}`)),
  );
});

test("extracts ConvexError object messages and rejects reflected organization access tokens", async () => {
  const { layer } = makeHarness({
    tokenLastsMs: () => TEN_MINUTES,
    answer: ({ path, maybeAuthorization }) =>
      path === "keys:lookupPasskey"
        ? Response.json({ status: "error", errorMessage: "Server Error", errorData: { tag: "KeyAccessRefused", message: "Only owners may sign." } })
        : Response.json({ status: "error", errorMessage: `Rejected ${e.Option.getOrThrow(maybeAuthorization)}` }),
  });
  const session = { sessionToken: "session-1", expiresAt: Date.now() + 3_600_000 };

  const { domainError, reflected } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return {
          domainError: yield* e.Effect.result(e.Effect.gen(() => server.lookupOrganizationPasskey({ session, organization: "acme", rpId: "www.npmjs.com" }))),
          reflected: yield* e.Effect.result(e.Effect.gen(() => server.organizationSshPublicKey({ session, organization: "acme" }))),
        };
      }),
      e.Effect.provide(layer),
    ),
  );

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
