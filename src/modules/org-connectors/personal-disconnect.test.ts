import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { makeJive } from "@/program";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import type { DisconnectOperations } from "./disconnect-operations";
import { PersonalDisconnectOperations } from "./personal-disconnect";
import { OrgConnectorsImpl } from "./impl";

const deployment = "https://acme-org.convex.cloud";
const moved = "https://moved-org.convex.cloud";
const session = { sessionToken: "private-personal", expiresAt: 4_000_000_000_000 };
const organization = "acme";
const connector = "maple";
const mount = "mapleEast";
const packageName = "jive-connector-maple";
const target = { kind: "connector", connector } as const;
const nickname = { kind: "account", connector, id: "prod" } as const;
const account = (id: string, connectionId: string) => ({
  connector,
  mount,
  id,
  connectionId,
  ref: connector + "." + id,
  account: { id: "account-" + id, name: id },
  usedBy: [],
});
const first = account("prod", "mapleEast:c9");
const second = account("stage", "mapleEast:c2");
const ids = [first.connectionId, second.connectionId];
const dependencies = { workflows: [], repositories: [], declaredResources: [] };
const identity = { organization, target, connector, mount };
const preview = {
  ...identity,
  status: "preview",
  packageName,
  accounts: [first, second],
  confirmedConnectionIds: [...ids].reverse(),
  willUninstall: true,
  blocked: false,
  dependencies,
};
const catalog = {
  status: "discovered",
  organization,
  canManage: true,
  defaults: {},
  bindings: [],
  connectors: [{ connector, mount, name: "Maple", connect: { inputs: [], steps: [] }, schemaAvailable: true, providers: [], connections: [] }],
};
const success = {
  ...identity,
  status: "disconnected",
  disconnected: [first, second],
  connectionIds: ids,
  uninstall: { status: "uninstalling", package: packageName, commit: "abc1234", repository: "acme/org", alreadyPending: false },
};
const reason = "private-upstream\n\u001b[2J";
const partial = {
  ...identity,
  status: "partial_failure",
  disconnected: [first],
  remainingConnectionIds: [second.connectionId],
  failedStep: "disconnect_account",
  failedConnectionId: second.connectionId,
  reason,
};
const uninstallFailed = {
  ...identity,
  status: "partial_failure",
  disconnected: [first, second],
  remainingConnectionIds: [],
  failedStep: "uninstall",
  reason,
};
const directory = (url: string) => convexSuccess([{ name: organization, convexServer: { hosting: "managed", url } }]);
const expectedPaths = [
  "organizations:list",
  "connectors:discover",
  "connectors:previewDisconnect",
  "organizations:list",
  "connectors:discover",
  "connectors:executeDisconnect",
];

interface Scenario {
  readonly args: ReadonlyArray<string>;
  readonly previewReply: unknown;
  readonly answer: () => Response;
  readonly refresh: () => Response;
  readonly rediscover: () => Response;
  readonly primeCache: boolean;
  readonly moveSharedCache: boolean;
  readonly identityChange: "unchanged" | "job" | "pipeline" | "marker" | "expired" | "replaced" | "signed-out" | "blank" | "job-as-user" | "ended";
  readonly atStart: boolean;
  readonly repeat: boolean;
  readonly maybeAnswer: e.Option.Option<string>;
}

const defaults: Scenario = {
  args: [connector, "--yes"],
  previewReply: preview,
  answer: () => convexSuccess(success),
  refresh: () => directory(deployment),
  rediscover: () => convexSuccess(catalog),
  primeCache: false,
  moveSharedCache: false,
  identityChange: "unchanged",
  atStart: false,
  repeat: false,
  maybeAnswer: e.Option.some("yes"),
};

