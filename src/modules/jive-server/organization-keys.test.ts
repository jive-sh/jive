import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";
import { organizationDeploymentUrl } from "./organization-keys";

const deployment = "https://acme-org.convex.cloud";
const passkey = {
  credentialId: "AQIDBAUGBwgJCgsMDQ4PEA",
  publicKeySpki: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE",
  rpId: "www.npmjs.com",
};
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

/** Jive's server, naming acme's deployment URL, and acme's own server. */
function makeHarness({ answer }: { readonly answer: (call: OrganizationCall, callNumber: number) => Response }) {
  const coreCalls: Array<string> = [];
  const organizationCalls: Array<OrganizationCall> = [];
  const { layer } = fakeServers((request) => {
    expect(request.redirect).toBe("error");
    expect(request.body["format"]).toBe("convex_encoded_json");
    const { path, args } = convexCall(request);
    if (request.url.startsWith(deployment)) {
      const call = {
        path,
        args,
        maybeAuthorization: request.maybeAuthorization,
      };
      organizationCalls.push(call);
      return answer(call, organizationCalls.length);
    }
    expect(request.url).toStartWith(convexUrl);
    coreCalls.push(path);
    if (path === "organizations:list") return convexSuccess([{ name: "acme", convexServer: { hosting: "managed", url: deployment } }]);
    throw new Error(`Unexpected core call: ${path}`);
  });
  return {
    coreCalls,
    organizationCalls,
    layer: e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer)),
  };
}

test("derives the session token locally for every organization key operation", async () => {
  const { coreCalls, organizationCalls, layer } = makeHarness({
    answer: keysAnswer,
  });
  const session = {
    sessionToken: "session-1",
    expiresAt: Date.now() + 3_600_000,
  };
  const expectedOrgToken = await deriveOrgSessionToken(session.sessionToken, "acme");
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
          maybeFound: yield* server.lookupOrganizationPasskey({
            session,
            organization: "acme",
            rpId: "www.npmjs.com",
          }),
          maybeMissing: yield* server.lookupOrganizationPasskey({
            session,
            organization: "acme",
            rpId: "example.com",
          }),
          listed: yield* server.listOrganizationPasskeys({
            session,
            organization: "acme",
          }),
          assertion: yield* server.signOrganizationPasskeyAssertion({
            session,
            organization: "acme",
            rpId: "www.npmjs.com",
            credentialId: passkey.credentialId,
            signedBytes,
          }),
          maybeSshKey: yield* server.organizationSshPublicKey({
            session,
            organization: "acme",
          }),
          sshSignature: yield* server.signWithOrganizationSshKey({
            session,
            organization: "acme",
            data: sshData,
          }),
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
  expect(coreCalls).toEqual(["organizations:list"]);
  expect(organizationCalls).toEqual([
    {
      path: "keys:createPasskey",
      args: {
        rpId: "www.npmjs.com",
        origin: "https://www.npmjs.com",
        challenge: "Y2hhbGxlbmdl",
        sessionToken: expectedOrgToken,
      },
      maybeAuthorization: e.Option.none(),
    },
    {
      path: "keys:lookupPasskey",
      args: { rpId: "www.npmjs.com", sessionToken: expectedOrgToken },
      maybeAuthorization: e.Option.none(),
    },
    {
      path: "keys:lookupPasskey",
      args: { rpId: "example.com", sessionToken: expectedOrgToken },
      maybeAuthorization: e.Option.none(),
    },
    {
      path: "keys:listPasskeys",
      args: { sessionToken: expectedOrgToken },
      maybeAuthorization: e.Option.none(),
    },
    {
      path: "keys:signPasskeyAssertion",
      args: {
        rpId: "www.npmjs.com",
        credentialId: passkey.credentialId,
        signedBytes: { $bytes: base64(signedBytes) },
        sessionToken: expectedOrgToken,
      },
      maybeAuthorization: e.Option.none(),
    },
    {
      path: "keys:sshPublicKey",
      args: { sessionToken: expectedOrgToken },
      maybeAuthorization: e.Option.none(),
    },
    {
      path: "keys:signWithSshKey",
      args: {
        data: { $bytes: base64(sshData) },
        sessionToken: expectedOrgToken,
      },
      maybeAuthorization: e.Option.none(),
    },
  ]);
});

test("derives distinct per-session tokens immediately on session change and clears URL directory cache", async () => {
  const { coreCalls, organizationCalls, layer } = makeHarness({
    answer: keysAnswer,
  });
  const sessionA = {
    sessionToken: "session-a",
    expiresAt: Date.now() + 3_600_000,
  };
  const sessionB = {
    sessionToken: "session-b",
    expiresAt: Date.now() + 3_600_000,
  };
  const tokenA = await deriveOrgSessionToken(sessionA.sessionToken, "acme");
  const tokenB = await deriveOrgSessionToken(sessionB.sessionToken, "acme");

  await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        yield* server.organizationSshPublicKey({
          session: sessionA,
          organization: "acme",
        });
        yield* server.organizationSshPublicKey({
          session: sessionA,
          organization: "acme",
        });
        yield* server.organizationSshPublicKey({
          session: sessionB,
          organization: "acme",
        });
        server.clearOrganizationDirectoryCache();
        yield* server.organizationSshPublicKey({
          session: sessionB,
          organization: "acme",
        });
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(coreCalls).toEqual(["organizations:list", "organizations:list", "organizations:list"]);
  expect(organizationCalls.map(({ args }) => args["sessionToken"])).toEqual([tokenA, tokenA, tokenB, tokenB]);
});

