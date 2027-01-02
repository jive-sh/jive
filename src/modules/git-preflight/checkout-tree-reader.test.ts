import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import type { Session } from "@/modules/jive-server/interface";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { checkoutTreeReader } from "./checkout-tree-reader";
import type { IGitSetupReader } from "./interface";
import { gitSetupReader } from "./setup-reader";

const session = { sessionToken: "private-personal-session", expiresAt: 100 };
const deployment = "https://studio-org.convex.cloud";
const moved = "https://replacement-org.convex.cloud";
const action = "connectors:readRepositorySubmodules";
const tip = "a".repeat(40);
const pin = "b".repeat(40);
const connection = {
  status: "active",
  source: "binding",
  mount: "work",
  connectionId: "work:c1",
  ref: "github.team",
} as const;
const echo = {
  source: "explicit",
  mount: "work",
  connectionId: "work:c1",
  ref: "github.team",
  connector: "github",
  id: "team",
};
const child = {
  path: "packages/two words",
  repository: "Other/child",
  commit: pin,
};
const complete = {
  status: "complete",
  connection: echo,
  commit: tip,
  submodules: [child],
};

type Input = Parameters<IGitSetupReader["checkoutTree"]>[0];

const input: Input = {
  repo: new RepoIdentifier("Acme", "widget"),
  organization: "studio",
  session,
  connection,
  maybeCommit: e.Option.none(),
};

interface Scenario {
  readonly request: Input;
  readonly maybeBefore: e.Option.Option<Session>;
  readonly maybeAfter: e.Option.Option<Session>;
  readonly answer: () => Response;
  readonly warm: boolean;
}

const defaults: Scenario = {
  request: input,
  maybeBefore: e.Option.some(session),
  maybeAfter: e.Option.some({ ...session, expiresAt: 200 }),
  answer: () => convexSuccess(complete),
  warm: false,
};

async function run(scenario: Scenario, again = false) {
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
    if (request.url === `${deployment}/api/action` && path === action) {
      return scenario.answer();
    }
    if (request.url === `${moved}/api/action` && path === action) {
      return convexSuccess(complete);
    }
    throw new Error("Unexpected fake request");
  });

  const { result, maybeNext, requestsAfterFirst } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const jiveServer = yield* modules.jiveServer;
        if (scenario.warm) yield* jiveServer.listOrganizations(session);
        const reader = checkoutTreeReader({
          jiveServer,
          session: {
            *currentUser() {
              snapshots += 1;
              return snapshots === 1 ? scenario.maybeBefore : scenario.maybeAfter;
            },
          },
        });
        const read = () => e.Effect.result(e.Effect.gen(() => reader.checkoutTree(scenario.request)));
        const result = yield* read();
        const requestsAfterFirst = requests.length;
        const maybeNext = again ? e.Option.some(yield* read()) : e.Option.none();
        return { result, maybeNext, requestsAfterFirst };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  return { result, maybeNext, requestsAfterFirst, requests, snapshots };
}