async function run(scenario: Scenario) {
  let unrelatedRefresh = false;
  let discoveries = 0;
  let checks = 0;
  let submitted = false;
  const shown: Array<string> = [];
  const outcomes: Array<unknown> = [];
  const info: Array<string> = [];
  const errors: Array<string> = [];
  const printed: Array<string> = [];
  const capture = () =>
    e.Sink.forEach((chunk: string | Uint8Array) =>
      e.Effect.sync(() => {
        printed.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      }),
    );
  const { requests, layer } = fakeServers((request) => {
    const { path } = convexCall(request);
    if (path === "organizations:list") {
      // After the first submission, a cache refresh would expose a second deployment that would accept a replay.
      if (submitted || unrelatedRefresh) return directory(moved);
      if (discoveries > 0) return scenario.refresh();
      return directory(deployment);
    }
    if (path === "connectors:discover") {
      if (++discoveries > 1) return scenario.rediscover();
      return convexSuccess(catalog);
    }
    if (path === "connectors:disconnect") return convexSuccess({ status: "disconnected", connectionId: first.connectionId, ref: first.ref });
    if (path === "connectors:previewDisconnect") return convexSuccess(scenario.previewReply);
    if (path === "connectors:executeDisconnect") {
      if (submitted) return convexSuccess(success);
      submitted = true;
      return scenario.answer();
    }
    throw new Error("Unexpected Convex call");
  });
  const changed = () => (scenario.atStart || shown.length > 0 ? scenario.identityChange : "unchanged");
  const job = { ...session, organization, url: deployment, sessionToken: "private-job" };
  const sessions = SessionImpl.mockLayer({
    *currentCiJob() {
      return changed() === "job" ? e.Option.some(job) : e.Option.none();
    },
    *currentPipeline() {
      return changed() === "pipeline" ? e.Option.some(session) : e.Option.none();
    },
    *currentUser() {
      if (changed() === "signed-out") return e.Option.none();
      if (changed() === "job-as-user") return e.Option.some(job);
      if (changed() === "blank") return e.Option.some({ ...session, sessionToken: " " });
      if (changed() === "replaced") return e.Option.some({ ...session, sessionToken: "private-other" });
      return e.Option.some({ ...session, expiresAt: 1 });
    },
    *checkWithServer(current, options) {
      checks++;
      expect(options).toEqual({ renew: false });
      expect(current.sessionToken).toBe(session.sessionToken);
      if (changed() === "ended") return e.Option.none();
      return e.Option.some({ username: "owner", session: changed() === "expired" ? { ...session, expiresAt: 1 } : session });
    },
  });
  const host = OSPlatformImpl.mockLayer({
    *readEnv(name) {
      return changed() === "marker" && name === "GITHUB_ACTIONS" ? e.Option.some("true") : e.Option.none();
    },
  });
  const terminal = e.Terminal.make({
    columns: e.Effect.succeed(80),
    rows: e.Effect.succeed(24),
    size: e.Effect.die("unexpected resize"),
    readInput: e.Effect.die("unexpected input"),
    readLine: e.Effect.die("unexpected line"),
    display: (line) =>
      e.Effect.sync(() => {
        shown.push(line);
      }),
  });
  const prompt = TerminalPromptImpl.mockLayer({
    *ask(question) {
      if (e.Option.isNone(scenario.maybeAnswer)) return yield* new NoTerminalToAsk();
      shown.push(question);
      return scenario.maybeAnswer.value;
    },
  });
  // Keep the fake fetch in the request context and isolate the client from the runtime's memoized layers.
  const simulated = e.pipe(
    OrgConnectorsImpl.Layer,
    e.Layer.provideMerge(sessions),
    e.Layer.provideMerge(JiveServerImpl.Layer),
    e.Layer.provideMerge(layer),
    e.Layer.fresh,
  );
  const exit = await e.Effect.runPromiseExit(
    e.pipe(
      e.Effect.gen(function* () {
        expect(yield* FetchHttpClient.Fetch).not.toBe(globalThis.fetch);
        const server = yield* modules.jiveServer;
        if (scenario.primeCache) yield* server.listOrganizations(session);
        const adapter = new PersonalDisconnectOperations(yield* modules.session, yield* OSPlatform, server);
        const operations: DisconnectOperations = {
          *access(name) {
            return yield* adapter.access(name);
          },
          *preview(input) {
            const reply = yield* adapter.preview(input);
            outcomes.push(reply);
            return reply;
          },
          *execute(input) {
            if (scenario.moveSharedCache) {
              // Simulate an independent consumer replacing the shared cache after the final access check.
              unrelatedRefresh = true;
              yield* server.listOrganizations(session);
              unrelatedRefresh = false;
            }
            const result = yield* e.Effect.result(e.Effect.gen(() => adapter.execute(input)));
            outcomes.push(result);
            if (scenario.repeat) {
              const repeated = yield* e.Effect.result(e.Effect.gen(() => adapter.execute(input)));
              expect(e.Result.isFailure(repeated)).toBe(true);
            }
            if (e.Result.isFailure(result)) return yield* result.failure;
            return result.success;
          },
        };
        return yield* Cli.run(makeJive(e.Option.some(operations)), { version: "0.0.0-test" });
      }),
      e.Effect.catchTag("BadPreconditionsError", (error) => error.report()),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message, logLevel }) => {
            const lines = logLevel === "Error" ? errors : info;
            lines.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.provide(simulated),
      e.Effect.provide(prompt),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(host),
      e.Effect.provideService(e.Terminal.Terminal, terminal),
      e.Effect.provide(
        e.Stdio.layerTest({
          args: e.Effect.succeed(["org", organization, "disconnect", ...scenario.args]),
          stdout: capture,
          stderr: capture,
        }),
      ),
      e.Effect.provide(BunServices.layer),
    ),
  );
  const message = errors.join("\n");
  if (e.Exit.isFailure(exit)) {
    const error = e.Option.getOrThrow(e.Exit.findErrorOption(exit));
    expect(error).toBeInstanceOf(Cli.CliError);
    expect(error).toMatchObject({ exitCode: 1, message });
    expect(info).toEqual([]);
  } else {
    expect(errors).toEqual([]);
  }
  expect(printed).toEqual([]);
  expect(JSON.stringify({ shown, outcomes, exit, info, errors })).not.toMatch(/private-|jive_org_|\\u001b/);
  expect(requests.filter(({ url }) => url.endsWith("/api/action")).length).toBeLessThanOrEqual(1);
  const calls = requests.map(convexCall);
  return { exit, message, info, shown, requests, calls, paths: calls.map(({ path }) => path), checks, outcomes };
}

