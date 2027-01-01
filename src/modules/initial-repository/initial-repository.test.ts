import { expect, test } from "bun:test";
import * as e from "effect";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import type { DiscoveredCatalog, SerializedOperation, SerializedResourceType } from "@/modules/jive-server/organization-connectors";
import { SessionImpl } from "@/modules/session/impl";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { InitialRepositoryImpl } from "./impl";
import { Committed, type InitialCommitAnswer, Preparation } from "./interface";

const organization = "dance-studio";
const repo = new RepoIdentifier("Acme", "Studio");
const organizationUuid = "00000000-0000-4000-8000-000000000001";
const target = { repo, organization, organizationUuid, visibility: "private", defaultBranch: "release" } as const;
const pin = { immutableId: "125", ownerImmutableId: "426" };
const commit = "a".repeat(40);
const fresh = { ...target, _tag: "New" } as const;
const pinned = { ...target, ...pin, _tag: "Pinned" } as const;
const committed = { ...target, ...pin, commit, _tag: "Committed" } as const;
const repository = {
  ...pin,
  id: "acme/studio",
  organization: repo.org,
  name: repo.repo,
  visibility: target.visibility,
  defaultBranch: target.defaultBranch,
  url: "https://github.com/Acme/Studio",
};
const initial = { ...repository, initialDefaultBranch: "main" };
const withoutOwner = e.Record.remove(initial, "ownerImmutableId");
const awaiting = { status: "awaitingInitialCommit", repository: initial } satisfies typeof InitialCommitAnswer.Encoded;
const ready = {
  status: "ready",
  resource: { ...repository, protected: true, requireSignedCommits: true },
  commit,
} satisfies typeof InitialCommitAnswer.Encoded;
const { resource } = ready;
const connection = { ref: "github.work", connector: "github", mount: "forge", id: "work", connectionId: "forge:123" };
const provider = "git-host";
const field = { fieldType: { type: "string" }, optional: false };
const optional = { ...field, optional: true };
const shared = {
  visibility: { fieldType: { type: "union", value: ["private", "public"].map((value) => ({ type: "literal", value })) }, optional: false },
  defaultBranch: field,
  requireSignedCommits: { fieldType: { type: "boolean" }, optional: true },
};
const variant = (status: string, fields: Readonly<Record<string, unknown>>) => ({
  type: "object",
  value: { status: { fieldType: { type: "literal", value: status }, optional: false }, ...fields },
});
const repositoryFields = {
  id: field,
  immutableId: field,
  ownerImmutableId: field,
  organization: field,
  name: field,
  visibility: shared.visibility,
  defaultBranch: field,
  url: field,
};
const initialField = { fieldType: { type: "object", value: { ...repositoryFields, initialDefaultBranch: field } }, optional: false };
const booleanField = { fieldType: { type: "boolean" }, optional: false };
const readyField = {
  fieldType: { type: "object", value: { ...repositoryFields, protected: booleanField, requireSignedCommits: shared.requireSignedCommits } },
  optional: false,
};
const outcomes = [
  variant("ready", { resource: readyField, commit: field }),
  variant("incompleteProtection", { repository: initialField, protected: booleanField, requireSignedCommits: booleanField, reason: field }),
];
const prepare = {
  name: "prepareInitialRepository",
  requires: "provision",
  authorizeAt: "createdIn",
  args: { ...shared, expectedRepositoryImmutableId: optional, expectedOwnerImmutableId: optional, expectedCommit: optional },
  returns: {
    type: "union",
    value: [
      ...outcomes,
      variant("awaitingInitialCommit", { repository: initialField }),
      variant("inProgress", { retryAfterSeconds: { fieldType: { type: "number" }, optional: false } }),
    ],
  },
  idArguments: [],
} as const;
const unscoped = { name: prepare.name, requires: prepare.requires, args: prepare.args, returns: prepare.returns, idArguments: [] };
const complete = {
  ...prepare,
  name: "completeInitialCommit",
  returns: { type: "union", value: [...outcomes, variant("missing", {})] },
  args: { ...shared, repositoryImmutableId: field, ownerImmutableId: field, commit: field },
} as const;

