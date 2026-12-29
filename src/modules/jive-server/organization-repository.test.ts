import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { modules } from "@/modules";
import { convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";
import { type ChosenResource, type ConnectorGroups, type RepositoryChoices, type RequiredResource } from "./organization-repository";

const required = {
  name: "infrastructureRepository",
  provider: "git-host",
  type: "repository",
  label: "Infrastructure repository",
  chosen: false,
} satisfies RequiredResource;
const grant = { provider: required.provider, resourceType: required.type };
const account = { connectionId: "forge:account-7", enabled: [grant] };
const connector = {
  mount: "forge",
  resourceTypes: [grant.resourceType],
  connectHosts: ["app"],
  connect: { steps: [{ kind: "device-code" }] },
  connections: [account],
};
const groups = {
  canConnect: true,
  categories: [{ kind: grant.provider, connectors: [connector] }],
};
const instance = {
  name: "Acme/Infra",
  id: "opaque-id-45",
  defaultBranch: "main",
};
const recorded = {
  status: "recorded",
  repository: { owner: "Acme", name: "Infra" },
} as const;
const deployment = "https://fixture-org.convex.cloud";
const named = { sessionToken: "machine-session", name: "sample-org" };

/** What the servers answer; each test says what differs. */
interface Servers {
  readonly required: ReadonlyArray<RequiredResource>;
  readonly groups: typeof ConnectorGroups.Encoded;
  /** What each connection lists. */
  readonly choices: (connection: string) => typeof RepositoryChoices.Encoded;
  readonly record: typeof ChosenResource.Encoded;
  readonly url: string;
  readonly hosting: "selfHosted" | "managed";
  readonly role: "owner" | "member";
  readonly groupResponse: (authenticated: boolean, groups: typeof ConnectorGroups.Encoded) => Response;
  readonly access: () => Readonly<Record<string, string | number>>;
  readonly failingCall: string;
}
const listed = { status: "listed", repositories: [instance] } as const;
const SERVERS: Servers = {
  required: [required],
  groups,
  choices: () => listed,
  record: recorded,
  url: deployment,
  hosting: "managed",
  role: "owner",
  groupResponse: (_authenticated, value) => convexSuccess(value),
  access: () => ({
    token: "organization-token",
    expiresAt: Date.now() + 600_000,
  }),
  failingCall: "none",
};
const decodeCall = e.Schema.decodeUnknownSync(
  e.Schema.Struct({
    path: e.Schema.String,
    args: e.Schema.Record(e.Schema.String, e.Schema.String),
  }),
);
const last = <A>(values: ReadonlyArray<A>): A => e.Option.getOrThrow(e.Array.last(values));

async function choose(servers: Servers) {
  const calls: Array<{
    readonly url: string;
    readonly path: string;
    readonly args: Readonly<Record<string, string>>;
    readonly maybeAuthorization: e.Option.Option<string>;
  }> = [];
  const { layer } = fakeServers(({ url, body, maybeAuthorization, redirect }) => {
    const { path, args } = decodeCall(body);
    calls.push({ url, path, args, maybeAuthorization });
    expect(redirect).toBe("error");
    if (path === servers.failingCall)
      return Response.json({
        status: "error",
        errorMessage: "Access denied",
      });
    switch (path) {
      case "organizations:requiredResources":
        return convexSuccess(servers.required);
      case "organizations:list":
        return convexSuccess([
          {
            name: named.name,
            convexServer: { hosting: servers.hosting, url: servers.url },
            codeRepositories: [],
          },
        ]);
      case "organizationMemberships:list":
        return convexSuccess({ role: servers.role, users: [] });
      case "connectors:groups":
        return servers.groupResponse(
          e.Option.exists(e.Record.get(args, "sessionToken"), (token) => token.startsWith("jive_org_")),
          servers.groups,
        );
      case "connectors:repositoryChoices":
        return convexSuccess(servers.choices(e.Option.getOrThrow(e.Record.get(args, "connection"))));
      case "organizations:chooseRequiredResource":
        return convexSuccess(servers.record);
      default:
        throw new Error(`Unexpected call ${path}`);
    }
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).chooseOrganizationRepository({
          session: { sessionToken: named.sessionToken, expiresAt: 12345 },
          name: named.name,
          repository: { owner: "acme", name: "infra" },
        });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
    ),
  );
  return { calls, result };
}