test.each([{ spelling: connector }, { spelling: mount }, { spelling: packageName }, { spelling: "MAPLE" }])(
  "binds $spelling to the canonical SDK target, fresh authority and displayed order",
  async ({ spelling }) => {
    const token = await deriveOrgSessionToken(session.sessionToken, organization);
    const result = await run({ ...defaults, args: [spelling, "--yes"] });
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.info).toEqual(["Disconnected all reviewed accounts. The uninstall is pending."]);
    expect(result.checks).toBe(2);
    expect(result.shown).toEqual(["Accounts to disconnect\n  maple.prod — prod\n  maple.stage — stage\nWarning: This will uninstall maple from acme.\n"]);
    const member = { path: "organizations:list", args: { sessionToken: session.sessionToken } };
    const discover = { path: "connectors:discover", args: { sessionToken: token } };
    expect(result.calls).toEqual([
      member,
      discover,
      { path: "connectors:previewDisconnect", args: { sessionToken: token, target } },
      member,
      discover,
      {
        path: "connectors:executeDisconnect",
        args: { sessionToken: token, target, expectedMount: mount, expectedPackageName: packageName, expectedConnectionIds: ids },
      },
    ]);
    expect(result.requests.map(({ url }) => url)).toEqual([
      convexUrl + "/api/query",
      deployment + "/api/query",
      deployment + "/api/query",
      convexUrl + "/api/query",
      deployment + "/api/query",
      deployment + "/api/action",
    ]);
    for (const request of result.requests) {
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(request.maybeAuthorization).toEqual(e.Option.none());
    }
  },
);

test("one nickname sends neither an uninstall request nor forgetUnreadable", async () => {
  const selected = [first.connectionId];
  const result = await run({
    ...defaults,
    args: [mount, first.id],
    previewReply: { ...preview, target: nickname, willUninstall: false, accounts: [first], confirmedConnectionIds: selected },
    answer: () => convexSuccess({ ...success, target: nickname, disconnected: [first], connectionIds: selected, uninstall: { status: "not_requested" } }),
  });
  expect(result.exit).toEqual(e.Exit.void);
  expect(result.info).toEqual(["Disconnected the selected account. The connector remains installed."]);
  expect(result.shown).toEqual([]);
  expect(result.paths).toEqual(expectedPaths);
  expect(e.Option.getOrThrow(e.Array.last(result.calls)).args).toEqual({
    sessionToken: await deriveOrgSessionToken(session.sessionToken, organization),
    target: nickname,
    expectedMount: mount,
    expectedPackageName: packageName,
    expectedConnectionIds: selected,
  });
});

