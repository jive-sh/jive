import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused } from "@/modules/jive-server/interface";
import type { ConnectResult, DiscoveredCatalog, DisconnectResult, OnResult } from "@/modules/jive-server/organization-connectors";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { jive } from "@/program";
import { completeConnectWords, completeDisconnectWords, completeOnWords } from "./completion";
import { OrgConnectorsImpl } from "./impl";
import {
  buildOnPayload,
  coerceValueForValidator,
  parseConnectArgs,
  parseDisconnectArgs,
  parseOnRawArgs,
  resolveActionSchema,
  resolveDisconnectTarget,
} from "./schema-args";

const catalog: DiscoveredCatalog = {
  status: "discovered",
  organization: "jive-sh",
  canManage: true,
  connectors: [
    {
      connector: "maple",
      mount: "maple",
      name: "Maple",
      connect: {
        inputs: [{ name: "region", input: { _tag: "Choice", options: ["us", "eu"] } }],
        steps: [{ kind: "device-code" }],
      },
      schemaAvailable: true,
      providers: [
        {
          provider: "observability",
          resourceTypes: [
            {
              name: "monitor",
              module: "monitors",
              label: "Monitor",
              description: "Monitors",
              permissions: ["read", "write"],
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: {
                type: "object",
                value: {
                  namespace: { fieldType: { type: "string" }, optional: false },
                  name: { fieldType: { type: "string" }, optional: false },
                  threshold: { fieldType: { type: "number" }, optional: false },
                  enabled: { fieldType: { type: "boolean" }, optional: true },
                  severity: {
                    fieldType: { type: "union", value: [{ type: "literal", value: "warn" }, { type: "literal", value: "critical" }] },
                    optional: true,
                  },
                  tags: { fieldType: { type: "array", value: { type: "string" } }, optional: true },
                },
              },
              resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
              changes: {
                type: "object",
                value: {
                  threshold: { fieldType: { type: "number" }, optional: true },
                  enabled: { fieldType: { type: "boolean" }, optional: true },
                },
              },
              parent: {
                type: "object",
                value: {
                  namespace: { fieldType: { type: "string" }, optional: false },
                },
              },
              operations: [],
            },
            {
              name: "metric",
              module: "metrics",
              label: "Metric",
              description: "Metrics",
              permissions: ["read", "write"],
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
              resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
              changes: { type: "object", value: {} },
              parent: { type: "null" },
              operations: [
                {
                  name: "ingestBatch",
                  requires: "write",
                  authorizeAt: "createdIn",
                  idArguments: [],
                  args: {
                    samples: {
                      fieldType: {
                        type: "array",
                        value: {
                          type: "object",
                          value: {
                            name: { fieldType: { type: "string" }, optional: false },
                            value: { fieldType: { type: "number" }, optional: false },
                          },
                        },
                      },
                      optional: false,
                    },
                    dryRun: { fieldType: { type: "boolean" }, optional: true },
                  },
                  returns: { type: "object", value: { status: { type: "literal", value: "ingested" } } },
                },
              ],
            },
          ],
        },
      ],
      offers: [
        { provider: "observability", resourceType: "monitor", label: "Monitor", description: "Monitors", permissions: ["read", "write"] },
        { provider: "observability", resourceType: "metric", label: "Metric", description: "Metrics", permissions: ["read", "write"] },
      ],
      connections: [
        {
          ref: "maple.prod",
          connector: "maple",
          id: "prod",
          mount: "maple",
          connectionId: "maple:c1",
          account: { id: "m-1", name: "Maple Prod" },
          expiresAt: null,
          enabled: [
            { provider: "observability", resourceType: "monitor" },
            { provider: "observability", resourceType: "metric" },
          ],
        },
        {
          ref: "maple.staging",
          connector: "maple",
          id: "staging",
          mount: "maple",
          connectionId: "maple:c2",
          account: { id: "m-2", name: "Maple Staging" },
          expiresAt: null,
          enabled: [{ provider: "observability", resourceType: "monitor" }],
        },
      ],
    },
    {
      connector: "datadog",
      mount: "datadog",
      name: "Datadog",
      connect: null,
      schemaAvailable: true,
      providers: [
        {
          provider: "observability",
          resourceTypes: [
            {
              name: "monitor",
              module: "monitors",
              label: "Monitor",
              description: "Monitors",
              permissions: ["read", "write"],
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
              resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
              changes: { type: "object", value: {} },
              parent: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
              operations: [],
            },
          ],
        },
      ],
      offers: [],
      connections: [
        {
          ref: "datadog.staging",
          connector: "datadog",
          id: "staging",
          mount: "datadog",
          connectionId: "datadog:d1",
          account: { id: "d-1", name: "Datadog Staging" },
          expiresAt: null,
          enabled: [{ provider: "observability", resourceType: "monitor" }],
        },
      ],
    },
    {
      connector: "github",
      mount: "github",
      name: "GitHub",
      connect: { inputs: [], steps: [{ kind: "device-code" }] },
      schemaAvailable: true,
      providers: [
        {
          provider: "git-host",
          resourceTypes: [
            {
              name: "repository",
              module: "repositories",
              label: "Repository",
              description: "Repositories",
              permissions: ["read", "write"],
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: { type: "object", value: { owner: { fieldType: { type: "string" }, optional: false }, name: { fieldType: { type: "string" }, optional: false } } },
              resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
              changes: { type: "object", value: { private: { fieldType: { type: "boolean" }, optional: true } } },
              parent: { type: "object", value: { owner: { fieldType: { type: "string" }, optional: true } } },
              operations: [],
            },
          ],
        },
      ],
      offers: [{ provider: "git-host", resourceType: "repository", label: "Repository", description: "Repos", permissions: ["read", "write"] }],
      connections: [
        {
          ref: "github.default",
          connector: "github",
          id: "default",
          mount: "github",
          connectionId: "github:g1",
          account: { id: "g-1", name: "jive-sh" },
          expiresAt: null,
          enabled: [{ provider: "git-host", resourceType: "repository" }],
        },
      ],
    },
  ],
  defaults: {
    observability: {
      provider: "observability",
      ref: "maple.prod",
      connector: "maple",
      id: "prod",
      mount: "maple",
      connectionId: "maple:c1",
      source: "configured",
    },
    "git-host": {
      provider: "git-host",
      ref: "github.default",
      connector: "github",
      id: "default",
      mount: "github",
      connectionId: "github:g1",
      source: "first-connected",
    },
  },
  bindings: [
    {
      scopeKind: "workflow",
      scopeId: "deploy",
      provider: "git-host",
      resource: "repository",
      ref: "github.default",
      connectionId: "github:g1",
    },
  ],
};