test("only an eligible connection sees the scoped token and Jive records the instance ID it listed", async () => {
  const other = { ...account, connectionId: "forge:other" };
  const { calls, result } = await choose({
    ...SERVERS,
    groups: {
      ...groups,
      categories: [
        { kind: "other-provider", connectors: [connector] },
        {
          kind: "git-host",
          connectors: [
            { ...connector, resourceTypes: [] },
            {
              ...connector,
              connections: [other, { connectionId: "forge:disabled", enabled: [] }, { ...account, connectionId: "another:account-7" }, account],
            },
          ],
        },
      ],
    },
    choices: (connection) =>
      connection === other.connectionId
        ? {
            status: "listed",
            repositories: [
              { ...instance, name: "DifferentOwner/Infra" },
              { ...instance, name: "Acme/Infrastructure" },
            ],
          }
        : listed,
  });
  const expectedOrgToken = await deriveOrgSessionToken(named.sessionToken, named.name);
  expect(result).toEqual(e.Result.succeed({ ...recorded, remaining: e.Option.none() }));
  expect(calls).toEqual([
    {
      url: convexUrl + "/api/query",
      path: "organizations:requiredResources",
      args: named,
      maybeAuthorization: e.Option.none(),
    },
    {
      url: convexUrl + "/api/query",
      path: "organizations:list",
      args: { sessionToken: named.sessionToken },
      maybeAuthorization: e.Option.none(),
    },
    {
      url: deployment + "/api/query",
      path: "connectors:groups",
      args: { sessionToken: expectedOrgToken },
      maybeAuthorization: e.Option.none(),
    },
    ...[other, account].map(({ connectionId }) => ({
      url: deployment + "/api/action",
      path: "connectors:repositoryChoices",
      maybeAuthorization: e.Option.none(),
      args: {
        resource: required.name,
        connection: connectionId,
        sessionToken: expectedOrgToken,
      },
    })),
    {
      url: convexUrl + "/api/action",
      path: "organizations:chooseRequiredResource",
      maybeAuthorization: e.Option.none(),
      args: {
        ...named,
        resource: required.name,
        connection: account.connectionId,
        instance: instance.id,
      },
    },
  ]);
});

test.each([
  { label: "no connector", connectors: [] },
  { label: "no connection", connectors: [{ ...connector, connections: [] }] },
  {
    label: "another resource type",
    connectors: [{ ...connector, resourceTypes: ["organization"] }],
  },
  {
    label: "no repository grant",
    connectors: [
      {
        ...connector,
        connections: [{ ...account, enabled: [{ ...grant, resourceType: "organization" }] }],
      },
    ],
  },
  {
    label: "an extension-only connector",
    connectors: [{ ...connector, connectHosts: ["extension"] }],
  },
])("$label leaves the choice to the owner", async ({ connectors }) => {
  const { calls, result } = await choose({
    ...SERVERS,
    groups: {
      canConnect: true,
      categories: [{ kind: "git-host", connectors }],
    },
  });
  expect(result).toEqual(
    e.Result.succeed({
      status: "needsChoice",
      reason: expect.stringContaining("No git host connection"),
    }),
  );
  expect(last(calls).path).toBe("connectors:groups");
});

test.each([
  {
    label: "no matching full name",
    repositories: [{ ...instance, name: "Infra" }],
    reason: "No eligible connection lists",
  },
  {
    label: "two matching instances",
    repositories: [instance, { ...instance, id: "other-id" }],
    reason: "More than one",
  },
])("$label leaves the choice unrecorded", async ({ repositories, reason }) => {
  const { result, calls } = await choose({
    ...SERVERS,
    choices: () => ({ status: "listed", repositories }),
  });
  expect(result).toEqual(
    e.Result.succeed({
      status: "needsChoice",
      reason: expect.stringContaining(reason),
    }),
  );
  expect(last(calls).path).toBe("connectors:repositoryChoices");
});

test("a match on two connections is ambiguous even when they return the same repository ID", async () => {
  const second = {
    ...connector,
    mount: "second",
    connections: [{ ...account, connectionId: "second:account" }],
  };
  const { result, calls } = await choose({
    ...SERVERS,
    groups: {
      canConnect: true,
      categories: [{ kind: "git-host", connectors: [connector, second] }],
    },
  });
  expect(result).toEqual(
    e.Result.succeed({
      status: "needsChoice",
      reason: expect.stringContaining("More than one"),
    }),
  );
  expect(last(calls).path).toBe("connectors:repositoryChoices");
});