const commonNames = { id: "id", visibility: "visibility", defaultBranch: "default-branch", requireSignedCommits: "require-signed-commits" };
const generated = {
  name: "repository",
  actions: {
    prepareInitialRepository: {
      name: "prepare-initial-repository",
      args: {
        ...commonNames,
        expectedRepositoryImmutableId: "expected-repository-immutable-id",
        expectedOwnerImmutableId: "expected-owner-immutable-id",
        expectedCommit: "expected-commit",
      },
    },
    completeInitialCommit: {
      name: "complete-initial-commit",
      args: { ...commonNames, repositoryImmutableId: "repository-immutable-id", ownerImmutableId: "owner-immutable-id", commit: "commit" },
    },
  },
};

function catalog(operations: ReadonlyArray<typeof SerializedOperation.Encoded>, names: Pick<SerializedResourceType, "cli"> = {}) {
  return {
    status: "discovered",
    organization,
    canManage: false,
    defaults: { [provider]: { ...connection, provider, source: "configured" } },
    bindings: [],
    connectors: [
      {
        connector: connection.connector,
        mount: connection.mount,
        name: "GitHub",
        schemaAvailable: true,
        connect: { steps: [], inputs: [] },
        connections: [
          { ...connection, account: { id: "7", name: "work" }, expiresAt: 10_000_000_000_000, enabled: [{ provider, resourceType: "repository" }] },
        ],
        providers: [
          {
            provider,
            resourceTypes: [
              {
                name: "repository",
                ...names,
                module: "repositories",
                label: "Repositories",
                description: "Git repositories",
                permissions: ["read", "provision", "administer", "write-source"],
                requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
                spec: {},
                parent: {},
                resource: {},
                changes: {},
                operations,
              },
            ],
          },
        ],
      },
    ],
  } satisfies typeof DiscoveredCatalog.Encoded;
}

const session = { sessionToken: "personal-session", expiresAt: 12345 };
const answered = (result: unknown) => convexSuccess({ status: "answered", connection: { ...connection, source: "explicit" }, result });
const defaults = {
  user: "current",
  route: organization,
  discovery: catalog([prepare, complete]),
  answer: (): Response => answered(awaiting),
};

type Call = { readonly action: "prepare"; readonly input: typeof Preparation.Type } | { readonly action: "complete"; readonly input: typeof Committed.Type };

async function invoke(call: Call, fixture = defaults) {
  const owners: Array<string> = [];
  let reads = 0;
  let writes = 0;
  const { requests, layer } = fakeServers((request) => {
    const { path } = convexCall(request);
    if (path === "organizations:list") {
      // A replay after a write would receive a different deployment.
      const url = writes === 0 ? "https://studio.convex.cloud" : "https://moved.convex.cloud";
      return convexSuccess([{ name: organization, uuid: organizationUuid, convexServer: { hosting: "managed", url } }]);
    }
    if (path === "connectors:discover") return convexSuccess(fixture.discovery);
    if (path === "connectors:on") {
      writes++;
      return fixture.answer();
    }
    return Response.error();
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const host = yield* modules.initialRepository;
        return call.action === "prepare" ? yield* host.prepareInitialRepository(call.input, session) : yield* host.completeInitialCommit(call.input, session);
      }),
      e.Effect.result,
      e.Effect.provide(
        e.pipe(
          InitialRepositoryImpl.Layer,
          e.Layer.provide(
            DaemonClientImpl.mockLayer({
              *resolveGitHostOrganization(owner) {
                owners.push(owner);
                if (fixture.route === "ambiguous") return yield* new DaemonRefused({ message: "Two organizations declare this owner." });
                return fixture.route;
              },
            }),
          ),
          e.Layer.provide(
            SessionImpl.mockLayer({
              *currentUser() {
                reads++;
                if (fixture.user === "absent") return e.Option.none();
                if (fixture.user === "replaced") return e.Option.some({ ...session, sessionToken: "replacement" });
                if (fixture.user === "changed" && reads > 1) return e.Option.some({ ...session, sessionToken: "replacement" });
                return e.Option.some(session);
              },
            }),
          ),
          e.Layer.provide(JiveServerImpl.Layer),
          e.Layer.provide(layer),
        ),
      ),
    ),
  );
  const actions = requests.filter((request) => convexCall(request).path === "connectors:on");
  return { result, owners, actions, requests };
}

const start = { action: "prepare", input: fresh } as const;
const resume = { action: "prepare", input: committed } as const;
const finish = { action: "complete", input: committed } as const;

