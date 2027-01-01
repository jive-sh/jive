import { describe, expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { CONNECTORS_ON_ACTION } from "jive-abstract-organization/app/connectors/on-client.js";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import type { IJiveServer, JiveServerError } from "./interface";
import { deriveOrgSessionToken } from "./org-session-token";

const jiveShDeployment = "https://jive-sh-org.convex.cloud";
const jiveShSite = "https://jive-sh-org.convex.site";
const ozymanDeployment = "https://ozyman42-org.convex.cloud";
const ozymanSite = "https://ozyman42-org.convex.site";

describe("Skill Sync classifier proxy", () => {
  const session = { sessionToken: "jive_session_classifier_owner", expiresAt: Date.now() + 3_600_000 };
  const action = { provider: "classifier", resource: "classifier", action: "classify" };
  const classify = { ...action, args: { text: "hello" } };
  const organization = "ozyman42";
  const answered = {
    status: "answered",
    connection: { ref: "typesafe.main", connector: "typesafe", id: "main", mount: "typesafe", connectionId: "c1", source: "default" },
    result: { label: "greeting" },
  };

  const fixture = (value: unknown) => {
    const { layer, requests } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl) && convexCall(request).path === "organizations:list") {
        return convexSuccess([{ name: organization, convexServer: { hosting: "managed", url: ozymanDeployment } }]);
      }
      if (request.url === `${ozymanDeployment}/api/action`) return value instanceof Response ? value : convexSuccess(value);
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const fullLayer = e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer));
    const call = (args: unknown, kind: "query" | "mutation" | "action" = "action", target = organization) =>
      e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const server = yield* modules.jiveServer;
            return yield* server.proxyOrganizationWorkerFunction({
              session,
              organization: target,
              path: CONNECTORS_ON_ACTION,
              kind,
              argsJson: JSON.stringify(args),
            });
          }),
          e.Effect.result,
          e.Effect.provide(fullLayer),
        ),
      );
    return { call, requests };
  };

  test("only the selected organization receives the action with its derived token", async () => {
    const expected = await deriveOrgSessionToken(session.sessionToken, organization);
    for (const input of [classify, [{ ...classify, sessionToken: "" }]]) {
      const { call, requests } = fixture(answered);
      const result = await call(input);
      expect(e.Result.isSuccess(result) ? result.success : result.failure).toEqual({
        status: 200,
        bodyJson: JSON.stringify({ status: "success", value: answered }),
      });
      expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", CONNECTORS_ON_ACTION]);
      expect(e.Option.map(e.Array.get(requests, 1), (request) => ({ url: request.url, args: convexCall(request).args }))).toEqual(
        e.Option.some({ url: `${ozymanDeployment}/api/action`, args: { ...classify, sessionToken: expected } }),
      );
    }
  });

  test("a missing membership never falls back to another organization", async () => {
    const { call, requests } = fixture(answered);
    const result = await call(classify, "action", "unlisted");
    expect(e.Result.isFailure(result) ? result.failure : result.success).toMatchObject({ _tag: "JiveServerRefused", call: "organizations:list" });
    expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list"]);
  });

  test("a denied grant is returned intact without a retry", async () => {
    const refusal = { status: "refused", reason: "No classifier grant" };
    const { call, requests } = fixture(refusal);
    const result = await call(classify);
    expect(e.Result.isSuccess(result) ? result.success : result.failure).toEqual({
      status: 200,
      bodyJson: JSON.stringify({ status: "success", value: refusal }),
    });
    expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", CONNECTORS_ON_ACTION]);
  });

  test("the caller cannot change the function kind, action, credentials or binding", async () => {
    const { call, requests } = fixture(answered);
    const invalid: ReadonlyArray<{ readonly kind: "query" | "mutation" | "action"; readonly input: unknown }> = [
      { kind: "query", input: classify },
      { kind: "mutation", input: classify },
      { kind: "action", input: { ...classify, provider: "git-host" } },
      { kind: "action", input: { ...classify, resource: "repository" } },
      { kind: "action", input: { ...classify, action: "delete" } },
      { kind: "action", input: { ...classify, connector: "other" } },
      { kind: "action", input: { ...classify, workflow: "other" } },
      { kind: "action", input: { ...classify, twoFactorApprovalId: "other" } },
      { kind: "action", input: [{ ...classify, sessionToken: "spoofed" }] },
      { kind: "action", input: { ...classify, extra: true } },
      { kind: "action", input: { ...action, args: [] } },
      { kind: "action", input: action },
    ];
    for (const { kind, input } of invalid) {
      const result = await call(input, kind);
      expect(e.Result.isFailure(result) ? result.failure : result.success).toMatchObject({
        _tag: "JiveServerRefused",
        call: CONNECTORS_ON_ACTION,
        reason: "The worker proxy only allows classifier.classifier classify without overrides.",
      });
    }
    expect(requests).toEqual([]);
  });

  test("a successful reply omits private fields outside the classifier contract", async () => {
    const { call } = fixture(Response.json({ status: "success", value: { ...answered, challengeNonce: "private-nonce" }, logLines: ["private-log"] }));
    const outcome = await call(classify);
    expect(e.Result.isSuccess(outcome) ? outcome.success : outcome.failure).toEqual({
      status: 200,
      bodyJson: JSON.stringify({ status: "success", value: answered }),
    });
  });

  test("a decoded credential in a classifier response key or value never reaches the worker", async () => {
    const derived = await deriveOrgSessionToken(session.sessionToken, organization);
    for (const credential of [session.sessionToken, derived]) {
      for (const result of [{ label: credential }, { nested: [{ [credential]: "sample" }] }]) {
        const json = JSON.stringify({ status: "success", value: { ...answered, result } });
        const escaped = json.replace(credential, "\\u006a" + credential.slice(1));
        expect(escaped).not.toContain(credential);
        const { call, requests } = fixture(new Response(escaped));
        const outcome = await call(classify);
        expect(e.Result.isFailure(outcome) ? outcome.failure : outcome.success).toMatchObject({
          _tag: "JiveServerRefused",
          reason: "The server returned a credential in its reply.",
        });
        expect(JSON.stringify(outcome)).not.toContain(credential);
        expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", CONNECTORS_ON_ACTION]);
      }
    }
  });

  test("malformed classifier replies and server errors expose no raw body", async () => {
    for (const response of [
      new Response("private-malformed"),
      Response.json({ status: "error", errorMessage: "private-reason" }),
      Response.json({ status: "success", value: { status: "answered", result: "private-result" } }),
      Response.json({ status: "success", value: answered }, { status: 500 }),
    ]) {
      const { call } = fixture(response);
      const outcome = await call(classify);
      expect(e.Result.isFailure(outcome) ? outcome.failure : outcome.success).toMatchObject({
        _tag: "JiveServerRefused",
        reason: "The organization returned an invalid classifier response.",
      });
      expect(JSON.stringify(outcome)).not.toContain("private-");
    }
  });

  test("a classifier challenge is refused once without forwarding the approval details", async () => {
    const { call, requests } = fixture({
      status: "two_factor_required",
      connection: answered.connection,
      challengeId: "private-id",
      challengeNonce: "private-nonce",
      webAuthnChallenge: "private-passkey",
      argsHash: "private-hash",
      reason: "private-reason",
      actor: "agent",
      provider: action.provider,
      resourceType: action.resource,
      connectorMount: answered.connection.mount,
      instance: "main",
      permission: "classify",
      functionName: action.action,
      changeSummary: "Classify",
      actionLabel: "Classify",
      resourceTypeLabel: "Classifier",
      targetLabel: "Main",
      expiresAt: Date.now() + 60_000,
    });
    const outcome = await call(classify);
    expect(e.Result.isFailure(outcome) ? outcome.failure : outcome.success).toMatchObject({
      _tag: "JiveServerRefused",
      reason: "The classifier action requires approval.",
    });
    expect(JSON.stringify(outcome)).not.toContain("private-");
    expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", CONNECTORS_ON_ACTION]);
  });

  test("if the server echoes either credential, the caller receives only a refusal", async () => {
    const derived = await deriveOrgSessionToken(session.sessionToken, organization);
    for (const token of [session.sessionToken, derived]) {
      const { call, requests } = fixture({ ...answered, result: { label: token } });
      const result = await call(classify);
      expect(e.Result.isFailure(result) ? result.failure : result.success).toMatchObject({
        _tag: "JiveServerRefused",
        reason: "The server returned a credential in its reply.",
      });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", CONNECTORS_ON_ACTION]);
    }
  });
});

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

  test("proxyOrganizationWorkerFunction enforces strict allowlist, supports multiple orgs, injects derived orgToken, and never leaks credentials", async () => {
    const session = {
      sessionToken: "jive_session_worker_owner",
      expiresAt: Date.now() + 3_600_000,
    };
    const expectedJiveShToken = await deriveOrgSessionToken(session.sessionToken, "jive-sh");
    const expectedOzymanToken = await deriveOrgSessionToken(session.sessionToken, "ozyman42");
    const seenOrgArgs: Array<Record<string, unknown>> = [];

    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        const { path } = convexCall(request);
        if (path === "organizations:list") {
          return convexSuccess([
            {
              name: "jive-sh",
              convexServer: { hosting: "managed", url: jiveShDeployment },
            },
            {
              name: "ozyman42",
              convexServer: { hosting: "managed", url: ozymanDeployment },
            },
          ]);
        }
        throw new Error(`Unexpected core call: ${path}`);
      }
      if (request.url.startsWith(jiveShDeployment) || request.url.startsWith(ozymanDeployment)) {
        const { path, args } = convexCall(request);
        seenOrgArgs.push({ url: request.url, path, ...args });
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
    expect(ok.bodyJson).not.toContain(expectedJiveShToken);
    expect(seenOrgArgs).toEqual([
      {
        url: `${jiveShDeployment}/api/query`,
        path: "workers:budgets",
        sessionToken: expectedJiveShToken,
      },
    ]);

    // Works for any organization (`ozyman42`, etc.), not just `jive-sh`, with a distinct per-org derived token.
    const otherOrgOk = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.proxyOrganizationWorkerFunction({
            session,
            organization: "ozyman42",
            kind: "query",
            path: "workers:budgets",
            argsJson: "{}",
          });
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(otherOrgOk.status).toBe(200);
    expect(e.Array.get(seenOrgArgs, 1)).toEqual(
      e.Option.some({
        url: `${ozymanDeployment}/api/query`,
        path: "workers:budgets",
        sessionToken: expectedOzymanToken,
      }),
    );

    // Defensively accepts ConvexHttpClient's 1-element array argsJson (`[{ ... }]`) and unwraps to a plain object with sessionToken.
    const arrayOk = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.proxyOrganizationWorkerFunction({
            session,
            organization: "jive-sh",
            kind: "mutation",
            path: "workers:take",
            argsJson: JSON.stringify([
              {
                steps: [{ workflow: "skillRefinement", step: "draft" }],
                leaseMs: 60_000,
              },
            ]),
          });
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(arrayOk.status).toBe(200);
    expect(e.Array.get(seenOrgArgs, 2)).toEqual(
      e.Option.some({
        url: `${jiveShDeployment}/api/mutation`,
        path: "workers:take",
        steps: [{ workflow: "skillRefinement", step: "draft" }],
        leaseMs: 60_000,
        sessionToken: expectedJiveShToken,
      }),
    );

    // Workflow comment endpoints are allowed under both `workers:comment*` (jive-sh/organization) and `workflowComments:comment*`.
    const commentPaths: ReadonlyArray<{
      readonly kind: "query" | "mutation";
      readonly path: string;
    }> = [
      { kind: "query", path: "workers:commentGet" },
      { kind: "mutation", path: "workflowComments:commentReply" },
    ];
    for (const commentCase of commentPaths) {
      const commentOk = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const server = yield* modules.jiveServer;
            return yield* server.proxyOrganizationWorkerFunction({
              session,
              organization: "jive-sh",
              kind: commentCase.kind,
              path: commentCase.path,
              argsJson: JSON.stringify({ run: "r1" }),
            });
          }),
          e.Effect.provide(fullLayer),
        ),
      );
      expect(commentOk.status).toBe(200);
    }

    // Empty/multi-element arrays and non-allowlisted org functions (keys:*, teams:*, unmounted comments:*) MUST be refused.
    const badCases: ReadonlyArray<{
      readonly kind: "query" | "mutation" | "action";
      readonly path: string;
      readonly argsJson: string;
    }> = [
      { kind: "action", path: "keys:signWithSshKey", argsJson: "{}" },
      { kind: "query", path: "comments:commentGet", argsJson: "{}" },
      { kind: "mutation", path: "workers:take", argsJson: "[]" },
      { kind: "mutation", path: "workers:take", argsJson: "[{},{}]" },
    ];
    for (const badCase of badCases) {
      const forbidden = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const server = yield* modules.jiveServer;
            return yield* e.Effect.result(
              e.Effect.gen(() =>
                server.proxyOrganizationWorkerFunction({
                  session,
                  organization: "jive-sh",
                  ...badCase,
                }),
              ),
            );
          }),
          e.Effect.provide(fullLayer),
        ),
      );
      expect(e.Result.isFailure(forbidden)).toBe(true);
    }
  });

  test("proxyOrganizationWorkerHttp enforces route allowlist across multiple orgs and sends derived orgToken as Bearer", async () => {
    const session = {
      sessionToken: "jive_session_worker_http",
      expiresAt: Date.now() + 3_600_000,
    };
    const expectedJiveShToken = await deriveOrgSessionToken(session.sessionToken, "jive-sh");
    const expectedOzymanToken = await deriveOrgSessionToken(session.sessionToken, "ozyman42");
    const seenRequests: Array<{
      readonly url: string;
      readonly maybeAuthorization: e.Option.Option<string>;
    }> = [];

    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        return convexSuccess([
          {
            name: "jive-sh",
            convexServer: { hosting: "managed", url: jiveShDeployment },
          },
          {
            name: "ozyman42",
            convexServer: { hosting: "managed", url: ozymanDeployment },
          },
        ]);
      }
      if (request.url.startsWith(`${jiveShSite}/worker/feedback`) || request.url.startsWith(`${ozymanSite}/worker/files`)) {
        seenRequests.push({
          url: request.url,
          maybeAuthorization: request.maybeAuthorization,
        });
        return Response.json({ task: "task_1", added: true });
      }
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const fullLayer = e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer));

    const ok = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          const postResult = yield* server.proxyOrganizationWorkerHttp({
            session,
            organization: "jive-sh",
            method: "POST",
            pathAndQuery: "/worker/feedback",
            maybeContentType: e.Option.some("application/json"),
            maybeBodyBase64: e.Option.some(Buffer.from('{"item":"i1","text":"hello"}').toString("base64")),
          });
          const getResult = yield* server.proxyOrganizationWorkerHttp({
            session,
            organization: "ozyman42",
            method: "GET",
            pathAndQuery: "/worker/files?run=r1&ref=f1",
            maybeContentType: e.Option.none(),
            maybeBodyBase64: e.Option.none(),
          });
          return { postResult, getResult };
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(ok.postResult.status).toBe(200);
    expect(ok.getResult.status).toBe(200);
    expect(seenRequests).toEqual([
      {
        url: `${jiveShSite}/worker/feedback`,
        maybeAuthorization: e.Option.some(`Bearer ${expectedJiveShToken}`),
      },
      {
        url: `${ozymanSite}/worker/files?run=r1&ref=f1`,
        maybeAuthorization: e.Option.some(`Bearer ${expectedOzymanToken}`),
      },
    ]);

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

  const nonmember = { session: { sessionToken: "jive_session_nonmember", expiresAt: Date.now() + 3_600_000 }, organization: "ozyman42" };
  const workerCalls: ReadonlyArray<{
    readonly name: string;
    readonly ask: (server: IJiveServer) => EffectGen<unknown, JiveServerError>;
  }> = [
    {
      name: "function",
      ask: (server) => server.proxyOrganizationWorkerFunction({ ...nonmember, kind: "query", path: "workers:budgets", argsJson: "{}" }),
    },
    {
      name: "HTTP request",
      ask: (server) =>
        server.proxyOrganizationWorkerHttp({
          ...nonmember,
          method: "GET",
          pathAndQuery: "/worker/files?run=r1&ref=f1",
          maybeContentType: e.Option.none(),
          maybeBodyBase64: e.Option.none(),
        }),
    },
    {
      name: "live query",
      ask: (server) => server.liveWorkerQuery({ ...nonmember, path: "workers:waiting", argsJson: "{}" }),
    },
  ];

  test.each(workerCalls)("refuses a worker $name for a nonmember before contacting any organization", async ({ ask }) => {
    const { requests, layer } = fakeServers(() => convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: jiveShDeployment } }]));
    const failure = await e.Effect.runPromise(
      e.pipe(
        effunct(function* () {
          return yield* ask(yield* modules.jiveServer);
        })(),
        e.Effect.flip,
        e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
      ),
    );

    expect(failure).toMatchObject({
      _tag: "JiveServerRefused",
      call: "organizations:list",
      reason: "Jive could not confirm the worker's organization server. Check your organization membership and server settings.",
    });
    expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`]);
    expect(requests.map(convexCall)).toEqual([{ path: "organizations:list", args: { sessionToken: nonmember.session.sessionToken } }]);
  });

  test("a worker never receives the organization directory's refusal text, tag or request details", async () => {
    const { layer } = fakeServers(() =>
      Response.json({ status: "error", errorMessage: "private request", errorData: { tag: "private tag", message: "private response" } }),
    );
    const failure = await e.Effect.runPromise(
      e.pipe(
        effunct(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.liveWorkerQuery({
            session: { sessionToken: "fixture-session", expiresAt: Date.now() + 3_600_000 },
            organization: "jive-sh",
            path: "workers:waiting",
            argsJson: "{}",
          });
        })(),
        e.Effect.flip,
        e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
      ),
    );
    expect(failure).toMatchObject({
      _tag: "JiveServerRefused",
      call: "organizations:list",
      reason: "Jive could not confirm the worker's organization server. Check your organization membership and server settings.",
    });
    expect(JSON.stringify(failure)).not.toContain("private");
  });

  test("a worker HTTP transport failure identifies the site without the request query", async () => {
    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: jiveShDeployment } }]);
      throw new Error("private transport detail");
    });
    const failure = await e.Effect.runPromise(
      e.pipe(
        effunct(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.proxyOrganizationWorkerHttp({
            session: { sessionToken: "fixture-session", expiresAt: Date.now() + 3_600_000 },
            organization: "jive-sh",
            method: "GET",
            pathAndQuery: "/worker/files?run=private-run&ref=private-file",
            maybeContentType: e.Option.none(),
            maybeBodyBase64: e.Option.none(),
          });
        })(),
        e.Effect.flip,
        e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
      ),
    );
    expect(failure).toMatchObject({ _tag: "JiveServerUnreachable", call: "/worker/files", url: jiveShSite });
    expect(JSON.stringify(failure)).not.toContain("private");
  });

  test("liveWorkerQuery watches only workers:waiting, at the organization's deployment, with the derived token added", async () => {
    const session = { sessionToken: "jive_session_worker_owner", expiresAt: Date.now() + 3_600_000 };
    const expectedToken = await deriveOrgSessionToken(session.sessionToken, "jive-sh");
    const reportedArgs: Array<Record<string, unknown>> = [];
    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        const { path } = convexCall(request);
        if (path === "organizations:list") return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: jiveShDeployment } }]);
        throw new Error(`Unexpected core call: ${path}`);
      }
      if (request.url.startsWith(jiveShDeployment)) {
        const { path, args } = convexCall(request);
        reportedArgs.push({ path, ...args });
        return convexSuccess({ renewInMs: 120_000 });
      }
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const fullLayer = e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer));
    const watch = (path: string, argsJson: string) =>
      e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const server = yield* modules.jiveServer;
            return yield* e.Effect.result(e.Effect.gen(() => server.liveWorkerQuery({ session, organization: "jive-sh", path, argsJson })));
          }),
          e.Effect.provide(fullLayer),
        ),
      );
    const steps = [{ workflow: "skillRefinement", step: "draft" }];
    const watched = await watch("workers:waiting", JSON.stringify({ steps, sessionToken: "spoofed_token" }));
    expect(e.Result.isSuccess(watched) ? watched.success : "refused").toEqual({
      url: jiveShDeployment,
      args: { steps, sessionToken: expectedToken },
      withheld: [session.sessionToken, expectedToken],
    });
    for (const [path, argsJson] of [
      ["workers:take", "{}"],
      ["workers:budgets", "{}"],
      ["keys:sshPublicKey", "{}"],
      ["workers:waiting", "[]"],
      ["workers:waiting", "not json"],
    ] as const) {
      expect(e.Result.isFailure(await watch(path, argsJson))).toBe(true);
    }

    // The renewal of a waiting machine's model report goes through the one-shot proxy.
    const renewed = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const server = yield* modules.jiveServer;
          return yield* server.proxyOrganizationWorkerFunction({
            session,
            organization: "jive-sh",
            kind: "mutation",
            path: "workers:reportModels",
            argsJson: JSON.stringify({ packageVersions: {}, modelOffers: [] }),
          });
        }),
        e.Effect.provide(fullLayer),
      ),
    );
    expect(renewed.status).toBe(200);
    expect(reportedArgs).toEqual([{ path: "workers:reportModels", packageVersions: {}, modelOffers: [], sessionToken: expectedToken }]);
  });
});