test("a listing refusal on another connection keeps a partial search from recording a match", async () => {
  const second = { ...account, connectionId: "forge:second" };
  const { result, calls } = await choose({
    ...SERVERS,
    groups: {
      canConnect: true,
      categories: [
        {
          kind: "git-host",
          connectors: [{ ...connector, connections: [account, second] }],
        },
      ],
    },
    choices: (connection) => (connection === second.connectionId ? { status: "refused", reason: "Reconnect the account." } : listed),
  });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ reason: "Reconnect the account." })));
  expect(last(calls).path).toBe("connectors:repositoryChoices");
});

test.each([
  {
    label: "the default branch changed",
    reason: "That repository's default branch must be main.",
  },
  {
    label: "another organization holds it",
    reason: "That repository is already registered.",
  },
])("$label surfaces the server's refusal", async ({ reason }) => {
  const { result } = await choose({
    ...SERVERS,
    record: { status: "refused", reason },
  });
  expect(result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        call: "organizations:chooseRequiredResource",
        reason,
      }),
    ),
  );
});

test("an owner check failure stops before listing and a failed record is never reported as success", async () => {
  const denied = await choose({
    ...SERVERS,
    groups: { ...groups, canConnect: false },
  });
  expect(denied.result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:groups" })));
  expect(last(denied.calls).path).toBe("connectors:groups");
  const failed = await choose({
    ...SERVERS,
    failingCall: "organizations:chooseRequiredResource",
  });
  expect(failed.result).toEqual(e.Result.fail(expect.objectContaining({ reason: "Access denied" })));
});

test.each([
  { url: "https://example.invalid" },
  { url: "https://fixture-org.convex.cloud.example.invalid" },
  { url: "https://fixture-org.convex.cloud@other.convex.cloud" },
  { url: deployment, hosting: "selfHosted" as const },
])("only a directory entry for a managed tenant origin can receive a token (%j)", async (target) => {
  const { result, calls } = await choose({ ...SERVERS, ...target });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizations:list" })));
  expect(last(calls).path).toBe("organizations:list");
});

// Captured from an empty loopback Convex backend, with and without production error redaction.
const noProvider = {
  code: "NoAuthProvider",
  message: "No auth provider found matching the given token",
};
const noProvidersConfigured = {
  ...noProvider,
  message: noProvider.message + " (no providers configured). Check convex/auth.config.ts.",
};
const missingPath = {
  code: "FunctionPathNotFound",
  message: "Could not find public function for 'connectors:groups'.",
};
const serverError = "[Request ID: bdaccbbea0952e10] Server Error";
const missingQuery = {
  status: "error",
  errorMessage: `${serverError}\n${missingPath.message}\n`,
};
const pending = {
  status: "needsChoice",
  reason: expect.stringContaining("after server setup"),
} as const;

test.each([
  { auth: noProvidersConfigured, status: 200, body: missingQuery },
  { auth: noProvider, status: 404, body: missingPath },
])("a missing connector query on a new organization leaves the owner an app choice ($status)", async ({ auth, status, body }) => {
  const { result, calls } = await choose({
    ...SERVERS,
    groupResponse: (authenticated) => (authenticated ? Response.json(auth, { status: 401 }) : Response.json(body, { status })),
  });
  const expectedOrgToken = await deriveOrgSessionToken(named.sessionToken, named.name);
  expect(result).toEqual(e.Result.succeed(pending));
  expect(calls.slice(2)).toEqual([
    {
      url: deployment + "/api/query",
      path: "connectors:groups",
      args: { sessionToken: expectedOrgToken },
      maybeAuthorization: e.Option.none(),
    },
    {
      url: deployment + "/api/query",
      path: "connectors:groups",
      args: {},
      maybeAuthorization: e.Option.none(),
    },
    {
      url: convexUrl + "/api/query",
      path: "organizationMemberships:list",
      args: named,
      maybeAuthorization: e.Option.none(),
    },
  ]);
});

test("a missing query after successful authentication still requires the owner's role on core", async () => {
  const groupResponse = () => Response.json(missingPath, { status: 404 });
  expect((await choose({ ...SERVERS, groupResponse })).result).toEqual(e.Result.succeed(pending));
  const { result, calls } = await choose({
    ...SERVERS,
    groupResponse,
    role: "member",
  });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "organizationMemberships:list" })));
  expect(calls).toHaveLength(4);
});