test("a different session at provider entry cannot prepare or complete a repository", async () => {
  for (const call of [start, resume, finish]) {
    const { result, requests, owners } = await invoke(call, { ...defaults, user: "replaced" });
    expect(e.Result.isFailure(result)).toBe(true);
    expect(requests).toHaveLength(0);
    expect(owners).toHaveLength(0);
  }
});

test("a reused organization name with another UUID never receives the write", async () => {
  const input = { ...committed, organizationUuid: "00000000-0000-4000-8000-000000000002" };
  const { result, actions } = await invoke({ action: "complete", input });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(actions).toHaveLength(0);
});
const common = { id: "Acme/Studio", visibility: "private", defaultBranch: "release", requireSignedCommits: true };
const expected = { expectedRepositoryImmutableId: pin.immutableId, expectedOwnerImmutableId: pin.ownerImmutableId };

test.each([
  { call: start, action: prepare.name, args: common },
  { call: { action: "prepare", input: pinned } as const, action: prepare.name, args: { ...common, ...expected } },
  { call: resume, action: prepare.name, args: { ...common, ...expected, expectedCommit: commit } },
  { call: finish, action: complete.name, args: { ...common, repositoryImmutableId: pin.immutableId, ownerImmutableId: pin.ownerImmutableId, commit } },
])("$action sends only the requested branch, signed policy and available pins ($call.input._tag)", async ({ call, action, args }) => {
  const confirmed = call.input._tag === "Committed";
  const { actions, owners, result } = await invoke(call, { ...defaults, answer: () => answered(confirmed ? ready : awaiting) });
  expect(owners).toEqual(["Acme"]);
  expect(result).toEqual(e.Result.succeed(confirmed ? ready : awaiting));
  expect(actions.map((request) => ({ url: request.url, ...convexCall(request) }))).toEqual([
    {
      url: "https://studio.convex.cloud/api/action",
      path: "connectors:on",
      args: {
        provider,
        resource: "repository",
        connector: connection.connectionId,
        action,
        args,
        sessionToken: await deriveOrgSessionToken(session.sessionToken, organization),
      },
    },
  ]);
});

test("generated CLI names preserve the Git host's wire actions and signed commit arguments", async () => {
  const discovery = catalog([prepare, complete], { cli: generated });
  for (const call of [resume, finish]) {
    const { result, actions } = await invoke(call, { ...defaults, discovery, answer: () => answered(ready) });
    expect(result).toEqual(e.Result.succeed(ready));
    expect(actions.map(convexCall)).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          resource: "repository",
          action: call.action === "prepare" ? prepare.name : complete.name,
          args: expect.objectContaining({ ...common, ...(call.action === "prepare" ? { expectedCommit: commit } : { commit }) }),
        }),
      }),
    ]);
  }
});

test("approval stops each pinned write once and exposes only the validated request ID", async () => {
  const challengeId = "tfa_86242adf-1377-4cff-b8d4-8d135313a640";
  for (const call of [start, resume, finish]) {
    const { result, actions } = await invoke(call, {
      ...defaults,
      answer: () =>
        convexSuccess({
          status: "two_factor_required",
          connection: { ...connection, source: "explicit" },
          challengeId,
          challengeNonce: "private-nonce",
          webAuthnChallenge: "private-passkey",
          argsHash: "private-hash",
          reason: "private-reason",
          actor: "human",
          provider,
          resourceType: "repository",
          connectorMount: connection.mount,
          instance: common.id,
          permission: "provision",
          functionName: call.action === "prepare" ? prepare.name : complete.name,
          changeSummary: "Set up repository",
          actionLabel: "Provision",
          resourceTypeLabel: "Repository",
          targetLabel: common.id,
          expiresAt: Date.now() + 60_000,
        }),
    });
    expect(actions).toHaveLength(1);
    expect(e.Result.isFailure(result) && result.failure).toMatchObject({
      _tag: "BadPreconditionsError",
      cause: `Repository setup requires approval. Request ID: ${challengeId}.`,
    });
    expect(JSON.stringify(result)).not.toContain("private-");
  }
});

test("the host reports the initial branch even when it matches the requested branch", async () => {
  const incomplete = {
    status: "incompleteProtection",
    repository: { ...repository, initialDefaultBranch: repository.defaultBranch },
    protected: true,
    requireSignedCommits: false,
    reason: "Signing not confirmed",
  } satisfies typeof InitialCommitAnswer.Encoded;
  for (const call of [start, finish]) {
    const { result, actions } = await invoke(call, { ...defaults, answer: () => answered(incomplete) });
    expect(result).toEqual(e.Result.succeed(incomplete));
    expect(actions).toHaveLength(1);
  }
});

