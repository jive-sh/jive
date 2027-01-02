import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import type { Session } from "@/modules/jive-server/interface";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { repositoryReadReader } from "./repository-read-reader";

const session = { sessionToken: "personal-member-session-0123456789", expiresAt: 100 };
const target = { organization: "studio", repo: new RepoIdentifier("Acme", "widget") };
const deployment = "https://studio-org.convex.cloud";
const moved = "https://replacement-org.convex.cloud";
const query = "connectors:resolveRepositoryReadConnection";
const privateReason = "private-provider-detail";
const active = {
  status: "active",
  source: "binding",
  mount: "forge",
  connectionId: "forge:c2",
  ref: "github.team",
} as const;

interface Scenario {
  readonly answer: () => Response;
  readonly maybeBefore: e.Option.Option<Session>;
  readonly maybeAfter: e.Option.Option<Session>;
  readonly warm: boolean;
  readonly again: boolean;
  readonly repo: RepoIdentifier;
}

const scenario: Scenario = {
  answer: () => convexSuccess(active),
  maybeBefore: e.Option.some(session),
  maybeAfter: e.Option.some({ ...session, expiresAt: 200 }),
  warm: false,
  again: false,
  repo: target.repo,
};

async function run({ answer, maybeBefore, maybeAfter, warm, again, repo }: Scenario) {
  let directories = 0;
  let snapshots = 0;
  const { requests, layer } = fakeServers((request) => {
    const { path } = convexCall(request);
    if (request.url === `${convexUrl}/api/query` && path === "organizations:list") {
      directories += 1;
      return convexSuccess([
        {
          name: "studio",
          convexServer: { hosting: "managed", url: directories === 1 ? deployment : moved },
        },
      ]);
    }
    if (request.url === `${deployment}/api/query` && path === query) return answer();
    if (request.url === `${moved}/api/query` && path === query) return convexSuccess(active);
    throw new Error(`Unexpected fake request to ${request.url}`);
  });

  const { results, requestsAfterFirst } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const jiveServer = yield* modules.jiveServer;
        if (warm) yield* jiveServer.listOrganizations(session);
        const reader = repositoryReadReader({
          jiveServer,
          session: {
            *currentUser() {
              snapshots += 1;
              return snapshots === 1 ? maybeBefore : maybeAfter;
            },
          },
        });
        const read = () => e.Effect.result(e.Effect.gen(() => reader.resolveRepositoryReadConnection({ ...target, repo, session })));
        const first = yield* read();
        const requestsAfterFirst = requests.length;
        const results = again ? [first, yield* read()] : [first];
        return { results, requestsAfterFirst };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  return { results, requestsAfterFirst, requests, snapshots };
}

function expectFailure(results: Awaited<ReturnType<typeof run>>["results"]) {
  const first = e.Option.getOrThrow(e.Array.head(results));
  if (e.Result.isSuccess(first)) throw new Error("Expected repository selection to fail");
  expect(first.failure._tag).toBe("BadPreconditionsError");
}

