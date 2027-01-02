import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { gitAuthorLookup } from "@/modules/jive-server/git-author";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import type { Session } from "@/modules/jive-server/interface";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { gitAuthorReader } from "./author-reader";
import type { AuthorSelection } from "./interface";

const session = { sessionToken: "personal-member-session-0123456789", expiresAt: 100 };
const deployment = "https://studio-org.convex.cloud";
const moved = "https://replacement-org.convex.cloud";
const selection: AuthorSelection = {
  repo: new RepoIdentifier("Acme", "widget"),
  organization: "studio",
  mount: "forge",
  connectionId: "forge:c2",
};
const author = { name: "François D’Arcy", email: "member+git@example.org" };
const resolved = {
  status: "resolved",
  mount: "forge",
  connectionId: "forge:c2",
  author,
};
const privateReason = "private provider detail\u001b[31m";

interface Scenario {
  readonly selected: AuthorSelection;
  readonly answer: () => Response;
  readonly lookupAgain: boolean;
  readonly warm: boolean;
  readonly maybeBefore: e.Option.Option<Session>;
  readonly maybeAfter: e.Option.Option<Session>;
}

const scenario: Scenario = {
  selected: selection,
  lookupAgain: false,
  answer: () => convexSuccess(resolved),
  warm: false,
  maybeBefore: e.Option.some(session),
  maybeAfter: e.Option.some({ ...session, expiresAt: 200 }),
};

function prepared() {
  const lookup = gitAuthorLookup({
    session,
    organization: selection.organization,
    owner: selection.repo.org,
    repository: "Acme/widget",
    connection: selection,
  });
  if (e.Result.isFailure(lookup)) throw new Error(lookup.failure);
  return lookup.success;
}

async function run({ selected, answer, warm, maybeBefore, maybeAfter, lookupAgain }: Scenario) {
  let directories = 0;
  let snapshots = 0;
  const { requests, layer } = fakeServers((request) => {
    const { path } = convexCall(request);
    if (request.url === `${convexUrl}/api/query` && path === "organizations:list") {
      directories += 1;
      return convexSuccess([
        {
          name: "studio",
          convexServer: {
            hosting: "managed",
            url: directories === 1 ? deployment : moved,
          },
        },
      ]);
    }
    if (request.url === `${deployment}/api/action` && path === "connectors:resolveGitAuthor") {
      return answer();
    }
    // A replay would otherwise look like an ordinary successful lookup.
    if (request.url === `${moved}/api/action` && path === "connectors:resolveGitAuthor") {
      return convexSuccess(resolved);
    }
    throw new Error(`Unexpected fake request to ${request.url}`);
  });

  const { result, maybeNext, requestsAfterFirst } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const jiveServer = yield* modules.jiveServer;
        if (warm) yield* jiveServer.listOrganizations(session);
        const reader = gitAuthorReader({
          jiveServer,
          session: {
            *currentUser() {
              snapshots += 1;
              return snapshots === 1 ? maybeBefore : maybeAfter;
            },
          },
        });
        const lookup = () => e.Effect.result(e.Effect.gen(() => reader.author({ selection: selected, session })));
        const result = yield* lookup();
        const requestsAfterFirst = requests.length;
        const maybeNext = lookupAgain ? e.Option.some(yield* lookup()) : e.Option.none();
        return { result, maybeNext, requestsAfterFirst };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );

  return { result, maybeNext, requestsAfterFirst, requests, snapshots };
}

