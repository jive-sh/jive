import { convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { expect, test } from "bun:test";
import * as e from "effect";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { CompletionIndex } from "./completion";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";

test("the public index request carries no session and cannot follow a redirect", async () => {
  const index: CompletionIndex = {
    format: 1,
    packages: [
      { kind: "abstraction", name: "jive-abstract-library", version: "0.34.0", inputs: [] },
      { kind: "connector", name: "jive-connector-github", version: "1.0.0", methods: [{ id: "app", inputs: [] }] },
      { kind: "workflow", name: "jive-agentic-workflow-test", version: "1.0.2", workflows: [{ name: "test", inputs: [] }] },
    ],
  };
  const { requests, layer } = fakeServers(() => Response.json(index));
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).completionIndex();
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(result).toEqual(index);
  expect(requests).toEqual([
    { url: `${convexSiteUrl}/completion-index`, method: "GET", maybeAuthorization: e.Option.none(), redirect: "error", text: "", body: {} },
  ]);
});

test("invalid package identifiers and terminal control characters cannot enter the cache", () => {
  const valid = e.Schema.is(CompletionIndex);
  const item = { kind: "abstraction", name: "jive-abstract-library", version: "1.0.0", inputs: [] };
  expect(valid({ format: 1, packages: [{ ...item, name: "jive-abstract-../../bad" }] })).toBe(false);
  for (const value of ["bad\nline", "bad\ttab", "\x1b[31m"]) {
    const inputs = [{ name: "kind", input: { _tag: "Choice", options: [value] } }];
    expect(valid({ format: 1, packages: [{ ...item, inputs }] })).toBe(false);
  }
});

test("workflow discovery uses the org session and the installed npm version even when graph versions differ", async () => {
  const session = { sessionToken: "personal-session-secret", expiresAt: Date.now() + 3_600_000 };
  const draft = e.Schema.encodeSync(e.Schema.Struct({ name: e.Schema.String, registered: e.Schema.OptionFromNullOr(e.Schema.Never) }));
  const organization = "studio";
  const url = "https://studio.convex.cloud";
  const { requests, layer } = fakeServers((request) =>
    request.url === `${convexUrl}/api/query`
      ? convexSuccess([{ name: organization, convexServer: { hosting: "managed", url } }])
      : convexSuccess([
          draft({ name: "draft", registered: e.Option.none() }),
          { name: "local", registered: { version: "2" } },
          { name: "build", registered: { version: "3", package: { name: "jive-agentic-workflow-build", version: "1.2.3" } } },
        ]),
  );
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).listOrganizationWorkflows({ session, organization });
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(result).toEqual([{ name: "draft" }, { name: "local" }, { name: "build", packageName: "jive-agentic-workflow-build", version: "1.2.3" }]);
  expect(requests.filter((request) => request.url === `${url}/api/query`).map(convexCall)).toEqual([
    { path: "workflowView:list", args: { sessionToken: await deriveOrgSessionToken(session.sessionToken, organization) } },
  ]);
});