test.each([
  {
    label: "a redacted server error",
    status: 200,
    body: { status: "error", errorMessage: serverError },
  },
  {
    label: "an application refusal quoting the missing query",
    status: 200,
    body: { ...missingQuery, errorData: "Access denied" },
  },
  {
    label: "a different missing function",
    status: 404,
    body: {
      ...missingPath,
      message: "Could not find public function for 'other:groups'.",
    },
  },
  { label: "a redirect", status: 307, body: missingPath },
  { label: "a malformed reply", status: 200, body: {} },
  {
    label: "a deployed query",
    status: 200,
    body: { status: "success", value: groups },
  },
])("a provider mismatch followed by $label preserves the authentication failure", async ({ status, body }) => {
  const { result, calls } = await choose({
    ...SERVERS,
    groupResponse: (authenticated) => (authenticated ? Response.json(noProvider, { status: 401 }) : Response.json(body, { status })),
  });
  expect(result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        call: "connectors:groups",
        reason: expect.stringContaining("HTTP 401"),
      }),
    ),
  );
  expect(last(calls).maybeAuthorization).toEqual(e.Option.none());
  expect(calls).toHaveLength(4);
});

test.each([
  { status: 403, body: noProvider },
  {
    status: 401,
    body: { code: "InvalidAuthHeader", message: noProvider.message },
  },
  {
    status: 401,
    body: {
      ...noProvider,
      message: "The configured provider rejected this audience.",
    },
  },
  {
    status: 200,
    body: {
      status: "error",
      errorData: missingPath.message,
      errorMessage: "Access denied",
    },
  },
  { status: 500, body: { status: "success", value: groups } },
])("a real connector failure is never retried anonymously or accepted (%j)", async ({ status, body }) => {
  const { result, calls } = await choose({
    ...SERVERS,
    groupResponse: () => Response.json(body, { status }),
  });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ call: "connectors:groups" })));
  expect(calls).toHaveLength(3);
});

test("a lost anonymous check never becomes a deferred choice", async () => {
  const { result } = await choose({
    ...SERVERS,
    groupResponse: (authenticated) => {
      if (authenticated) return Response.json(noProvider, { status: 401 });
      throw new TypeError("Connection lost");
    },
  });
  expect(result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        _tag: "JiveServerUnreachable",
        call: "connectors:groups",
      }),
    ),
  );
});

test("reflected credentials stay out of refusals", async () => {
  const expectedOrgToken = await deriveOrgSessionToken(named.sessionToken, named.name);
  const tenant = await choose({
    ...SERVERS,
    choices: () => ({
      status: "refused",
      reason: `Rejected ${expectedOrgToken}`,
    }),
  });
  expect(tenant.result).toEqual(
    e.Result.fail(
      expect.objectContaining({
        reason: "The server returned a credential in its reply.",
      }),
    ),
  );
  const core = await choose({
    ...SERVERS,
    record: { status: "refused", reason: `Rejected ${named.sessionToken}` },
  });
  expect(JSON.stringify(core.result)).not.toContain(named.sessionToken);
});

test("the flag satisfies only the infrastructure repository when other generic resources are pending", async () => {
  const other = { ...required, name: "sourceMirror", label: "Source mirror" };
  const { result, calls } = await choose({
    ...SERVERS,
    required: [other, required],
  });
  expect(result).toEqual(
    e.Result.succeed({
      ...recorded,
      remaining: e.Option.some(["Source mirror"]),
    }),
  );
  expect(last(calls).args).toMatchObject({ resource: required.name });
});

test.each([
  { label: "no required resources", resources: [], status: "satisfied" },
  {
    label: "already chosen",
    resources: [{ ...required, chosen: true }],
    status: "satisfied",
  },
  {
    label: "a different repository requirement",
    resources: [{ ...required, name: "otherRepository" }],
    status: "needsChoice",
  },
  {
    label: "a different provider for this name",
    resources: [{ ...required, provider: "another-provider" }],
    status: "needsChoice",
  },
])("$label queries requirements without binding the flag to another resource", async ({ resources, status }) => {
  const { result, calls } = await choose({ ...SERVERS, required: resources });
  expect(result).toEqual(e.Result.succeed(expect.objectContaining({ status })));
  expect(calls).toHaveLength(1);
});