test("an explicit reference bypasses the injected review and keeps the legacy recovery flag", async () => {
  const result = await run({ ...defaults, args: [first.connectionId, "--forget-unreadable"] });
  expect(result.exit).toEqual(e.Exit.void);
  expect(result.shown).toEqual([]);
  expect(result.info).toEqual(["Disconnected maple.prod."]);
  expect(result.calls).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    {
      path: "connectors:disconnect",
      args: { sessionToken: await deriveOrgSessionToken(session.sessionToken, organization), connection: first.connectionId, forgetUnreadable: true },
    },
  ]);
});

test("a bare connector displays safe account labels before asking for confirmation", async () => {
  const labeled = { ...first, account: { ...first.account, name: "West\n\u202eTeam" } };
  const result = await run({ ...defaults, args: [connector], previewReply: { ...preview, accounts: [labeled, second] } });
  const list = "Accounts to disconnect\n  maple.prod — West��Team\n  maple.stage — stage\nWarning: This will uninstall maple from acme.\n";
  expect(result.shown).toEqual([list, "Uninstall connector? [y/N]"]);
  expect(result.exit).toEqual(e.Exit.void);
  expect(result.paths).toEqual(expectedPaths);
  expect(result.info).toEqual(["Disconnected all reviewed accounts. The uninstall is pending."]);
});

test("--yes still displays the empty account set and submits the uninstall once", async () => {
  const result = await run({
    ...defaults,
    maybeAnswer: e.Option.none(),
    previewReply: { ...preview, accounts: [], confirmedConnectionIds: [] },
    answer: () => convexSuccess({ ...success, disconnected: [], connectionIds: [] }),
  });
  expect(result.exit).toEqual(e.Exit.void);
  expect(result.shown).toEqual(["No accounts to disconnect\nWarning: This will uninstall maple from acme.\n"]);
  expect(result.paths).toEqual(expectedPaths);
  expect(e.Option.getOrThrow(e.Array.last(result.calls)).args).toMatchObject({ target, expectedConnectionIds: [] });
  expect(result.info).toEqual(["No accounts needed disconnecting. The uninstall is pending."]);
});

test("a zero-account review still binds mount and package and reports replacement without retry", async () => {
  const result = await run({
    ...defaults,
    previewReply: { ...preview, accounts: [], confirmedConnectionIds: [] },
    answer: () =>
      convexSuccess({
        status: "installation_changed",
        organization,
        target,
        expectedMount: mount,
        expectedPackageName: packageName,
        currentMount: "mapleWest",
        currentPackageName: "jive-connector-replacement",
        reason,
      }),
  });
  expect(result.message).toContain("installation changed");
  expect(result.paths).toEqual(expectedPaths);
  expect(e.Option.getOrThrow(e.Array.last(result.calls)).args).toEqual({
    sessionToken: await deriveOrgSessionToken(session.sessionToken, organization),
    target,
    expectedMount: mount,
    expectedPackageName: packageName,
    expectedConnectionIds: [],
  });
});

test("without a terminal a bare connector reports how to confirm and never submits", async () => {
  const result = await run({ ...defaults, args: [connector], maybeAnswer: e.Option.none() });
  expect(result.paths).toEqual(expectedPaths.slice(0, 3));
  expect(result.message).toContain("interactive terminal");
});

test("an explicit decline never refreshes access or writes", async () => {
  const result = await run({ ...defaults, args: [connector], maybeAnswer: e.Option.some("no") });
  expect(result.exit).toEqual(e.Exit.void);
  expect(result.info).toEqual(["Cancelled. No accounts or connectors were removed."]);
  expect(result.paths).toEqual(expectedPaths.slice(0, 3));
});