for (const source of ["binding", "unique"] as const) {
  test(`uses the server's ${source} selection and only the derived token`, async () => {
    const reply = { ...active, source };
    const { results, requests, snapshots } = await run({
      ...scenario,
      answer: () => convexSuccess(reply),
    });
    const token = await deriveOrgSessionToken(session.sessionToken, "studio");

    expect(results).toEqual([e.Result.succeed(reply)]);
    expect(snapshots).toBe(2);
    expect(requests.map(convexCall)).toEqual([
      { path: "organizations:list", args: { sessionToken: session.sessionToken } },
      { path: query, args: { repository: "Acme/widget", sessionToken: token } },
    ]);
    expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/query`]);
    for (const request of requests.slice(1)) {
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(request.maybeAuthorization).toEqual(e.Option.none());
      expect(request.text).not.toContain(session.sessionToken);
    }
  });
}

for (const status of ["unavailable", "unbound", "ambiguous", "conflict", "refused"] as const) {
  test(`preserves ${status} without provider text or fallback`, async () => {
    const { results, requests, snapshots } = await run({
      ...scenario,
      answer: () => convexSuccess({ status, reason: privateReason }),
    });
    expect(results).toEqual([
      e.Result.succeed({
        status,
        reason: "The organization could not confirm a repository read connection.",
      }),
    ]);
    expect(requests).toHaveLength(2);
    expect(snapshots).toBe(2);
  });
}

for (const [name, reply] of [
  ["extra field", { ...active, repositoryImmutableId: "101" }],
  ["unknown source", { ...active, source: "first-connected" }],
  ["wrong mount", { ...active, connectionId: "other:c2" }],
  ["wrong alias", { ...active, ref: "gitlab.team" }],
  ["credential alias", { ...active, ref: `github.${session.sessionToken}` }],
  ["missing reason", { status: "refused" }],
] as const) {
  test(`rejects ${name}`, async () => {
    const { results, requests, snapshots } = await run({
      ...scenario,
      answer: () => convexSuccess(reply),
    });
    expectFailure(results);
    expect(requests).toHaveLength(2);
    expect(snapshots).toBe(2);
    expect(JSON.stringify(results)).not.toContain(session.sessionToken);
  });
}

test("requires a personal member before directory lookup", async () => {
  const { results, requests } = await run({ ...scenario, maybeBefore: e.Option.none() });
  expectFailure(results);
  expect(requests).toEqual([]);
});

test("discards a valid selection after a member change", async () => {
  const { results, requests, snapshots } = await run({
    ...scenario,
    maybeAfter: e.Option.some({ ...session, sessionToken: "different-member" }),
  });
  expectFailure(results);
  expect(requests).toHaveLength(2);
  expect(snapshots).toBe(2);
});

test("rejects a noncanonical repository before transport", async () => {
  const { results, requests } = await run({
    ...scenario,
    repo: new RepoIdentifier("Acme", "widget.git"),
  });
  expectFailure(results);
  expect(requests).toEqual([]);
});

test("a refused cached query is never replayed, but a separate lookup refreshes", async () => {
  const { results, requests, snapshots } = await run({
    ...scenario,
    warm: true,
    again: true,
    answer: () => Response.json({ status: "error", errorMessage: privateReason }),
  });
  expectFailure(results);
  expect(results.slice(1)).toEqual([e.Result.succeed(active)]);
  expect(snapshots).toBe(4);
  expect(requests.map(({ url }) => url)).toEqual([
    `${convexUrl}/api/query`,
    `${deployment}/api/query`,
    `${convexUrl}/api/query`,
    `${moved}/api/query`,
  ]);
  expect(JSON.stringify(results)).not.toContain(privateReason);
});

test("rejects a derived credential echoed in a selection refusal", async () => {
  const token = await deriveOrgSessionToken(session.sessionToken, target.organization);
  const { results, requests } = await run({
    ...scenario,
    warm: true,
    answer: () => convexSuccess({ status: "refused", reason: token }),
  });
  expectFailure(results);
  expect(JSON.stringify(results)).not.toContain(token);
  expect(requests).toHaveLength(2);
});

test("only a later query refreshes the deployment after invalid repository metadata", async () => {
  const { results, requestsAfterFirst, requests } = await run({
    ...scenario,
    warm: true,
    again: true,
    answer: () => convexSuccess({ ...active, source: "unknown" }),
  });
  expectFailure(results);
  expect(requestsAfterFirst).toBe(2);
  expect(results.slice(1)).toEqual([e.Result.succeed(active)]);
  expect(requests.map(({ url }) => url)).toEqual([
    `${convexUrl}/api/query`,
    `${deployment}/api/query`,
    `${convexUrl}/api/query`,
    `${moved}/api/query`,
  ]);
});