test("keeps the Convex refusal tag and message and rejects reflected organization tokens", async () => {
  const { layer } = makeHarness({
    answer: ({ path, args }) =>
      path === "keys:lookupPasskey"
        ? Response.json({
            status: "error",
            errorMessage: "Server Error",
            errorData: {
              tag: "KeyAccessRefused",
              message: "Only owners may sign.",
              details: { request: "private-request" },
              rawResponse: "private-raw-response",
            },
            logLines: ["private-log"],
          })
        : Response.json({
            status: "error",
            errorMessage: `Rejected ${String(args["sessionToken"])}`,
          }),
  });
  const session = {
    sessionToken: "session-1",
    expiresAt: Date.now() + 3_600_000,
  };

  const { domainError, reflected } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return {
          domainError: yield* e.Effect.result(
            e.Effect.gen(() =>
              server.lookupOrganizationPasskey({
                session,
                organization: "acme",
                rpId: "www.npmjs.com",
              }),
            ),
          ),
          reflected: yield* e.Effect.result(
            e.Effect.gen(() =>
              server.organizationSshPublicKey({
                session,
                organization: "acme",
              }),
            ),
          ),
        };
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(domainError).toEqual(
    e.Result.fail(
      expect.objectContaining({
        _tag: "JiveServerRefused",
        call: "keys:lookupPasskey",
        reason: "KeyAccessRefused: Only owners may sign.",
      }),
    ),
  );
  expect(JSON.stringify(domainError)).not.toContain("private-");
  expect(reflected).toEqual(
    e.Result.fail(
      expect.objectContaining({
        _tag: "JiveServerRefused",
        reason: "The server returned a credential in its reply.",
      }),
    ),
  );
});

const derivedToken = await deriveOrgSessionToken("session-1", "acme");
const nothing = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown))("null");
test.each([
  {
    name: "a missing tag and private extra fields",
    data: { message: "Only owners may sign.", details: { request: "private-request" }, rawResponse: "private-raw" },
    reason: "Only owners may sign.",
  },
  {
    name: "a non-string tag",
    data: { tag: 7, message: "Only owners may sign." },
    reason: "Only owners may sign.",
  },
  {
    name: "an empty tag",
    data: { tag: "", message: "Only owners may sign." },
    reason: "Only owners may sign.",
  },
  {
    name: "a whitespace-only tag",
    data: { tag: "   ", message: "Only owners may sign." },
    reason: "Only owners may sign.",
  },
  {
    name: "a tag containing control characters",
    data: { tag: "KeyAccessRefused\nforged: private-line", message: "Only owners may sign." },
    reason: "Only owners may sign.",
  },
  {
    name: "a tag without a message",
    data: { tag: "KeyAccessRefused", details: { request: "private-request" } },
    reason: "Server Error",
  },
  {
    name: "a tag with a non-string message",
    data: { tag: "KeyAccessRefused", message: 7 },
    reason: "Server Error",
  },
  {
    name: "a tag with a blank message",
    data: { tag: "KeyAccessRefused", message: "   " },
    reason: "Server Error",
  },
  {
    name: "null error data",
    data: nothing,
    reason: "Server Error",
  },
  {
    name: "array error data",
    data: ["KeyAccessRefused", "private-entry"],
    reason: "Server Error",
  },
  {
    name: "numeric error data",
    data: 42,
    reason: "Server Error",
  },
  {
    name: "a tag containing the derived token",
    data: { tag: derivedToken, message: "Only owners may sign." },
    reason: "The server returned a credential in its reply.",
  },
])("a passkey refusal with $name", async ({ data, reason }) => {
  const { layer, organizationCalls } = makeHarness({
    answer: () => Response.json({ status: "error", errorMessage: "Server Error", errorData: data, logLines: ["private-log"] }),
  });
  const failure = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return yield* server.lookupOrganizationPasskey({
          session: { sessionToken: "session-1", expiresAt: Date.now() + 3_600_000 },
          organization: "acme",
          rpId: passkey.rpId,
        });
      }),
      e.Effect.flip,
      e.Effect.provide(layer),
    ),
  );
  expect(organizationCalls).toHaveLength(1);
  expect(failure).toMatchObject({ _tag: "JiveServerRefused", call: "keys:lookupPasskey", reason });
  expect(JSON.stringify(failure)).not.toContain("private-");
  expect(JSON.stringify(failure)).not.toContain(derivedToken);
});

test("accepts valid managed and self-hosted org deployment URLs and rejects unsafe ones", () => {
  expect(
    organizationDeploymentUrl({
      hosting: "managed",
      url: "https://acme-1.convex.cloud",
    }),
  ).toEqual(e.Option.some("https://acme-1.convex.cloud"));
  expect(
    organizationDeploymentUrl({
      hosting: "managed",
      url: "https://evil.example.com",
    }),
  ).toEqual(e.Option.none());
  expect(
    organizationDeploymentUrl({
      hosting: "selfHosted",
      url: "https://convex.acme.example/",
    }),
  ).toEqual(e.Option.some("https://convex.acme.example"));
  expect(
    organizationDeploymentUrl({
      hosting: "selfHosted",
      url: "http://127.0.0.1:3210/",
    }),
  ).toEqual(e.Option.some("http://127.0.0.1:3210"));
  expect(
    organizationDeploymentUrl({
      hosting: "selfHosted",
      url: "http://example.com:3210",
    }),
  ).toEqual(e.Option.none());
  expect(
    organizationDeploymentUrl({
      hosting: "selfHosted",
      url: "https://user:pass@convex.acme.example",
    }),
  ).toEqual(e.Option.none());
});