test.each([
  { name: "moved deployment", refresh: () => directory(moved) },
  { name: "invalid deployment", refresh: () => directory("https://example.com") },
  { name: "revoked membership", refresh: () => convexSuccess([]) },
  { name: "lost directory", refresh: () => Response.json({ status: "error", errorMessage: reason }) },
  {
    name: "ambiguous directory",
    refresh: () => convexSuccess([deployment, moved].map((url) => ({ name: organization, convexServer: { hosting: "managed", url } }))),
  },
])("$name stops before sending a credential to a replacement server", async ({ refresh }) => {
  const result = await run({ ...defaults, refresh });
  expect(result.paths).toEqual(expectedPaths.slice(0, 4));
  expect(result.requests.some(({ url }) => url.startsWith(moved))).toBe(false);
  expect(result.message).toContain("personal session");
});

test.each([
  { name: "access revoked", reply: { ...catalog, canManage: false } },
  { name: "another organization", reply: { ...catalog, organization: "other" } },
  { name: "replaced installation", reply: { ...catalog, connectors: catalog.connectors.map((row) => ({ ...row, mount: "mapleWest" })) } },
  { name: "refusal", reply: { status: "refused", reason } },
])("$name at management recheck never triggers another discovery or an action", async ({ reply }) => {
  const result = await run({ ...defaults, rediscover: () => convexSuccess(reply) });
  expect(result.paths).toEqual(expectedPaths.slice(0, 5));
  expect(result.message).not.toBe("");
});

test.each([
  { ...defaults, identityChange: "job" },
  { ...defaults, identityChange: "pipeline" },
  { ...defaults, identityChange: "marker" },
  { ...defaults, identityChange: "expired" },
  { ...defaults, identityChange: "ended" },
  { ...defaults, identityChange: "signed-out" },
  { ...defaults, identityChange: "blank" },
  { ...defaults, identityChange: "job-as-user" },
] satisfies Array<Scenario>)("denies $identityChange before initial access and again after display", async (scenario) => {
  const before = await run({ ...scenario, atStart: true });
  expect(before.requests).toEqual([]);
  expect(before.message).toContain("personal session");
  const after = await run(scenario);
  expect(after.paths).toEqual(expectedPaths.slice(0, 3));
  expect(after.message).toContain("personal session");
});

test("a different login cannot discover or execute after display", async () => {
  const result = await run({ ...defaults, identityChange: "replaced" });
  expect(result.paths).toEqual(expectedPaths.slice(0, 3));
  expect(result.message).toContain("personal session");
});

test.each([
  { name: "refusal", reply: { status: "refused", reason } },
  { name: "foreign organization", reply: { ...preview, organization: "other" } },
  { name: "foreign canonical slug", reply: { ...preview, connector: "other" } },
  { name: "foreign target", reply: { ...preview, target: { ...target, connector: mount } } },
  { name: "explicit connection", reply: { ...preview, target: { kind: "connection", connection: first.ref } } },
  { name: "echoed personal session", reply: { ...preview, packageName: session.sessionToken } },
  { name: "duplicate IDs", reply: { ...preview, confirmedConnectionIds: [first.connectionId, first.connectionId] } },
  { name: "blocked", reply: { ...preview, blocked: true } },
])("rejects $name before displaying the preview or executing", async ({ reply }) => {
  const result = await run({ ...defaults, previewReply: reply });
  expect(result.shown).toEqual([]);
  expect(result.message).not.toBe("");
  expect(result.paths).toEqual(expectedPaths.slice(0, 3));
});

test.each([
  { name: "workflow", dependency: { workflows: [{ workflow: "build", reasons: ["required_by_workflow"], connectionIds: ids }] } },
  {
    name: "repository",
    dependency: { repositories: [{ repository: "acme/code", label: "code", reasons: ["repository_account_pin"], connectionIds: ids }] },
  },
])("a $name dependency blocks --yes before display or submission", async ({ dependency }) => {
  const result = await run({ ...defaults, previewReply: { ...preview, dependencies: { ...dependencies, ...dependency } } });
  expect(result.message).toContain("depends on");
  expect(result.shown).toEqual([]);
  expect(result.paths).toEqual(expectedPaths.slice(0, 3));
});