test("uses only the selected connection and the organization-derived session", async () => {
  const { result, requests, snapshots } = await run(scenario);
  const expectedToken = await deriveOrgSessionToken(session.sessionToken, "studio");

  expect(result).toEqual(e.Result.succeed(e.Result.succeed({ ...selection, gitIdentity: author })));
  expect(snapshots).toBe(2);
  expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/action`]);
  expect(requests.map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    {
      path: "connectors:resolveGitAuthor",
      args: { owner: "Acme", connection: "forge:c2", sessionToken: expectedToken },
    },
  ]);
  for (const request of requests.filter(({ url }) => url.startsWith(deployment))) {
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("error");
    expect(request.maybeAuthorization).toEqual(e.Option.none());
    expect(request.body["format"]).toBe("convex_encoded_json");
    expect(request.text).not.toContain(session.sessionToken);
  }
});

test("two connections on the same organization resolve independently", async () => {
  const other = { ...selection, connectionId: "forge:c1" };
  const identity = { name: "Other Member", email: "other@example.org" };
  const { result, requests } = await run({
    ...scenario,
    selected: other,
    answer: () => convexSuccess({ ...resolved, connectionId: other.connectionId, author: identity }),
  });

  expect(result).toEqual(e.Result.succeed(e.Result.succeed({ ...other, gitIdentity: identity })));
  expect(
    requests
      .map(convexCall)
      .map(({ args }) => args["connection"])
      .slice(1),
  ).toEqual(["forge:c1"]);
});

test.each([
  { problem: "another connection", reply: { ...resolved, connectionId: "forge:c1" } },
  { problem: "another mount", reply: { ...resolved, mount: "other" } },
  { problem: "a normalized name", reply: { ...resolved, author: { ...author, name: " Member" } } },
  { problem: "a malformed result", reply: { status: "resolved" } },
  {
    problem: "unavailable email",
    reply: { status: "unavailable", code: "missing_email", missing: ["email"], reason: privateReason },
  },
  {
    problem: "contradictory missing fields",
    reply: { status: "unavailable", code: "missing_email", missing: ["name"], reason: privateReason },
  },
  { problem: "an explicit refusal", reply: { status: "refused", reason: privateReason } },
])("hands $problem to the bound validator without replay", async ({ reply }) => {
  const { result, requests } = await run({
    ...scenario,
    warm: true,
    answer: () => convexSuccess(reply),
  });

  const expected = prepared().read(reply);
  if (e.Result.isSuccess(expected)) throw new Error("Expected a bound validator failure");
  expect(result).toEqual(e.Result.succeed(e.Result.fail(expected.failure)));
  expect(JSON.stringify(result)).not.toContain("private provider detail");
  expect(requests.map(convexCall).map(({ path }) => path)).toEqual(["organizations:list", "connectors:resolveGitAuthor"]);
});

test.each([
  {
    problem: "a Convex refusal",
    answer: () => Response.json({ status: "error", errorMessage: privateReason }),
  },
  {
    problem: "an invalid Convex envelope",
    answer: () => Response.json({ unexpected: privateReason }),
  },
  {
    problem: "a transport failure",
    answer: (): Response => {
      throw new Error(privateReason);
    },
  },
])("does not refresh or replay after $problem at a cached deployment", async ({ answer }) => {
  const { result, requests, snapshots } = await run({ ...scenario, warm: true, answer });

  expect(result).toEqual(e.Result.succeed(e.Result.fail(prepared().failed)));
  expect(snapshots).toBe(2);
  expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/action`]);
  expect(JSON.stringify(result)).not.toContain("private provider detail");
  expect(JSON.stringify(result)).not.toContain(session.sessionToken);
});

test("rejects an off-mount selection before contacting either server", async () => {
  const { result, requests } = await run({
    ...scenario,
    selected: { ...selection, connectionId: "other:c2" },
  });

  expect(requests).toEqual([]);
  if (e.Result.isFailure(result)) throw new Error("Expected a local selection diagnosis");
  expect(e.Result.isFailure(result.success)).toBe(true);
});

test("rejects a missing personal sign-in before the directory lookup", async () => {
  const { result, requests } = await run({ ...scenario, maybeBefore: e.Option.none() });

  if (e.Result.isSuccess(result)) throw new Error("Expected a changed personal sign-in");
  expect(result.failure._tag).toBe("BadPreconditionsError");
  expect(requests).toEqual([]);
});

test("discards a successful reply when the personal sign-in changes", async () => {
  const { result, requests, snapshots } = await run({
    ...scenario,
    maybeAfter: e.Option.some({ ...session, sessionToken: "different-personal-session" }),
  });

  if (e.Result.isSuccess(result)) throw new Error("Expected a changed personal sign-in");
  expect(result.failure._tag).toBe("BadPreconditionsError");
  expect(snapshots).toBe(2);
  expect(requests.map(convexCall).map(({ path }) => path)).toEqual(["organizations:list", "connectors:resolveGitAuthor"]);
});