test("reads the exact selected connection once, with optional commit", async () => {
  for (const maybeCommit of [e.Option.none<string>(), e.Option.some(tip)]) {
    const { result, requests, snapshots } = await run({
      ...defaults,
      request: { ...input, maybeCommit },
    });
    expect(snapshots).toBe(2);
    expect(result).toEqual(
      e.Result.succeed({
        repo: input.repo,
        organization: "studio",
        complete: true,
        commit: tip,
        gitlinks: [
          {
            path: child.path,
            repo: new RepoIdentifier("Other", "child"),
            commit: pin,
          },
        ],
      }),
    );
    const token = await deriveOrgSessionToken(session.sessionToken, "studio");
    expect(requests.map(convexCall)).toEqual([
      { path: "organizations:list", args: { sessionToken: session.sessionToken } },
      {
        path: action,
        args: {
          repository: "Acme/widget",
          connector: "work:c1",
          sessionToken: token,
          ...(e.Option.isSome(maybeCommit) ? { commit: maybeCommit.value } : {}),
        },
      },
    ]);
    expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/action`]);
    expect(requests.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([e.Option.none(), e.Option.none()]);
  }
});

test("an empty complete tree is valid", async () => {
  const { result } = await run({
    ...defaults,
    answer: () => convexSuccess({ ...complete, submodules: [] }),
  });
  expect(result).toEqual(
    e.Result.succeed({
      repo: input.repo,
      organization: "studio",
      complete: true,
      commit: tip,
      gitlinks: [],
    }),
  );
});

test("rejects changed or absent personal sessions", async () => {
  for (const maybeOther of [e.Option.none<Session>(), e.Option.some({ ...session, sessionToken: "replacement" })]) {
    const before = await run({ ...defaults, maybeBefore: maybeOther });
    expect(before.requests).toHaveLength(0);
    expect(e.Result.isFailure(before.result)).toBe(true);

    const after = await run({ ...defaults, maybeAfter: maybeOther });
    expect(after.requests).toHaveLength(2);
    expect(after.snapshots).toBe(2);
    expect(e.Result.isFailure(after.result)).toBe(true);
  }
});

test("rejects invalid selection and pins before transport", async () => {
  for (const request of [
    { ...input, connection: { ...connection, connectionId: "other:c1" } },
    { ...input, maybeCommit: e.Option.some("main") },
    { ...input, maybeCommit: e.Option.some("0".repeat(40)) },
  ]) {
    const { result, requests } = await run({ ...defaults, request });
    expect(e.Result.isFailure(result)).toBe(true);
    expect(requests).toHaveLength(0);
  }
});

test("rejects incomplete, mismatched and credential-bearing replies", async () => {
  const reason = "private provider detail";
  for (const answer of [
    { status: "missing", connection: echo },
    { status: "refused", reason },
    { status: "incomplete", connection: echo, reason },
    { ...complete, connection: { ...echo, source: "default" } },
    { ...complete, connection: { ...echo, connectionId: "work:c2" } },
    { ...complete, connection: { ...echo, ref: "github.other" } },
    { ...complete, commit: pin },
    { ...complete, token: reason },
    { ...complete, submodules: [child, { ...child, path: "../other" }] },
    { ...complete, submodules: [child, { ...child, path: child.path + "/x" }] },
    { ...complete, submodules: [{ ...child, extra: reason }] },
    { status: "answered", connection: echo, result: complete },
  ]) {
    const { result, requests } = await run({
      ...defaults,
      request: { ...input, maybeCommit: e.Option.some(tip) },
      answer: () => convexSuccess(answer),
    });
    expect(e.Result.isFailure(result)).toBe(true);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(reason);
    expect(JSON.stringify(result)).not.toContain(session.sessionToken);
  }
});

test("a cached refusal cannot replay at a moved deployment", async () => {
  const { result, requests, snapshots } = await run({
    ...defaults,
    warm: true,
    answer: () =>
      Response.json({
        status: "error",
        errorMessage: "private refusal",
      }),
  });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(snapshots).toBe(2);
  expect(requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/action`]);
  expect(JSON.stringify(result)).not.toContain("private refusal");
});

test("a request for approval stops before a second action and hides the challenge", async () => {
  const challenge = {
    status: "two_factor_required",
    connection: echo,
    challengeId: "private-challenge",
    challengeNonce: "private-nonce",
    actor: "human",
    argsHash: "private-hash",
    reason: "private reason",
    provider: "git-host",
    resourceType: "repository",
    connectorMount: connection.mount,
    instance: "Acme/widget",
    permission: "read",
    functionName: "submodules",
    actionLabel: "Read",
    resourceTypeLabel: "Repository",
    targetLabel: "Acme/widget",
    changeSummary: "Read tree",
    expiresAt: 300,
  };
  const { result, requests } = await run({ ...defaults, answer: () => convexSuccess(challenge) });
  if (e.Result.isSuccess(result)) throw new Error("Expected a request for approval");
  expect(result.failure.cause).toContain("requires approval");
  expect(JSON.stringify(result)).not.toContain("private");
  expect(requests.map(convexCall).map(({ path }) => path)).toEqual(["organizations:list", action]);
});

test("a derived token echoed in a submodule path is never returned", async () => {
  const token = await deriveOrgSessionToken(session.sessionToken, input.organization);
  const { result, requests } = await run({
    ...defaults,
    answer: () => convexSuccess({ ...complete, submodules: [{ ...child, path: "packages/" + token }] }),
  });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(token);
  expect(requests).toHaveLength(2);
});

