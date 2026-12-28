import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";

test("pendingGitHostConnections:* and organizations:create round-trip cleanly over Convex HTTP API", async () => {
  const session = { sessionToken: "session-token-secret-123", expiresAt: Date.now() + 3_600_000 };
  const adminKey = "self-hosted-admin-secret-456";

  const { requests, layer } = fakeServers((request) => {
    expect(request.url.startsWith(`${convexUrl}/api/`)).toBe(true);
    expect(request.redirect).toBe("error");
    const { path } = convexCall(request);
    switch (path) {
      case "pendingGitHostConnections:options":
        return convexSuccess([
          {
            system: "github",
            name: "GitHub",
            packageName: "jive-connector-github",
            mount: "github",
            connect: { inputs: [], steps: [{ kind: "device-code" }] },
            // Excess fields from server are ignored cleanly.
            extraMetadata: true,
          },
        ]);
      case "pendingGitHostConnections:list":
        return convexSuccess([
          {
            id: "pending-1",
            system: "github",
            mount: "github",
            packageName: "jive-connector-github",
            account: { id: "100", name: "alex" },
            expiresAt: Date.now() + 600_000,
          },
        ]);
      case "pendingGitHostConnections:startSignIn":
        return convexSuccess({
          status: "waiting",
          requestId: "req-abc",
          step: {
            kind: "device-code",
            verificationUrl: "https://github.com/login/device",
            userCode: "WXYZ-1234",
            expiresAt: Date.now() + 600_000,
            pollAfterMs: 5000,
          },
        });
      case "pendingGitHostConnections:pollSignIn":
        return convexSuccess({
          status: "completed",
          step: { kind: "done", connectionId: "pending-2" },
        });
      case "pendingGitHostConnections:listRepositories":
        return convexSuccess({
          status: "ok",
          account: { id: "100", name: "alex" },
          repositories: [
            {
              owner: "acme",
              name: "org",
              fullName: "acme/org",
              immutableId: "12345",
              ownerImmutableId: "67890",
              ownerType: "organization",
              visibility: "private",
              defaultBranch: "main",
              url: "https://github.com/acme/org",
              canPush: true,
            },
          ],
        });
      case "organizations:create":
        return convexSuccess({
          name: "acme-org",
          convexServer: { hosting: "selfHosted", url: "https://convex.acme.example" },
          repository: { owner: "acme", name: "org" },
          awaitingFirstDeploy: true,
          starterCommitSha: "abc123def",
        });
      default:
        throw new Error(`Unexpected call: ${path}`);
    }
  });

  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const connectors = yield* server.listPendingGitHostConnectors(session);
        const listed = yield* server.listPendingGitHostConnections(session);
        const started = yield* server.startPendingGitHostSignIn({ session, system: "github", inputs: {} });
        const polled = yield* server.pollPendingGitHostSignIn({ session, system: "github", requestId: "req-abc" });
        const repos = yield* server.listPendingGitHostRepositories({
          session,
          pendingConnectionId: "pending-2",
          maybeOwner: e.Option.some("acme"),
        });
        const created = yield* server.createOrganizationWithRepository({
          session,
          name: "acme-org",
          convexServer: { hosting: "selfHosted", url: "https://convex.acme.example", adminKey },
          repository: { owner: "acme", name: "org", immutableId: "12345", ownerImmutableId: "67890" },
          pendingConnectionId: "pending-2",
        });
        return { connectors, listed, started, polled, repos, created };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );

  expect(outcome.connectors).toHaveLength(1);
  expect(outcome.listed).toEqual([
    expect.objectContaining({ id: "pending-1", system: "github", attachedOrganizationId: e.Option.none() }),
  ]);
  expect(outcome.started).toMatchObject({ status: "waiting", requestId: "req-abc" });
  expect(outcome.polled).toEqual({ status: "completed", step: { kind: "done", connectionId: "pending-2" } });
  expect(outcome.repos).toMatchObject({ status: "ok", repositories: [{ fullName: "acme/org", canPush: true }] });
  expect(outcome.created).toEqual({
    url: "https://convex.acme.example",
    maybeRepository: e.Option.some({ owner: "acme", name: "org" }),
    maybeStarterCommitSha: e.Option.some("abc123def"),
  });
  expect(requests.map((r) => convexCall(r).path)).toEqual([
    "pendingGitHostConnections:options",
    "pendingGitHostConnections:list",
    "pendingGitHostConnections:startSignIn",
    "pendingGitHostConnections:pollSignIn",
    "pendingGitHostConnections:listRepositories",
    "organizations:create",
  ]);
});

test("createOrganizationWithRepository refuses if the server echoes the self-hosted admin key or session token", async () => {
  const adminKey = "ultra-secret-admin-key-777";
  const { layer } = fakeServers(() =>
    Response.json({ status: "error", errorMessage: `rejected key ${adminKey}` }),
  );
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).createOrganizationWithRepository({
          session: { sessionToken: "session-tok", expiresAt: Date.now() + 3_600_000 },
          name: "acme",
          convexServer: { hosting: "selfHosted", url: "https://convex.acme.example", adminKey },
          repository: { owner: "acme", name: "org", immutableId: "123", ownerImmutableId: "456" },
          pendingConnectionId: "pending-1",
        });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );

  expect(result).toEqual(
    e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: "The server returned a credential in its reply." })),
  );
  expect(JSON.stringify(result)).not.toContain(adminKey);
});
