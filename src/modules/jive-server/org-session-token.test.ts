import { describe, expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";

const deployment = "https://jive-sh-org.convex.cloud";
const site = "https://jive-sh-org.convex.site";

describe("deriveOrgSessionToken and worker proxy", () => {
  test("domain-separates derived tokens per organization and never matches raw sessionToken", async () => {
    const raw = "jive_session_secret_value";
    const orgA = await deriveOrgSessionToken(raw, "org-a");
    const orgB = await deriveOrgSessionToken(raw, "org-b");
    expect(orgA.startsWith("jive_org_")).toBe(true);
    expect(orgB.startsWith("jive_org_")).toBe(true);
    expect(orgA).not.toBe(orgB);
    expect(orgA).not.toBe(raw);
    expect(orgB).not.toBe(raw);
  });

  test("proxyOrganizationWorkerFunction enforces strict allowlist, injects derived orgToken, and never leaks credentials", async () => {
    const session = { sessionToken: "jive_session_worker_owner", expiresAt: Date.now() + 3_600_000 };
    const expectedOrgToken = await deriveOrgSessionToken(session.sessionToken, "jive-sh");
    const seenOrgArgs: Array<Record<string, unknown>> = [];

    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        const { path } = convexCall(request);
        if (path === "organizations:list") return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: deployment } }]);
        throw new Error(`Unexpected core call: ${path}`);
      }
      if (request.url.startsWith(deployment)) {
        const { path, args } = convexCall(request);
        seenOrgArgs.push({ path, ...args });
        return convexSuccess([{ workflow: "skillRefinement", budgets: { agents: 1, cpu: 1 } }]);
      }
      throw new Error(`Unexpected request: ${request.url}`);
    });

    const fullLayer = e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer));

    const ok = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.proxyOrganizationWorkerFunction({
            session,
            organization: "jive-sh",
            kind: "query",
            path: "workers:budgets",
            argsJson: JSON.stringify({ sessionToken: "spoofed_token" }),
          });
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(ok.status).toBe(200);
    expect(ok.bodyJson).not.toContain(session.sessionToken);
    expect(ok.bodyJson).not.toContain(expectedOrgToken);
    expect(seenOrgArgs).toEqual([{ path: "workers:budgets", sessionToken: expectedOrgToken }]);

    // Non-allowlisted org functions (e.g. keys:signWithSshKey, teams:setMemberTeams) MUST be refused
    const forbidden = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* e.Effect.result(
            e.Effect.gen(() =>
              server.proxyOrganizationWorkerFunction({
                session,
                organization: "jive-sh",
                kind: "action",
                path: "keys:signWithSshKey",
                argsJson: "{}",
              }),
            ),
          );
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(e.Result.isFailure(forbidden)).toBe(true);
  });

  test("proxyOrganizationWorkerHttp enforces route allowlist and sends derived orgToken as Bearer", async () => {
    const session = { sessionToken: "jive_session_worker_http", expiresAt: Date.now() + 3_600_000 };
    const expectedOrgToken = await deriveOrgSessionToken(session.sessionToken, "jive-sh");
    const seenHeaders: Array<e.Option.Option<string>> = [];

    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: deployment } }]);
      }
      if (request.url.startsWith(`${site}/worker/feedback`)) {
        seenHeaders.push(request.maybeAuthorization);
        return Response.json({ task: "task_1", added: true });
      }
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const fullLayer = e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer));

    const ok = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.proxyOrganizationWorkerHttp({
            session,
            organization: "jive-sh",
            method: "POST",
            pathAndQuery: "/worker/feedback",
            maybeContentType: e.Option.some("application/json"),
            maybeBodyBase64: e.Option.some(Buffer.from('{"item":"i1","text":"hello"}').toString("base64")),
          });
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(ok.status).toBe(200);
    expect(seenHeaders).toEqual([e.Option.some(`Bearer ${expectedOrgToken}`)]);

    // Path traversal or disallowed routes MUST be refused
    const badPath = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* e.Effect.result(
            e.Effect.gen(() =>
              server.proxyOrganizationWorkerHttp({
                session,
                organization: "jive-sh",
                method: "POST",
                pathAndQuery: "/jive/session-sync",
                maybeContentType: e.Option.none(),
                maybeBodyBase64: e.Option.none(),
              }),
            ),
          );
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(e.Result.isFailure(badPath)).toBe(true);
  });
});