test("a sign-in change takes precedence over a transport failure", async () => {
  const { result, requests, snapshots } = await run({
    ...defaults,
    maybeAfter: e.Option.none(),
    answer: () => {
      throw new Error("private transport failure");
    },
  });
  if (e.Result.isSuccess(result)) throw new Error("Expected a changed sign-in");
  expect(result.failure.cause).toContain("personal sign-in");
  expect(JSON.stringify(result)).not.toContain("private transport failure");
  expect(snapshots).toBe(2);
  expect(requests).toHaveLength(2);
});

test.each([
  { problem: "refused request", answer: () => Response.json({ status: "error", errorMessage: "private refusal" }) },
  { problem: "wrong revision", answer: () => convexSuccess({ ...complete, commit: pin }) },
  { problem: "unexpected field", answer: () => convexSuccess({ ...complete, extra: "private detail" }) },
])("only a new request refreshes the deployment after $problem", async ({ answer }) => {
  const { result, requestsAfterFirst, maybeNext, requests, snapshots } = await run(
    {
      ...defaults,
      warm: true,
      request: { ...input, maybeCommit: e.Option.some(tip) },
      answer,
    },
    true,
  );
  expect(e.Result.isFailure(result)).toBe(true);
  expect(requestsAfterFirst).toBe(2);
  expect(e.Result.isSuccess(e.Option.getOrThrow(maybeNext))).toBe(true);
  expect(snapshots).toBe(4);
  expect(requests.map(({ url }) => url)).toEqual([
    `${convexUrl}/api/query`,
    `${deployment}/api/action`,
    `${convexUrl}/api/query`,
    `${moved}/api/action`,
  ]);
});

test("author selection never overrides the repository's independent read connection", async () => {
  const organization = input.organization;
  const repo = input.repo;
  const author = { name: "Alex Example", email: "alex@example.org" };
  const selection = { repo, organization, mount: "forge", connectionId: "forge:c2" };
  const { requests, layer } = fakeServers((request) => {
    const { path } = convexCall(request);
    if (request.url === convexUrl + "/api/query" && path === "organizations:list") {
      return convexSuccess([{ name: organization, convexServer: { hosting: "managed", url: deployment } }]);
    }
    if (request.url === deployment + "/api/query" && path === "connectors:resolveRepositoryReadConnection") return convexSuccess(connection);
    if (request.url === deployment + "/api/action" && path === action) return convexSuccess(complete);
    if (request.url === deployment + "/api/action" && path === "connectors:resolveGitAuthor") {
      return convexSuccess({ status: "resolved", mount: selection.mount, connectionId: selection.connectionId, author });
    }
    throw new Error("Unexpected request");
  });
  let snapshots = 0;
  const { tree, identity } = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const reader = gitSetupReader({
          jiveServer: yield* modules.jiveServer,
          session: {
            *currentUser() {
              snapshots += 1;
              return e.Option.some(session);
            },
          },
        });
        const selected = yield* reader.resolveRepositoryReadConnection({ repo, organization, session });
        if (selected.status !== "active") throw new Error("Expected a repository connection");
        const tree = yield* reader.checkoutTree({ ...input, connection: selected, maybeCommit: e.Option.some(tip) });
        const identity = yield* reader.author({ selection, session });
        return { tree, identity };
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(tree.commit).toBe(tip);
  expect(tree.gitlinks).toEqual([{ path: child.path, repo: new RepoIdentifier("Other", "child"), commit: pin }]);
  expect(identity).toEqual(e.Result.succeed({ ...selection, gitIdentity: author }));
  expect(snapshots).toBe(6);
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, organization);
  expect(requests.map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    { path: "connectors:resolveRepositoryReadConnection", args: { repository: "Acme/widget", sessionToken } },
    { path: action, args: { repository: "Acme/widget", connector: connection.connectionId, commit: tip, sessionToken } },
    { path: "connectors:resolveGitAuthor", args: { owner: "Acme", connection: selection.connectionId, sessionToken } },
  ]);
  for (const request of requests.slice(1)) {
    expect(request.text).not.toContain(session.sessionToken);
    expect(request.redirect).toBe("error");
    expect(request.maybeAuthorization).toEqual(e.Option.none());
  }
});