test("a creation race and a missing pinned repository stay distinct from readiness and do not trigger another write", async () => {
  const race = { status: "inProgress", retryAfterSeconds: 3 } satisfies typeof InitialCommitAnswer.Encoded;
  const missing = { status: "missing" } satisfies typeof InitialCommitAnswer.Encoded;
  for (const { call, answer } of [
    { call: start, answer: race },
    { call: finish, answer: missing },
  ]) {
    const outcome = await invoke(call, { ...defaults, answer: () => answered(answer) });
    expect(outcome.result).toEqual(e.Result.succeed(answer));
    expect(outcome.actions).toHaveLength(1);
  }
});

test.each([
  { name: "repository ID only", input: { ...fresh, _tag: "Pinned", immutableId: pin.immutableId } },
  { name: "owner ID only", input: { ...fresh, _tag: "Pinned", ownerImmutableId: pin.ownerImmutableId } },
  { name: "commit only", input: { ...fresh, commit } },
  { name: "commit and one ID", input: { ...fresh, _tag: "Committed", commit, immutableId: pin.immutableId } },
  { name: "attempted signing override", input: { ...fresh, requireSignedCommits: false } },
])("neither operation accepts $name", ({ input }) => {
  expect(e.Schema.decodeUnknownOption(Preparation, { onExcessProperty: "error" })(input)).toEqual(e.Option.none());
  expect(e.Schema.decodeUnknownOption(Committed, { onExcessProperty: "error" })(input)).toEqual(e.Option.none());
});

test.each([
  { name: "invalid repository ID", change: { immutableId: "0" } },
  { name: "invalid owner ID", change: { ownerImmutableId: " 42" } },
  { name: "abbreviated commit", change: { commit: "abcdef" } },
  { name: "null object ID", change: { commit: "0".repeat(40) } },
  { name: "invalid owner", change: { repo: new RepoIdentifier("bad/owner", "repo") } },
  { name: "invalid repository", change: { repo: new RepoIdentifier("Acme", "..") } },
])("$name stops before discovery", async ({ change }) => {
  for (const action of ["prepare", "complete"] as const) {
    const { requests, result } = await invoke({ action, input: { ...committed, ...change } });
    expect(e.Result.isFailure(result)).toBe(true);
    expect(requests).toHaveLength(0);
  }
});

test.each([
  { name: "no personal session", changes: { user: "absent" } },
  { name: "session changed", changes: { user: "changed" } },
  { name: "ambiguous owner", changes: { route: "ambiguous" } },
  { name: "different organization", changes: { route: "Acme" } },
  { name: "wrong catalog", changes: { discovery: { ...defaults.discovery, organization: "other" } } },
  {
    name: "no generated name for completion",
    changes: {
      discovery: catalog([prepare, complete], { cli: { ...generated, actions: { prepareInitialRepository: generated.actions.prepareInitialRepository } } }),
    },
  },
  { name: "no completion operation", changes: { discovery: catalog([prepare]) } },
  { name: "no owner pin on retry", changes: { discovery: catalog([{ ...prepare, args: { ...shared, expectedRepositoryImmutableId: optional } }, complete]) } },
  { name: "broader permission", changes: { discovery: catalog([prepare, { ...complete, requires: "administer" }]) } },
  { name: "no creation scope", changes: { discovery: catalog([unscoped, complete]) } },
  { name: "unknown responses", changes: { discovery: catalog([prepare, { ...complete, returns: { type: "any" } }]) } },
])("$name stops before a write", async ({ changes }) => {
  const { actions, result } = await invoke(start, { ...defaults, ...changes });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(actions).toHaveLength(0);
});

