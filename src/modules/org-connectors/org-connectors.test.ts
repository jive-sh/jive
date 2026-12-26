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
import type { ConnectResult, DiscoveredCatalog, DisconnectResult, OnResult, SerializedResourceType } from "@/modules/jive-server/organization-connectors";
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

/** What most resource types leave out. */
const RESOURCE_TYPE: Pick<SerializedResourceType, "idParts"> = { idParts: e.Option.none() };

const catalog: DiscoveredCatalog = {
  status: "discovered",
  organization: "jive-sh",
  canManage: true,
  connectors: [
    {
      connector: "maple",
      mount: "maple",
      name: "Maple",
      connect: e.Option.some({
        inputs: [{ name: "region", input: { _tag: "Choice", options: ["us", "eu"] } }],
        steps: [{ kind: "device-code" }],
      }),
      schemaAvailable: true,
      providers: [
        {
          provider: "observability",
          resourceTypes: [
            {
              ...RESOURCE_TYPE,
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
                    fieldType: {
                      type: "union",
                      value: [
                        { type: "literal", value: "warn" },
                        { type: "literal", value: "critical" },
                      ],
                    },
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
              ...RESOURCE_TYPE,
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
                  authorizeAt: e.Option.some("createdIn"),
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
          expiresAt: e.Option.none(),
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
          expiresAt: e.Option.none(),
          enabled: [{ provider: "observability", resourceType: "monitor" }],
        },
      ],
    },
    {
      connector: "datadog",
      mount: "datadog",
      name: "Datadog",
      connect: e.Option.none(),
      schemaAvailable: true,
      providers: [
        {
          provider: "observability",
          resourceTypes: [
            {
              ...RESOURCE_TYPE,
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
          expiresAt: e.Option.none(),
          enabled: [{ provider: "observability", resourceType: "monitor" }],
        },
      ],
    },
    {
      connector: "github",
      mount: "github",
      name: "GitHub",
      connect: e.Option.some({ inputs: [], steps: [{ kind: "device-code" }] }),
      schemaAvailable: true,
      providers: [
        {
          provider: "git-host",
          resourceTypes: [
            {
              ...RESOURCE_TYPE,
              name: "repository",
              module: "repositories",
              label: "Repository",
              description: "Repositories",
              permissions: ["read", "write"],
              requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
              spec: {
                type: "object",
                value: { owner: { fieldType: { type: "string" }, optional: false }, name: { fieldType: { type: "string" }, optional: false } },
              },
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
          expiresAt: e.Option.none(),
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
      resource: e.Option.some("repository"),
      ref: "github.default",
      connectionId: "github:g1",
    },
  ],
};

describe("pure org connector parsing and schema coercion", () => {
  test("parseConnectArgs handles connector, optional id, repeatable --input and --resource, and rejects bad shapes", () => {
    expect(parseConnectArgs(["maple", "prod", "--input", "region=us", "--resource", "observability.monitor", "--resource=observability.metric"])).toEqual(
      e.Result.succeed({
        connector: "maple",
        maybeId: e.Option.some("prod"),
        inputs: { region: "us" },
        requested: [
          { provider: "observability", resourceType: "monitor" },
          { provider: "observability", resourceType: "metric" },
        ],
        maybeBlob: e.Option.none(),
        reach: [],
      }),
    );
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
        { name: "namespace", maybeRawValue: e.Option.some("prod") },
        { name: "name", maybeRawValue: e.Option.some("lat") },
        { name: "threshold", maybeRawValue: e.Option.some("-5.5") },
        { name: "enabled", maybeRawValue: e.Option.none() },
      ]);
    }
    expect(e.Result.isFailure(parseOnRawArgs(["observability.monitor", "get", "--id", "1", "--connection", "maple:c1"]))).toBe(true);
    expect(e.Result.isFailure(parseOnRawArgs(["observability.monitor", "get", "--id", "1", "--caller", "root"]))).toBe(true);
    expect(parseOnRawArgs(["git-host.pullRequest", "merge_now", "--id", "acme/app#1"])).toEqual(
      e.Result.succeed({
        provider: "git-host",
        resource: "pullRequest",
        action: "merge_now",
        maybeConnector: e.Option.none(),
        maybeWorkflow: e.Option.none(),
        maybeInput: e.Option.none(),
        flags: [{ name: "id", maybeRawValue: e.Option.some("acme/app#1") }],
      }),
    );
  });

  test("coerceValueForValidator coerces string, number, boolean, literal, array, object, and union types", () => {
    expect(coerceValueForValidator("hello", { type: "string" }, "--a")).toEqual(e.Result.succeed("hello"));
    expect(coerceValueForValidator("-42.5", { type: "number" }, "--n")).toEqual(e.Result.succeed(-42.5));
    expect(e.Result.isFailure(coerceValueForValidator("nan", { type: "number" }, "--n"))).toBe(true);
    expect(coerceValueForValidator("true", { type: "boolean" }, "--b")).toEqual(e.Result.succeed(true));
    expect(coerceValueForValidator("false", { type: "boolean" }, "--b")).toEqual(e.Result.succeed(false));
    expect(e.Result.isFailure(coerceValueForValidator("maybe", { type: "boolean" }, "--b"))).toBe(true);
    expect(coerceValueForValidator('["a","b"]', { type: "array", value: { type: "string" } }, "--t")).toEqual(e.Result.succeed(["a", "b"]));
    expect(coerceValueForValidator('{"x":1}', { type: "object", value: { x: { fieldType: { type: "number" }, optional: false } } }, "--o")).toEqual(
      e.Result.succeed({ x: 1 }),
    );
    expect(
      coerceValueForValidator(
        "critical",
        {
          type: "union",
          value: [
            { type: "literal", value: "warn" },
            { type: "literal", value: "critical" },
          ],
        },
        "--s",
      ),
    ).toEqual(e.Result.succeed("critical"));
    expect(
      e.Result.isFailure(
        coerceValueForValidator(
          "info",
          {
            type: "union",
            value: [
              { type: "literal", value: "warn" },
              { type: "literal", value: "critical" },
            ],
          },
          "--s",
        ),
      ),
    ).toBe(true);
  });

  test("buildOnPayload handles CRUD wrapping, custom operations, repeated array flags, --no-<bool>, and rejects connection/caller in --input", () => {
    const createSchema = resolveActionSchema({ catalog, provider: "observability", resource: "monitor", action: "create", maybeConnector: e.Option.none() });
    expect(e.Result.isSuccess(createSchema)).toBe(true);
    if (e.Result.isSuccess(createSchema)) {
      const built = buildOnPayload({
        actionSchema: createSchema.success.input,
        maybeBaseInput: e.Option.none(),
        flags: [
          { name: "namespace", maybeRawValue: e.Option.some("prod"), fromFileOrStdin: false },
          { name: "name", maybeRawValue: e.Option.some("p99"), fromFileOrStdin: false },
          { name: "threshold", maybeRawValue: e.Option.some("250"), fromFileOrStdin: false },
          { name: "no-enabled", maybeRawValue: e.Option.none(), fromFileOrStdin: false },
          { name: "tags", maybeRawValue: e.Option.some("api"), fromFileOrStdin: false },
          { name: "tags", maybeRawValue: e.Option.some("slo"), fromFileOrStdin: false },
        ],
      });
      expect(built).toEqual(
        e.Result.succeed({
          spec: { namespace: "prod", name: "p99", threshold: 250, enabled: false, tags: ["api", "slo"] },
        }),
      );
    }

    const listNullParent = resolveActionSchema({ catalog, provider: "observability", resource: "metric", action: "list", maybeConnector: e.Option.none() });
    expect(e.Result.isSuccess(listNullParent)).toBe(true);
    if (e.Result.isSuccess(listNullParent)) {
      expect(buildOnPayload({ actionSchema: listNullParent.success.input, maybeBaseInput: e.Option.none(), flags: [] })).toEqual(
        e.Result.succeed(JSON.parse('{ "parent": null }')),
      );
    }

    const ingestSchema = resolveActionSchema({
      catalog,
      provider: "observability",
      resource: "metric",
      action: "ingestBatch",
      maybeConnector: e.Option.none(),
    });
    expect(e.Result.isSuccess(ingestSchema)).toBe(true);
    if (e.Result.isSuccess(ingestSchema)) {
      expect(
        buildOnPayload({
          actionSchema: ingestSchema.success.input,
          maybeBaseInput: e.Option.some({ samples: [{ name: "cpu", value: 0.7 }], connection: "injected" }),
          flags: [{ name: "id", maybeRawValue: e.Option.some("prod"), fromFileOrStdin: false }],
        }),
      ).toEqual(e.Result.fail('--input cannot contain reserved field "connection"'));

      expect(
        buildOnPayload({
          actionSchema: ingestSchema.success.input,
          maybeBaseInput: e.Option.some({ samples: [{ name: "cpu", value: 0.7 }], caller: { holder: "evil" } }),
          flags: [{ name: "id", maybeRawValue: e.Option.some("prod"), fromFileOrStdin: false }],
        }),
      ).toEqual(e.Result.fail('--input cannot contain reserved field "caller"'));
    }
  });
});

test("an action goes to the provider's default connection, though another connector comes first", () => {
  const defaults = {
    observability: {
      provider: "observability",
      ref: "datadog.staging",
      connector: "datadog",
      id: "staging",
      mount: "datadog",
      connectionId: "datadog:d1",
      source: "configured" as const,
    },
  };
  const resolved = resolveActionSchema({
    catalog: { ...catalog, defaults },
    provider: "observability",
    resource: "monitor",
    action: "get",
    maybeConnector: e.Option.none(),
  });
  expect(e.Result.map(resolved, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("datadog"));
});

describe("dynamic Tab completion for jive org", () => {
  test("completes targets, actions, dynamic field flags, literal values, and filters --connector to connections implementing <resource-provider>", () => {
    expect(completeOnWords({ catalog, typed: [], current: "" })).toEqual(["git-host.repository", "observability.metric", "observability.monitor"]);
    expect(completeOnWords({ catalog, typed: ["observability.metric"], current: "" })).toEqual(["create", "get", "ingestBatch", "list", "remove", "update"]);
    // `--connector` for `observability.monitor` must include maple + datadog connections and EXCLUDE github.default.
    expect(completeOnWords({ catalog, typed: ["observability.monitor", "list", "--connector"], current: "" })).toEqual([
      "datadog.staging",
      "maple.prod",
      "maple.staging",
    ]);
    // `--connector` for `git-host.repository` must include only github.default.
    expect(completeOnWords({ catalog, typed: ["git-host.repository", "get", "--connector"], current: "" })).toEqual(["github.default"]);
    // Dynamic flags for `observability.monitor create` include typed spec fields and exclude reserved fields.
    const createFlags = completeOnWords({ catalog, typed: ["observability.monitor", "create"], current: "--" });
    expect(createFlags).toContain("--namespace");
    expect(createFlags).toContain("--threshold");
    expect(createFlags).toContain("--connector");
    expect(createFlags).not.toContain("--connection");
    expect(createFlags).not.toContain("--caller");
    // Literal union value completion for `--severity`
    expect(completeOnWords({ catalog, typed: ["observability.monitor", "create", "--severity"], current: "" })).toEqual(["critical", "warn"]);
    expect(completeConnectWords({ catalog, typed: [], current: "" })).toEqual(["datadog", "github", "maple"]);
    expect(completeConnectWords({ catalog, typed: ["maple", "--resource"], current: "" })).toEqual(["observability.metric", "observability.monitor"]);
    expect(completeDisconnectWords({ catalog, typed: [], current: "" })).toEqual(["datadog.staging", "github.default", "maple.prod", "maple.staging"]);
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
    readonly stdinText: string;
    readonly connectReply: ConnectResult;
    /** What each poll answers, the last one from then on. */
    readonly pollReplies: ReadonlyArray<ConnectResult>;
  }
  const connected: ConnectResult = {
    status: "connected",
    connector: "maple",
    mount: "maple",
    id: "prod",
    ref: "maple.prod",
    connectionId: "maple:c1",
    account: { id: "m-1", name: "Maple Prod" },
  };
  const SIGNED_IN: HarnessState = { mode: "user", stdinText: "", connectReply: connected, pollReplies: [connected] };
  const AS_JOB: HarnessState = { ...SIGNED_IN, mode: "ci" };

  async function runOrgCli(args: ReadonlyArray<string>, state: HarnessState) {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const logs: Array<string> = [];
    const connect: Array<unknown> = [];
    const poll: Array<unknown> = [];
    const disconnect: Array<unknown> = [];
    const invokeUser: Array<unknown> = [];
    const invokeCi: Array<unknown> = [];
    const calls = { connect, poll, disconnect, invokeUser, invokeCi, discoverCi: 0, discoverUser: 0 };

    const fakeSession = SessionImpl.mockLayer({
      *current() {
        return state.mode === "user"
          ? e.Option.some({ sessionToken: "user-tok-secret", expiresAt: Date.now() + 3_600_000 })
          : state.mode === "ci"
            ? e.Option.some({ sessionToken: "ci-pipeline-secret", expiresAt: Date.now() + 3_600_000 })
            : e.Option.none();
      },
      *currentPipeline() {
        return state.mode === "ci" ? e.Option.some({ sessionToken: "ci-pipeline-secret", expiresAt: Date.now() + 3_600_000 }) : e.Option.none();
      },
      *checkWithServer(session) {
        return e.Option.some({ username: "alex", session });
      },
    });

    const fakeServer = JiveServerImpl.mockLayer({
      *listOrganizations() {
        return ["jive-sh"];
      },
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
        return state.connectReply;
      },
      *pollOrganizationConnect(input) {
        calls.poll.push(input);
        return e.Option.getOrElse(e.Array.get(state.pollReplies, calls.poll.length - 1), () => connected);
      },
      *disconnectOrganizationConnector(input) {
        calls.disconnect.push(input);
        return { status: "disconnected", connectionId: "maple:c1", ref: e.Option.some(input.connection) } satisfies DisconnectResult;
      },
      *invokeOrganizationConnector(input) {
        calls.invokeUser.push(input);
        return {
          status: "answered",
          connection: { ref: "maple.prod", connector: "maple", id: "prod", mount: "maple", connectionId: "maple:c1", source: "default" },
          result: { status: "ok", echo: input.args },
        } satisfies OnResult;
      },
      *invokeOrganizationConnectorAsCi(input) {
        calls.invokeCi.push(input);
        yield* e.pipe(
          e.Effect.gen(() => input.idToken("jive-organization:jive-sh")),
          e.Effect.mapError((reason) => new JiveServerRefused({ call: "/ci/connectors/on", reason })),
        );
        return {
          status: "answered",
          connection: { ref: "maple.prod", connector: "maple", id: "prod", mount: "maple", connectionId: "maple:c1", source: "binding" },
          result: { status: "ingested", count: 1 },
        } satisfies OnResult;
      },
    });

    const fakePipelineIdentity = GitHubActionsIdentityImpl.mockLayer({
      *idToken(audience: string) {
        return `oidc-secret-token-for-${audience}`;
      },
    });

    const host = e.Layer.effect(
      OSPlatform,
      e.Effect.gen(function* () {
        const real = yield* OSPlatform;
        return Object.assign(Object.create(real), {
          *readEnv() {
            return e.Option.none();
          },
        });
      }),
    ).pipe(e.Layer.provide(OSPlatformImpl.Layer));

    const exit = await e.Effect.runPromise(
      e.pipe(
        Cli.run(jive, { version: "0.0.0-test" }),
        e.Effect.provide(
          e.Logger.layer([
            e.Logger.make(({ message }) => {
              logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
            }),
          ]),
        ),
        e.Effect.provide(
          e.pipe(OrgConnectorsImpl.Layer, e.Layer.provideMerge(fakeSession), e.Layer.provideMerge(fakeServer), e.Layer.provideMerge(fakePipelineIdentity)),
        ),
        e.Effect.provide(ModulesLayer),
        e.Effect.provide(host),
        e.Effect.provide(
          e.Stdio.layerTest({
            args: e.Effect.succeed(args),
            stdin: e.Stream.make(new TextEncoder().encode(state.stdinText)),
            stdout: () =>
              e.Sink.forEach((chunk: string | Uint8Array) =>
                e.Effect.sync(() => {
                  stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
                }),
              ),
            stderr: () =>
              e.Sink.forEach((chunk: string | Uint8Array) =>
                e.Effect.sync(() => {
                  stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
                }),
              ),
          }),
        ),
        e.Effect.provide(BunServices.layer),
        e.Effect.exit,
      ),
    );

    const combined = stdout.join("") + stderr.join("") + logs.join("\n");
    expect(combined).not.toContain("user-tok-secret");
    expect(combined).not.toContain("ci-pipeline-secret");
    expect(combined).not.toContain("oidc-secret-token");
    return { stdout: stdout.join(""), stderr: stderr.join(""), logs, exit, calls };
  }

  /** What the command failed with; nothing when it succeeded. */
  const errorsOf = (exit: e.Exit.Exit<void, unknown>) => e.Option.toArray(e.Exit.findErrorOption(exit));
  const only = (kind: new (...args: Array<never>) => unknown) => [expect.any(kind)];

  test("connector list prints installed connectors and active connections; connector install/uninstall do not exist", async () => {
    const listed = await runOrgCli(["org", "jive-sh", "connector", "list"], SIGNED_IN);
    expect(listed.exit).toEqual(e.Exit.void);
    expect(listed.logs.join("\n")).toContain("maple (Maple) [observability]");
    expect(listed.logs.join("\n")).toContain("maple.prod — Maple Prod");
    expect(listed.logs.join("\n")).toContain("[default: observability]");

    const asJson = await runOrgCli(["org", "jive-sh", "connector", "list", "--json"], SIGNED_IN);
    expect(asJson.exit).toEqual(e.Exit.void);
    expect(JSON.parse(asJson.stdout)).toMatchObject({ status: "discovered", organization: "jive-sh" });

    for (const removed of ["install", "uninstall"]) {
      const outcome = await runOrgCli(["org", "jive-sh", "connector", removed, "maple"], SIGNED_IN);
      expect(errorsOf(outcome.exit).map((error) => error instanceof Cli.CliError && error.exitCode)).toEqual([2]);
    }
  });

  test("connect handles installing auto-install, direct connect, and device-code polling", async () => {
    const installing = await runOrgCli(["org", "jive-sh", "connect", "sentry"], {
      ...SIGNED_IN,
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
      ...SIGNED_IN,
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
      ...SIGNED_IN,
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
          verificationUrlComplete: e.Option.none(),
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
            verificationUrlComplete: e.Option.none(),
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
    const explicit = await runOrgCli(["org", "jive-sh", "disconnect", "maple.prod"], SIGNED_IN);
    expect(explicit.exit).toEqual(e.Exit.void);
    expect(explicit.calls.discoverUser).toBe(0);
    expect(explicit.calls.disconnect).toEqual([{ session: expect.anything(), organization: "jive-sh", connection: "maple.prod", forgetUnreadable: false }]);

    const unambiguous = await runOrgCli(["org", "jive-sh", "disconnect", "github"], SIGNED_IN);
    expect(unambiguous.exit).toEqual(e.Exit.void);
    expect(unambiguous.calls.discoverUser).toBe(1);
    expect(unambiguous.calls.disconnect).toEqual([
      { session: expect.anything(), organization: "jive-sh", connection: "github.default", forgetUnreadable: false },
    ]);

    const ambiguous = await runOrgCli(["org", "jive-sh", "disconnect", "maple"], SIGNED_IN);
    expect(errorsOf(ambiguous.exit)).toEqual(only(BadArgumentError));
    expect(ambiguous.calls.disconnect).toHaveLength(0);
  });

  test("on invokes CRUD and custom operations with typed flags, --connector, --workflow, --input -, and @path", async () => {
    const listed = await runOrgCli(
      ["org", "jive-sh", "on", "observability.monitor", "list", "--connector", "datadog.staging", "--namespace", "prod"],
      SIGNED_IN,
    );
    expect(listed.exit).toEqual(e.Exit.void);
    expect(JSON.parse(listed.stdout)).toEqual({ status: "ok", echo: { parent: { namespace: "prod" } } });
    expect(listed.calls.invokeUser).toMatchObject([
      {
        organization: "jive-sh",
        provider: "observability",
        resource: "monitor",
        action: "list",
        maybeConnector: e.Option.some("datadog.staging"),
        args: { parent: { namespace: "prod" } },
      },
    ]);

    const fromStdin = await runOrgCli(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--input", "-"], {
      ...SIGNED_IN,
      stdinText: JSON.stringify({ samples: [{ name: "cpu", value: 0.42 }], dryRun: true }),
    });
    expect(fromStdin.exit).toEqual(e.Exit.void);
    expect(fromStdin.calls.invokeUser).toMatchObject([
      {
        provider: "observability",
        resource: "metric",
        action: "ingestBatch",
        args: { id: "prod", samples: [{ name: "cpu", value: 0.42 }], dryRun: true },
      },
    ]);

    const fromAtPath = await runOrgCli(
      ["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--samples", `@${sampleFile}`],
      SIGNED_IN,
    );
    expect(fromAtPath.exit).toEqual(e.Exit.void);
    expect(fromAtPath.calls.invokeUser).toMatchObject([{ args: { id: "prod", samples: [{ name: "mem", value: 512 }] } }]);

    const withWorkflow = await runOrgCli(["org", "jive-sh", "on", "git-host.repository", "get", "--id", "jive-sh/jive", "--workflow", "deploy"], SIGNED_IN);
    expect(withWorkflow.exit).toEqual(e.Exit.void);
    expect(withWorkflow.calls.invokeUser).toMatchObject([{ maybeWorkflow: e.Option.some("deploy"), args: { id: "jive-sh/jive" } }]);
  });

  test("CI OIDC path calls /ci/connectors/discover and /ci/connectors/on and refuses owner-only connect/disconnect/--workflow", async () => {
    const ciOn = await runOrgCli(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--input", "-"], {
      ...AS_JOB,
      stdinText: JSON.stringify({ samples: [{ name: "cpu", value: 0.9 }] }),
    });
    expect(ciOn.exit).toEqual(e.Exit.void);
    expect(ciOn.calls.discoverCi).toBe(1);
    expect(ciOn.calls.discoverUser).toBe(0);
    expect(ciOn.calls.invokeCi).toHaveLength(1);
    expect(ciOn.calls.invokeUser).toHaveLength(0);
    expect(JSON.parse(ciOn.stdout)).toEqual({ status: "ingested", count: 1 });

    const ciWorkflow = await runOrgCli(["org", "jive-sh", "on", "git-host.repository", "get", "--id", "jive-sh/jive", "--workflow", "deploy"], AS_JOB);
    expect(errorsOf(ciWorkflow.exit)).toEqual(only(BadPreconditionsError));

    const ciConnect = await runOrgCli(["org", "jive-sh", "connect", "maple"], AS_JOB);
    expect(errorsOf(ciConnect.exit)).toEqual(only(BadPreconditionsError));

    const ciDisconnect = await runOrgCli(["org", "jive-sh", "disconnect", "maple.prod"], AS_JOB);
    expect(errorsOf(ciDisconnect.exit)).toEqual(only(BadPreconditionsError));

    const signedOut = await runOrgCli(["org", "jive-sh", "connector", "list"], { ...SIGNED_IN, mode: "signedOut" });
    expect(errorsOf(signedOut.exit)).toEqual(only(NotLoggedInError));
  });

  test("compgen dynamically completes orgs, targets, actions, flags, and provider-filtered --connector values", async () => {
    expect((await runOrgCli(["--compgen", "org", ""], SIGNED_IN)).stdout).toBe("jive-sh\n");
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "on", ""], SIGNED_IN)).stdout).toBe(
      "git-host.repository\nobservability.metric\nobservability.monitor\n",
    );
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "on", "observability.monitor", "list", "--connector", ""], SIGNED_IN)).stdout).toBe(
      "datadog.staging\nmaple.prod\nmaple.staging\n",
    );
  });
});