test.each([
  {
    name: "lost response",
    answer: () => {
      throw new Error(reason);
    },
  },
  { name: "non-string failed account", answer: () => convexSuccess({ ...partial, failedConnectionId: 42 }) },
  { name: "failed account in uninstall", answer: () => convexSuccess({ ...uninstallFailed, failedConnectionId: first.connectionId }) },
  { name: "invalid JSON", answer: () => new Response(reason) },
  { name: "stale deployment error", answer: () => Response.json({ status: "error", errorMessage: reason }) },
  { name: "HTTP error", answer: () => Response.json({ status: "success", value: success }, { status: 503 }) },
  { name: "invalid Convex encoding", answer: () => convexSuccess({ $integer: "!" }) },
  { name: "truncated receipt", answer: () => convexSuccess({ status: "disconnected" }) },
  { name: "truncated partial", answer: () => convexSuccess({ ...identity, status: "partial_failure", reason }) },
  { name: "invalid partition", answer: () => convexSuccess({ ...partial, remainingConnectionIds: [first.connectionId] }) },
  { name: "another target", answer: () => convexSuccess({ ...success, target: nickname }) },
  { name: "another mount", answer: () => convexSuccess({ ...success, mount: "mapleWest" }) },
  { name: "another organization", answer: () => convexSuccess({ ...success, organization: "other" }) },
  { name: "different account", answer: () => convexSuccess({ ...partial, disconnected: [{ ...first, account: second.account }] }) },
  { name: "echoed credential", answer: () => convexSuccess({ ...success, uninstall: { ...success.uninstall, commit: session.sessionToken } }) },
])("$name after a cached URL goes stale leaves exactly one submission and no rediscovery", async ({ answer }) => {
  const result = await run({ ...defaults, primeCache: true, answer, repeat: true });
  expect(result.paths).toEqual(["organizations:list", ...expectedPaths]);
  expect(result.requests.filter(({ url }) => url.endsWith("/api/action")).map(({ url }) => url)).toEqual([deployment + "/api/action"]);
  expect(result.requests.some(({ url }) => url.startsWith(moved))).toBe(false);
  expect(result.message).toContain("Some changes may have taken effect.");
  expect(result.message).toContain("fresh preview");
  expect(result.message).not.toContain("Disconnected");
});

const rejections = [{ step: "disconnect" }, { step: "alias cleanup" }, { step: "uninstall" }];
test.each(rejections)("a rejected $step after a write leaves the result unknown", async ({ step }) => {
  const writes: Array<string> = [];
  const result = await run({
    ...defaults,
    primeCache: true,
    repeat: true,
    answer: () => {
      writes.push(first.connectionId);
      return Response.json({ status: "error", errorMessage: step + " " + reason, errorData: { message: reason } });
    },
  });
  expect(writes).toEqual([first.connectionId]);
  expect(result.paths).toEqual(["organizations:list", ...expectedPaths]);
  expect(result.message).toContain("Some changes may have taken effect.");
  expect(result.message).toContain("fresh preview");
  expect(result.message).not.toMatch(/refused|before removing anything|Still connected|Uninstall did not start|Disconnected/);
});

test("an unrelated cache move cannot redirect or replay the reviewed submission", async () => {
  const answer = () => Response.json({ status: "error", errorMessage: reason });
  const result = await run({ ...defaults, primeCache: true, moveSharedCache: true, answer, repeat: true });
  expect(result.paths).toEqual(["organizations:list", ...expectedPaths.slice(0, 5), "organizations:list", "connectors:executeDisconnect"]);
  expect(e.Option.getOrThrow(e.Array.last(result.requests)).url).toBe(deployment + "/api/action");
  expect(result.requests.some(({ url }) => url.startsWith(moved))).toBe(false);
  expect(result.message).toContain("Some changes may have taken effect.");
});

test("a derived credential in an unexpected reply key is rejected before SDK decoding", async () => {
  const token = await deriveOrgSessionToken(session.sessionToken, organization);
  const result = await run({ ...defaults, answer: () => convexSuccess({ ...success, [token]: reason }) });
  expect(result.paths).toEqual(expectedPaths);
  expect(result.message).toContain("Some changes may have taken effect.");
});