test("only a new lookup uses a refreshed deployment after a cached Convex refusal", async () => {
  const { result, maybeNext, requestsAfterFirst, requests, snapshots } = await run({
    ...scenario,
    warm: true,
    lookupAgain: true,
    answer: () => Response.json({ status: "error", errorMessage: privateReason }),
  });
  expect(result).toEqual(e.Result.succeed(e.Result.fail(prepared().failed)));
  expect(requestsAfterFirst).toBe(2);
  expect(maybeNext).toEqual(e.Option.some(e.Result.succeed(e.Result.succeed({ ...selection, gitIdentity: author }))));
  expect(snapshots).toBe(4);
  expect(requests.map(({ url }) => url)).toEqual([
    `${convexUrl}/api/query`,
    `${deployment}/api/action`,
    `${convexUrl}/api/query`,
    `${moved}/api/action`,
  ]);
});

test("a derived credential echoed in ignored result metadata still refuses the entire response", async () => {
  const token = await deriveOrgSessionToken(session.sessionToken, selection.organization);
  const { result, requests } = await run({
    ...scenario,
    warm: true,
    answer: () => convexSuccess({ ...resolved, extra: { diagnostic: token } }),
  });
  expect(result).toEqual(e.Result.succeed(e.Result.fail(prepared().failed)));
  expect(JSON.stringify(result)).not.toContain(token);
  expect(requests).toHaveLength(2);
});

test.each([
  { problem: "extra top-level field", reply: { ...resolved, extra: privateReason } },
  { problem: "extra nested field", reply: { ...resolved, author: { ...author, extra: privateReason } } },
])("rejects $problem and refreshes only on the next lookup", async ({ reply }) => {
  const { result, maybeNext, requestsAfterFirst, requests } = await run({
    ...scenario,
    warm: true,
    lookupAgain: true,
    answer: () => convexSuccess(reply),
  });
  expect(result).toEqual(e.Result.succeed(e.Result.fail(prepared().failed)));
  expect(requestsAfterFirst).toBe(2);
  expect(maybeNext).toEqual(e.Option.some(e.Result.succeed(e.Result.succeed({ ...selection, gitIdentity: author }))));
  expect(requests.map(({ url }) => url)).toEqual([
    `${convexUrl}/api/query`,
    `${deployment}/api/action`,
    `${convexUrl}/api/query`,
    `${moved}/api/action`,
  ]);
  expect(JSON.stringify(result)).not.toContain("private provider detail");
});

test.each([true, false])("a delayed retry cannot clear a newer directory, changed session=%s", async (differentSession) => {
  const current = differentSession ? { ...session, sessionToken: "other-personal-session" } : session;
  const latest = differentSession ? moved : "https://latest-org.convex.cloud";
  let directories = 0;
  let installCurrent: () => Promise<void> = async () => {
    throw new Error("Unexpected directory refresh");
  };
  const { requests, layer } = fakeServers(async (request) => {
    const { path } = convexCall(request);
    if (request.url === convexUrl + "/api/query" && path === "organizations:list") {
      directories += 1;
      const url = directories === 1 ? deployment : directories === 2 ? moved : latest;
      return convexSuccess([{ name: selection.organization, convexServer: { hosting: "managed", url } }]);
    }
    if (path === "connectors:discover") {
      if (request.url === moved + "/api/query") await installCurrent();
      return Response.json({ status: "error", errorMessage: "refused" });
    }
    if (path === "connectors:resolveGitAuthor" && request.url === latest + "/api/action") return convexSuccess(resolved);
    throw new Error("Unexpected fake request");
  });
  const identity = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const api = yield* modules.jiveServer;
        yield* api.listOrganizations(session);
        installCurrent = async () => {
          await e.Effect.runPromise(e.Effect.gen(() => api.listOrganizations(current)));
        };
        const refused = yield* e.Effect.result(
          e.Effect.gen(() => api.discoverOrganizationConnectors({ session, organization: selection.organization })),
        );
        expect(e.Result.isFailure(refused)).toBe(true);
        const reader = gitAuthorReader({
          jiveServer: api,
          session: {
            *currentUser() {
              return e.Option.some(current);
            },
          },
        });
        return yield* reader.author({ selection, session: current });
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(identity).toEqual(e.Result.succeed({ ...selection, gitIdentity: author }));
  expect(directories).toBe(3);
  expect(requests.map(({ url }) => url)).toEqual([
    convexUrl + "/api/query",
    deployment + "/api/query",
    convexUrl + "/api/query",
    moved + "/api/query",
    convexUrl + "/api/query",
    latest + "/api/action",
  ]);
});