describe("pure org connector parsing and schema coercion", () => {
  test("parseConnectArgs handles connector, optional id, repeatable --input and --resource, and rejects bad shapes", () => {
    expect(parseConnectArgs(["maple", "prod", "--input", "region=us", "--resource", "observability.monitor", "--resource=observability.metric"]))
      .toEqual(e.Result.succeed({
        connector: "maple",
        id: "prod",
        inputs: { region: "us" },
        requested: [
          { provider: "observability", resourceType: "monitor" },
          { provider: "observability", resourceType: "metric" },
        ],
        reach: [],
      }));
    expect(e.Result.isFailure(parseConnectArgs([]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--input", "no-equals"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--resource", "missingdot"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--unknown", "x"]))).toBe(true);
  });

  test("parseDisconnectArgs and resolveDisconnectTarget handle explicit refs, unambiguous bare connectors, and ambiguous bare connectors", () => {
    expect(parseDisconnectArgs(["maple.prod", "--forget-unreadable"])).toEqual(e.Result.succeed({ target: "maple.prod", forgetUnreadable: true }));
    expect(resolveDisconnectTarget({ target: "maple.prod", catalog })).toEqual(e.Result.succeed("maple.prod"));
    expect(resolveDisconnectTarget({ target: "github", catalog })).toEqual(e.Result.succeed("github.default"));
    expect(resolveDisconnectTarget({ target: "jive-connector-github", catalog })).toEqual(e.Result.succeed("github.default"));
    const ambiguous = resolveDisconnectTarget({ target: "maple", catalog });
    expect(e.Result.isFailure(ambiguous)).toBe(true);
    if (e.Result.isFailure(ambiguous)) {
      expect(ambiguous.failure).toContain("maple.prod");
      expect(ambiguous.failure).toContain("maple.staging");
    }
    expect(e.Result.isFailure(resolveDisconnectTarget({ target: "nonexistent", catalog }))).toBe(true);
  });

  test("parseOnRawArgs rejects --connection and --caller immediately and accepts negative numbers", () => {
    const parsed = parseOnRawArgs(["observability.monitor", "create", "--namespace", "prod", "--name", "lat", "--threshold", "-5.5", "--enabled"]);
    expect(e.Result.isSuccess(parsed)).toBe(true);
    if (e.Result.isSuccess(parsed)) {
      expect(parsed.success.flags).toEqual([
        { name: "namespace", rawValue: "prod" },
        { name: "name", rawValue: "lat" },
        { name: "threshold", rawValue: "-5.5" },
        { name: "enabled", rawValue: undefined },
      ]);
    }
    expect(e.Result.isFailure(parseOnRawArgs(["observability.monitor", "get", "--id", "1", "--connection", "maple:c1"]))).toBe(true);
    expect(e.Result.isFailure(parseOnRawArgs(["observability.monitor", "get", "--id", "1", "--caller", "root"]))).toBe(true);
    expect(parseOnRawArgs(["git-host.pullRequest", "merge_now", "--id", "acme/app#1"])).toEqual(e.Result.succeed({
      provider: "git-host",
      resource: "pullRequest",
      action: "merge_now",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      maybeInput: e.Option.none(),
      flags: [{ name: "id", rawValue: "acme/app#1" }],
    }));
  });

  test("coerceValueForValidator coerces string, number, boolean, literal, array, object, and union types", () => {
    expect(coerceValueForValidator("hello", { type: "string" }, "--a")).toEqual(e.Result.succeed("hello"));
    expect(coerceValueForValidator("-42.5", { type: "number" }, "--n")).toEqual(e.Result.succeed(-42.5));
    expect(e.Result.isFailure(coerceValueForValidator("nan", { type: "number" }, "--n"))).toBe(true);
    expect(coerceValueForValidator("true", { type: "boolean" }, "--b")).toEqual(e.Result.succeed(true));
    expect(coerceValueForValidator("false", { type: "boolean" }, "--b")).toEqual(e.Result.succeed(false));
    expect(e.Result.isFailure(coerceValueForValidator("maybe", { type: "boolean" }, "--b"))).toBe(true);
    expect(coerceValueForValidator('["a","b"]', { type: "array", value: { type: "string" } }, "--t")).toEqual(e.Result.succeed(["a", "b"]));
    expect(coerceValueForValidator('{"x":1}', { type: "object", value: { x: { fieldType: { type: "number" }, optional: false } } }, "--o")).toEqual(e.Result.succeed({ x: 1 }));
    expect(coerceValueForValidator("critical", { type: "union", value: [{ type: "literal", value: "warn" }, { type: "literal", value: "critical" }] }, "--s")).toEqual(e.Result.succeed("critical"));
    expect(e.Result.isFailure(coerceValueForValidator("info", { type: "union", value: [{ type: "literal", value: "warn" }, { type: "literal", value: "critical" }] }, "--s"))).toBe(true);
  });

  test("buildOnPayload handles CRUD wrapping, custom operations, repeated array flags, --no-<bool>, and rejects connection/caller in --input", () => {
    const createSchema = resolveActionSchema({ catalog, provider: "observability", resource: "monitor", action: "create", maybeConnector: e.Option.none() });
    expect(e.Result.isSuccess(createSchema)).toBe(true);
    if (e.Result.isSuccess(createSchema)) {
      const built = buildOnPayload({
        actionSchema: createSchema.success.input,
        baseInput: e.Option.none(),
        flags: [
          { name: "namespace", rawValue: "prod", fromFileOrStdin: false },
          { name: "name", rawValue: "p99", fromFileOrStdin: false },
          { name: "threshold", rawValue: "250", fromFileOrStdin: false },
          { name: "no-enabled", rawValue: undefined, fromFileOrStdin: false },
          { name: "tags", rawValue: "api", fromFileOrStdin: false },
          { name: "tags", rawValue: "slo", fromFileOrStdin: false },
        ],
      });
      expect(built).toEqual(e.Result.succeed({
        spec: { namespace: "prod", name: "p99", threshold: 250, enabled: false, tags: ["api", "slo"] },
      }));
    }

    const listNullParent = resolveActionSchema({ catalog, provider: "observability", resource: "metric", action: "list", maybeConnector: e.Option.none() });
    expect(e.Result.isSuccess(listNullParent)).toBe(true);
    if (e.Result.isSuccess(listNullParent)) {
      expect(buildOnPayload({ actionSchema: listNullParent.success.input, baseInput: e.Option.none(), flags: [] }))
        .toEqual(e.Result.succeed({ parent: null }));
    }

    const ingestSchema = resolveActionSchema({ catalog, provider: "observability", resource: "metric", action: "ingestBatch", maybeConnector: e.Option.none() });
    expect(e.Result.isSuccess(ingestSchema)).toBe(true);
    if (e.Result.isSuccess(ingestSchema)) {
      expect(buildOnPayload({
        actionSchema: ingestSchema.success.input,
        baseInput: e.Option.some({ samples: [{ name: "cpu", value: 0.7 }], connection: "injected" }),
        flags: [{ name: "id", rawValue: "prod", fromFileOrStdin: false }],
      })).toEqual(e.Result.fail('--input cannot contain reserved field "connection"'));

      expect(buildOnPayload({
        actionSchema: ingestSchema.success.input,
        baseInput: e.Option.some({ samples: [{ name: "cpu", value: 0.7 }], caller: { holder: "evil" } }),
        flags: [{ name: "id", rawValue: "prod", fromFileOrStdin: false }],
      })).toEqual(e.Result.fail('--input cannot contain reserved field "caller"'));
    }
  });
});

describe("dynamic Tab completion for jive org", () => {
  test("completes targets, actions, dynamic field flags, literal values, and filters --connector to connections implementing <resource-provider>", () => {
    expect(completeOnWords({ catalog, typed: [], current: "" })).toEqual([
      "git-host.repository",
      "observability.metric",
      "observability.monitor",
    ]);
    expect(completeOnWords({ catalog, typed: ["observability.metric"], current: "" })).toEqual([
      "create",
      "get",
      "ingestBatch",
      "list",
      "remove",
      "update",
    ]);
    // `--connector` for `observability.monitor` must include maple + datadog connections and EXCLUDE github.default.
    expect(completeOnWords({ catalog, typed: ["observability.monitor", "list", "--connector"], current: "" })).toEqual([
      "datadog.staging",
      "maple.prod",
      "maple.staging",
    ]);
    // `--connector` for `git-host.repository` must include only github.default.
    expect(completeOnWords({ catalog, typed: ["git-host.repository", "get", "--connector"], current: "" })).toEqual([
      "github.default",
    ]);
    // Dynamic flags for `observability.monitor create` include typed spec fields and exclude reserved fields.
    const createFlags = completeOnWords({ catalog, typed: ["observability.monitor", "create"], current: "--" });
    expect(createFlags).toContain("--namespace");
    expect(createFlags).toContain("--threshold");
    expect(createFlags).toContain("--connector");
    expect(createFlags).not.toContain("--connection");
    expect(createFlags).not.toContain("--caller");
    // Literal union value completion for `--severity`
    expect(completeOnWords({ catalog, typed: ["observability.monitor", "create", "--severity"], current: "" })).toEqual([
      "critical",
      "warn",
    ]);
    expect(completeConnectWords({ catalog, typed: [], current: "" })).toEqual(["datadog", "github", "maple"]);
    expect(completeConnectWords({ catalog, typed: ["maple", "--resource"], current: "" })).toEqual([
      "observability.metric",
      "observability.monitor",
    ]);
    expect(completeDisconnectWords({ catalog, typed: [], current: "" })).toEqual([
      "datadog.staging",
      "github.default",
      "maple.prod",
      "maple.staging",
    ]);
  });
});

describe("jive org CLI end-to-end with mocked server and sessions", () => {
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jive-org-cli-")));
  const sampleFile = path.join(scratch, "samples.json");

  beforeAll(() => {
    writeFileSync(sampleFile, JSON.stringify([{ name: "mem", value: 512 }]));
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  interface HarnessState {
    readonly mode: "user" | "ci" | "signedOut";
    readonly stdinText?: string;
    readonly connectReply?: ConnectResult;
    readonly pollReplies?: ReadonlyArray<ConnectResult>;
    readonly disconnectReply?: DisconnectResult;
    readonly onReply?: OnResult;
  }

  async function runOrgCli(args: ReadonlyArray<string>, state: HarnessState) {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const logs: Array<string> = [];
    const calls = {
      connect: [] as Array<unknown>,
      poll: [] as Array<unknown>,
      disconnect: [] as Array<unknown>,
      invokeUser: [] as Array<unknown>,
      invokeCi: [] as Array<unknown>,
      discoverCi: 0,
      discoverUser: 0,
    };
    let pollIndex = 0;

    const fakeSession = SessionImpl.mockLayer({
      *current() {
        return state.mode === "user"
          ? e.Option.some({ sessionToken: "user-tok-secret", expiresAt: Date.now() + 3_600_000 })
          : state.mode === "ci"
            ? e.Option.some({ sessionToken: "ci-pipeline-secret", expiresAt: Date.now() + 3_600_000 })
            : e.Option.none();
      },
      *currentPipeline() {
        return state.mode === "ci"
          ? e.Option.some({ sessionToken: "ci-pipeline-secret", expiresAt: Date.now() + 3_600_000 })
          : e.Option.none();
      },
      *checkWithServer(session) {
        return e.Option.some({ username: "alex", session });
      },
    });

    const fakeServer = JiveServerImpl.mockLayer({
      *listOrganizations() { return ["jive-sh"]; },
      *discoverOrganizationConnectors() {
        calls.discoverUser += 1;
        return catalog;
      },
      *discoverOrganizationConnectorsAsCi({ idToken }) {
        calls.discoverCi += 1;
        // Exercise the OIDC token callback so we verify it is requested and never leaked.
        yield* e.pipe(
          e.Effect.gen(() => idToken("jive-organization:jive-sh")),
          e.Effect.mapError((reason) => new JiveServerRefused({ call: "/ci/connectors/discover", reason })),
        );
        return catalog;
      },
      *connectOrganizationConnector(input) {
        calls.connect.push(input);
        return state.connectReply ?? {
          status: "connected",
          connector: input.connector,
          mount: input.connector,
          id: input.id ?? "default",
          ref: `${input.connector}.${input.id ?? "default"}`,
          connectionId: `${input.connector}:c9`,
          account: { id: "a9", name: "Acme Account" },
        };
      },
      *pollOrganizationConnect(input) {
        calls.poll.push(input);
        const reply = state.pollReplies?.[pollIndex] ?? state.pollReplies?.at(-1);
        pollIndex += 1;
        return reply ?? {
          status: "connected",
          connector: input.connector,
          mount: input.connector,
          id: input.id ?? "default",
          ref: `${input.connector}.${input.id ?? "default"}`,
          connectionId: `${input.connector}:c9`,
          account: { id: "a9", name: "Maple Prod" },
        };
      },
      *disconnectOrganizationConnector(input) {
        calls.disconnect.push(input);
        return state.disconnectReply ?? { status: "disconnected", connectionId: "maple:c1", ref: input.connection };
      },
      *invokeOrganizationConnector(input) {
        calls.invokeUser.push(input);
        return state.onReply ?? {
          status: "answered",
          connection: { ref: input.connector ?? "maple.prod", connector: "maple", id: "prod", mount: "maple", connectionId: "maple:c1", source: input.connector ? "explicit" : "default" },
          result: { status: "ok", echo: input.args },
        };
      },
      *invokeOrganizationConnectorAsCi(input) {
        calls.invokeCi.push(input);
        yield* e.pipe(
          e.Effect.gen(() => input.idToken("jive-organization:jive-sh")),
          e.Effect.mapError((reason) => new JiveServerRefused({ call: "/ci/connectors/on", reason })),
        );
        return state.onReply ?? {
          status: "answered",
          connection: { ref: input.connector ?? "maple.prod", connector: "maple", id: "prod", mount: "maple", connectionId: "maple:c1", source: "binding" },
          result: { status: "ingested", count: 1 },
        };
      },
    });

    const fakePipelineIdentity = GitHubActionsIdentityImpl.mockLayer({
      *idToken(audience: string) { return `oidc-secret-token-for-${audience}`; },
    });

    const host = e.Layer.effect(OSPlatform, e.Effect.gen(function* () {
      const real = yield* OSPlatform;
      return Object.assign(Object.create(real), {
        *readEnv() { return e.Option.none(); },
      });
    })).pipe(e.Layer.provide(OSPlatformImpl.Layer));

    const exit = await e.Effect.runPromise(e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.provide(e.Logger.layer([e.Logger.make(({ message }) => {
        logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
      })])),
      e.Effect.provide(e.pipe(
        OrgConnectorsImpl.Layer,
        e.Layer.provideMerge(fakeSession),
        e.Layer.provideMerge(fakeServer),
        e.Layer.provideMerge(fakePipelineIdentity),
      )),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(host),
      e.Effect.provide(e.Stdio.layerTest({
        args: e.Effect.succeed(args),
        stdin: e.Stream.make(new TextEncoder().encode(state.stdinText ?? "")),
        stdout: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => {
          stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        })),
        stderr: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => {
          stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        })),
      })),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ));

    const combined = stdout.join("") + stderr.join("") + logs.join("\n");
    expect(combined).not.toContain("user-tok-secret");
    expect(combined).not.toContain("ci-pipeline-secret");
    expect(combined).not.toContain("oidc-secret-token");
    return { stdout: stdout.join(""), stderr: stderr.join(""), logs, exit, calls };
  }

  const errorOf = (exit: e.Exit.Exit<void, unknown>) => e.Option.getOrUndefined(e.Exit.findErrorOption(exit));

  test("connector list prints installed connectors and active connections; connector install/uninstall do not exist", async () => {
    const listed = await runOrgCli(["org", "jive-sh", "connector", "list"], { mode: "user" });
    expect(listed.exit).toEqual(e.Exit.void);
    expect(listed.logs.join("\n")).toContain("maple (Maple) [observability]");
    expect(listed.logs.join("\n")).toContain("maple.prod — Maple Prod");
    expect(listed.logs.join("\n")).toContain("[default: observability]");

    const asJson = await runOrgCli(["org", "jive-sh", "connector", "list", "--json"], { mode: "user" });
    expect(asJson.exit).toEqual(e.Exit.void);
    expect(JSON.parse(asJson.stdout)).toMatchObject({ status: "discovered", organization: "jive-sh" });

    for (const removed of ["install", "uninstall"]) {
      const outcome = await runOrgCli(["org", "jive-sh", "connector", removed, "maple"], { mode: "user" });
      const err = errorOf(outcome.exit);
      expect(err instanceof Cli.CliError && err.exitCode).toBe(2);
    }
  });

  test("connect handles installing auto-install, direct connect, and device-code polling", async () => {
    const installing = await runOrgCli(["org", "jive-sh", "connect", "sentry"], {
      mode: "user",
      connectReply: {
        status: "installing",
        connector: "sentry",
        package: "jive-connector-sentry",
        version: "0.2.0",
        commit: "deadbeef",
        repository: "jive-sh/org",
        alreadyPending: false,
      },
    });
    expect(installing.exit).toEqual(e.Exit.void);
    expect(installing.logs.join("\n")).toContain("Queued installation of connector sentry (jive-connector-sentry@0.2.0) in jive-sh/org (commit deadbeef)");

    const alreadyPending = await runOrgCli(["org", "jive-sh", "connect", "sentry"], {
      mode: "user",
      connectReply: {
        status: "installing",
        connector: "sentry",
        package: "jive-connector-sentry",
        version: "0.2.0",
        commit: "deadbeef",
        repository: "jive-sh/org",
        alreadyPending: true,
      },
    });
    expect(alreadyPending.exit).toEqual(e.Exit.void);
    expect(alreadyPending.logs.join("\n")).toContain("already pending");

    const deviceFlow = await runOrgCli(["org", "jive-sh", "connect", "maple", "prod"], {
      mode: "user",
      connectReply: {
        status: "waiting",
        connector: "maple",
        mount: "maple",
        id: "prod",
        ref: "maple.prod",
        requestId: "req-42",
        step: {
          kind: "device-code",
          verificationUrl: "https://maple.example/activate",
          userCode: "WXYZ-9999",
          expiresAt: Date.now() + 60_000,
          pollAfterMs: 1,
        },
      },
      pollReplies: [
        {
          status: "waiting",
          connector: "maple",
          mount: "maple",
          id: "prod",
          ref: "maple.prod",
          requestId: "req-42",
          step: {
            kind: "device-code",
            verificationUrl: "https://maple.example/activate",
            userCode: "WXYZ-9999",
            expiresAt: Date.now() + 60_000,
            pollAfterMs: 1,
          },
        },
        {
          status: "connected",
          connector: "maple",
          mount: "maple",
          id: "prod",
          ref: "maple.prod",
          connectionId: "maple:c1",
          account: { id: "m-1", name: "Maple Prod" },
        },
      ],
    });
    expect(deviceFlow.exit).toEqual(e.Exit.void);
    expect(deviceFlow.logs.join("\n")).toContain("https://maple.example/activate");
    expect(deviceFlow.logs.join("\n")).toContain("WXYZ-9999");
    expect(deviceFlow.logs.join("\n")).toContain("Connected maple.prod (Maple Prod).");
    expect(deviceFlow.calls.poll).toHaveLength(2);
  });

  test("disconnect supports <connector>.<id>, unambiguous bare <connector>, and refuses ambiguous bare <connector>", async () => {
    const explicit = await runOrgCli(["org", "jive-sh", "disconnect", "maple.prod"], { mode: "user" });
    expect(explicit.exit).toEqual(e.Exit.void);
    expect(explicit.calls.discoverUser).toBe(0);
    expect(explicit.calls.disconnect).toEqual([{ session: expect.anything(), organization: "jive-sh", connection: "maple.prod" }]);

    const unambiguous = await runOrgCli(["org", "jive-sh", "disconnect", "github"], { mode: "user" });
    expect(unambiguous.exit).toEqual(e.Exit.void);
    expect(unambiguous.calls.discoverUser).toBe(1);
    expect(unambiguous.calls.disconnect).toEqual([{ session: expect.anything(), organization: "jive-sh", connection: "github.default" }]);

    const ambiguous = await runOrgCli(["org", "jive-sh", "disconnect", "maple"], { mode: "user" });
    expect(errorOf(ambiguous.exit)).toBeInstanceOf(BadArgumentError);
    expect(ambiguous.calls.disconnect).toHaveLength(0);
  });

  test("on invokes CRUD and custom operations with typed flags, --connector, --workflow, --input -, and @path", async () => {
    const listed = await runOrgCli(
      ["org", "jive-sh", "on", "observability.monitor", "list", "--connector", "datadog.staging", "--namespace", "prod"],
      { mode: "user" },
    );
    expect(listed.exit).toEqual(e.Exit.void);
    expect(JSON.parse(listed.stdout)).toEqual({ status: "ok", echo: { parent: { namespace: "prod" } } });
    expect(listed.calls.invokeUser[0]).toMatchObject({
      organization: "jive-sh",
      provider: "observability",
      resource: "monitor",
      action: "list",
      connector: "datadog.staging",
      args: { parent: { namespace: "prod" } },
    });

    const fromStdin = await runOrgCli(
      ["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--input", "-"],
      { mode: "user", stdinText: JSON.stringify({ samples: [{ name: "cpu", value: 0.42 }], dryRun: true }) },
    );
    expect(fromStdin.exit).toEqual(e.Exit.void);
    expect(fromStdin.calls.invokeUser[0]).toMatchObject({
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      args: { id: "prod", samples: [{ name: "cpu", value: 0.42 }], dryRun: true },
    });

    const fromAtPath = await runOrgCli(
      ["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--samples", `@${sampleFile}`],
      { mode: "user" },
    );
    expect(fromAtPath.exit).toEqual(e.Exit.void);
    expect(fromAtPath.calls.invokeUser[0]).toMatchObject({
      args: { id: "prod", samples: [{ name: "mem", value: 512 }] },
    });

    const withWorkflow = await runOrgCli(
      ["org", "jive-sh", "on", "git-host.repository", "get", "--id", "jive-sh/jive", "--workflow", "deploy"],
      { mode: "user" },
    );
    expect(withWorkflow.exit).toEqual(e.Exit.void);
    expect(withWorkflow.calls.invokeUser[0]).toMatchObject({
      workflow: "deploy",
      args: { id: "jive-sh/jive" },
    });
  });

  test("CI OIDC path calls /ci/connectors/discover and /ci/connectors/on and refuses owner-only connect/disconnect/--workflow", async () => {
    const ciOn = await runOrgCli(
      ["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--input", "-"],
      { mode: "ci", stdinText: JSON.stringify({ samples: [{ name: "cpu", value: 0.9 }] }) },
    );
    expect(ciOn.exit).toEqual(e.Exit.void);
    expect(ciOn.calls.discoverCi).toBe(1);
    expect(ciOn.calls.discoverUser).toBe(0);
    expect(ciOn.calls.invokeCi).toHaveLength(1);
    expect(ciOn.calls.invokeUser).toHaveLength(0);
    expect(JSON.parse(ciOn.stdout)).toEqual({ status: "ingested", count: 1 });

    const ciWorkflow = await runOrgCli(
      ["org", "jive-sh", "on", "git-host.repository", "get", "--id", "jive-sh/jive", "--workflow", "deploy"],
      { mode: "ci" },
    );
    expect(errorOf(ciWorkflow.exit)).toBeInstanceOf(BadPreconditionsError);

    const ciConnect = await runOrgCli(["org", "jive-sh", "connect", "maple"], { mode: "ci" });
    expect(errorOf(ciConnect.exit)).toBeInstanceOf(BadPreconditionsError);

    const ciDisconnect = await runOrgCli(["org", "jive-sh", "disconnect", "maple.prod"], { mode: "ci" });
    expect(errorOf(ciDisconnect.exit)).toBeInstanceOf(BadPreconditionsError);

    const signedOut = await runOrgCli(["org", "jive-sh", "connector", "list"], { mode: "signedOut" });
    expect(errorOf(signedOut.exit)).toBeInstanceOf(NotLoggedInError);
  });

  test("compgen dynamically completes orgs, targets, actions, flags, and provider-filtered --connector values", async () => {
    expect((await runOrgCli(["--compgen", "org", ""], { mode: "user" })).stdout).toBe("jive-sh\n");
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "on", ""], { mode: "user" })).stdout)
      .toBe("git-host.repository\nobservability.metric\nobservability.monitor\n");
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "on", "observability.monitor", "list", "--connector", ""], { mode: "user" })).stdout)
      .toBe("datadog.staging\nmaple.prod\nmaple.staging\n");
  });
});