test.each([
  { name: "explicit refusal", reply: { status: "refused", reason }, text: "refused" },
  {
    name: "changed set",
    text: "accounts changed",
    reply: {
      ...identity,
      status: "account_set_changed",
      expectedConnectionIds: ids,
      currentConnectionIds: [second.connectionId],
      currentAccounts: [second],
      reason,
    },
  },
  {
    name: "new dependency",
    text: "depends on",
    reply: {
      ...identity,
      status: "blocked_by_dependencies",
      reason,
      dependencies: { ...dependencies, declaredResources: [{ provider: "git-host", resourceType: "organization", id: organization }] },
    },
  },
  {
    name: "account failure",
    reply: partial,
    text: "Disconnected maple.prod. Could not disconnect maple.stage. Still connected: maple.stage. Uninstall did not start.",
  },
  { name: "uninstall failure", reply: uninstallFailed, text: "Disconnected maple.prod, maple.stage. The connector uninstall failed." },
])("$name preserves safe recovery details without leaking a server reason or retrying", async ({ reply, text }) => {
  const result = await run({ ...defaults, answer: () => convexSuccess(reply), repeat: true });
  expect(e.Exit.isFailure(result.exit)).toBe(true);
  expect(result.paths).toEqual(expectedPaths);
  expect(result.message).toContain(text);
  expect(result.message).toContain("fresh preview");
  expect(result.message).not.toContain("Some changes may have taken effect.");
  const outcome = e.Option.getOrThrow(e.Array.last(result.outcomes));
  expect(outcome).toEqual(e.Result.succeed(expect.objectContaining({ status: reply.status, reason: expect.any(String) })));
  if (reply.status === "partial_failure") {
    const maybeFailedConnectionId = reply === partial ? e.Option.some(second.connectionId) : e.Option.none();
    expect(outcome).toEqual(e.Result.succeed(expect.objectContaining({ failedConnectionId: maybeFailedConnectionId })));
  }
});

test("the transport consumes the review even when a caller repeats execute after a missing reply", async () => {
  const { requests, layer } = fakeServers((request) => {
    switch (convexCall(request).path) {
      case "organizations:list":
        return directory(deployment);
      case "connectors:discover":
        return convexSuccess(catalog);
      case "connectors:previewDisconnect":
        return convexSuccess(preview);
      default:
        return new Response(reason);
    }
  });
  await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const review = server.connectorDisconnectReview(session, organization);
        yield* review.access();
        yield* review.preview(target);
        yield* review.access();
        const input = { target, expectedMount: mount, expectedPackageName: packageName, expectedConnectionIds: ids };
        expect(yield* review.execute(input)).toEqual({ status: "unknown" });
        const replay = yield* e.Effect.result(e.Effect.gen(() => review.execute(input)));
        expect(e.Result.isFailure(replay)).toBe(true);
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(requests.map((request) => convexCall(request).path)).toEqual(expectedPaths);
});

test.each([
  { name: "changed mount", change: { expectedMount: "mapleWest" } },
  { name: "changed package", change: { expectedPackageName: "another" } },
  { name: "duplicate IDs", change: { expectedConnectionIds: [first.connectionId, first.connectionId] } },
  { name: "empty ID", change: { expectedConnectionIds: ["", second.connectionId] } },
  { name: "different order", change: { expectedConnectionIds: [...ids].reverse() } },
  { name: "different target", change: { target: nickname } },
])("$name cannot replace the transport snapshot", async ({ change }) => {
  const { requests, layer } = fakeServers((request) => {
    const path = convexCall(request).path;
    if (path === "organizations:list") return directory(deployment);
    return convexSuccess(path === "connectors:discover" ? catalog : preview);
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        const review = server.connectorDisconnectReview(session, organization);
        yield* review.access();
        yield* review.preview(target);
        yield* review.access();
        return yield* review.execute({ target, expectedMount: mount, expectedPackageName: packageName, expectedConnectionIds: ids, ...change });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  expect(e.Result.isFailure(result)).toBe(true);
  expect(requests.map((request) => convexCall(request).path)).toEqual(expectedPaths.slice(0, 5));
});