test.each([
  { name: "unsolicited ready", call: start, result: ready },
  { name: "ready without a recorded commit", call: { action: "prepare", input: pinned } as const, result: ready },
  { name: "missing on prepare", call: resume, result: { status: "missing" } },
  { name: "creation race on completion", call: finish, result: { status: "inProgress", retryAfterSeconds: 2 } },
  { name: "awaiting on completion", call: finish, result: awaiting },
  { name: "wrong requested branch", call: start, result: { ...awaiting, repository: { ...initial, defaultBranch: "main" } } },
  { name: "missing initial branch", call: start, result: { ...awaiting, repository } },
  {
    name: "missing initial branch on incomplete protection",
    call: finish,
    result: {
      status: "incompleteProtection",
      repository,
      protected: false,
      requireSignedCommits: false,
      reason: "Unconfirmed",
    },
  },
  { name: "invalid initial branch", call: start, result: { ...awaiting, repository: { ...initial, initialDefaultBranch: "" } } },
  { name: "wrong empty repository", call: resume, result: { ...awaiting, repository: { ...initial, immutableId: "9" } } },
  { name: "missing owner ID", call: start, result: { ...awaiting, repository: withoutOwner } },
  { name: "wrong URL", call: start, result: { ...awaiting, repository: { ...initial, url: "https://github.com.evil.invalid/Acme/Studio" } } },
  { name: "existing empty repository refused", call: start, result: { status: "refused", reason: "Already exists" } },
])("$name never authorizes a push or another attempt", async ({ call, result }) => {
  const outcome = await invoke(call, { ...defaults, answer: () => answered(result) });
  expect(e.Result.isFailure(outcome.result)).toBe(true);
  expect(outcome.actions).toHaveLength(1);
});

test.each([
  { name: "repository ID", change: { immutableId: "999" } },
  { name: "owner ID", change: { ownerImmutableId: "999" } },
  { name: "resource ID", change: { id: "acme/another" } },
  { name: "owner", change: { organization: "another" } },
  { name: "name", change: { name: "another" } },
  { name: "URL", change: { url: "https://github.com/Acme/Another" } },
  { name: "visibility", change: { visibility: "public" } },
  { name: "branch", change: { defaultBranch: "main" } },
  { name: "protection", change: { protected: false } },
  { name: "signing", change: { requireSignedCommits: false } },
])("both ready paths reject changed $name", async ({ change }) => {
  for (const call of [resume, finish]) {
    const outcome = await invoke(call, { ...defaults, answer: () => answered({ ...ready, resource: { ...resource, ...change } }) });
    expect(e.Result.isFailure(outcome.result)).toBe(true);
    expect(outcome.actions).toHaveLength(1);
  }
});

test("both ready paths require explicit confirmation that signatures are enforced", async () => {
  for (const call of [resume, finish]) {
    const outcome = await invoke(call, { ...defaults, answer: () => answered({ ...ready, resource: { ...repository, protected: true } }) });
    expect(e.Result.isFailure(outcome.result)).toBe(true);
    expect(outcome.actions).toHaveLength(1);
  }
});

test("losing the first reply never falls back to lookup, creation or adoption by name", async () => {
  const outcome = await invoke(start, { ...defaults, answer: () => Response.error() });
  expect(e.Result.isFailure(outcome.result)).toBe(true);
  expect(outcome.actions).toHaveLength(1);
});

test("an explicit retry after losing completion confirms the same signed commit through either operation", async () => {
  const lost = await invoke(finish, { ...defaults, answer: () => Response.error() });
  expect(e.Result.isFailure(lost.result)).toBe(true);
  expect(lost.actions).toHaveLength(1);
  for (const call of [resume, finish]) {
    const retry = await invoke(call, { ...defaults, answer: () => answered(ready) });
    expect(retry.result).toEqual(e.Result.succeed(ready));
    expect(retry.actions).toHaveLength(1);
  }
});

test.each([
  { name: "lost response", answer: () => Response.error() },
  { name: "unreadable response", answer: () => Response.json({ status: "success", value: {} }) },
  { name: "outer refusal", answer: () => convexSuccess({ status: "refused", reason: "Already exists" }) },
  {
    name: "wrong connection",
    answer: () => convexSuccess({ status: "answered", connection: { ...connection, source: "explicit", connectionId: "forge:other" }, result: ready }),
  },
  { name: "missing commit", answer: () => answered({ status: "ready", resource }) },
  { name: "short commit", answer: () => answered({ ...ready, commit: "abc" }) },
  { name: "wrong commit", answer: () => answered({ ...ready, commit: "b".repeat(40) }) },
])("$name cannot cause replay or confirm the commit", async ({ answer }) => {
  for (const call of [resume, finish]) {
    const outcome = await invoke(call, { ...defaults, answer });
    expect(e.Result.isFailure(outcome.result)).toBe(true);
    expect(outcome.actions).toHaveLength(1);
  }
});
