import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import type { FunctionReturnType } from "convex/server";
import { workflowClient } from "@/workflow-client.test";
import type { workflowCounts, workflowTask } from "@/modules/jive-server/organization-workflows";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonNotRunning } from "@/modules/daemon-client/interface";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused } from "@/modules/jive-server/interface";
import type { OrganizationIdentity } from "@/modules/jive-server/organization-domain";
import type {
  ConnectResult,
  DiscoveredBinding,
  DiscoveredCatalog,
  DisconnectResult,
  OnResult,
  SerializedResourceType,
} from "@/modules/jive-server/organization-connectors";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import type { CiJobSession } from "@/modules/session/ci-job";
import { SessionImpl } from "@/modules/session/impl";
import { jive } from "@/program";
import { completeConnectWords, completeDisconnectWords, completeOnWords } from "./completion";
import { OrgConnectorsImpl } from "./impl";
import {
  buildOnPayload,
  coerceValueForValidator,
  formatDeviceStepInstruction,
  parseConnectArgs,
  parseDisconnectArgs,
  parseOnRawArgs,
  renderConnectInstructionsForDisplay,
  resolveActionSchema,
  resolveDisconnectTarget,
  validateConnectInputs,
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
      connectOptions: e.Option.none(),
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
      connectOptions: e.Option.none(),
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
      connect: e.Option.none(),
      connectOptions: e.Option.some([
        {
          id: "personal-account",
          label: "Personal account",
          description: "Connect your personal GitHub account via OAuth device code.",
          inputs: [{ name: "scope", input: { _tag: "Choice", options: ["repo", "read"] } }],
          steps: [{ kind: "device-code" }, { kind: "done" }],
        },
        {
          id: "jive-app",
          label: "Jive GitHub App",
          description: "Install the Jive GitHub App on your repositories.",
          inputs: [],
          steps: [{ kind: "device-code" }, { kind: "done" }],
        },
        {
          id: "custom-app",
          label: "Custom GitHub App",
          description: "Connect your organization's own GitHub App.",
          instructions: "1. Create a GitHub App.\n2. Set Webhook URL to https://org-uuid.org.jive.sh/connectors/github/webhook.",
          inputs: [
            { name: "appId", input: { _tag: "FreeText" }, label: "GitHub App ID", description: "Numeric App ID from GitHub App settings." },
            {
              name: "privateKey",
              input: { _tag: "FreeText" },
              label: "Private key (.pem)",
              description: "Pass @/path/to/key.pem or paste PEM/base64.",
              secret: true,
              file: true,
              multiline: true,
            },
            {
              name: "webhookSecret",
              input: { _tag: "FreeText" },
              label: "Webhook secret",
              optional: true,
              secret: true,
            },
          ],
          steps: [{ kind: "done" }],
        },
      ]),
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
  test("parseConnectArgs handles connector, optional id, --method, repeatable --input and --resource, and rejects bad shapes", () => {
    expect(
      parseConnectArgs([
        "maple",
        "prod",
        "--method",
        "jive-app",
        "--input",
        "region=us",
        "--resource",
        "observability.monitor",
        "--resource=observability.metric",
      ]),
    ).toEqual(
      e.Result.succeed({
        connector: "maple",
        maybeId: e.Option.some("prod"),
        maybeMethod: e.Option.some("jive-app"),
        inputs: { region: "us" },
        requested: [
          { provider: "observability", resourceType: "monitor" },
          { provider: "observability", resourceType: "metric" },
        ],
        maybeBlob: e.Option.none(),
        reach: [],
      }),
    );
    expect(parseConnectArgs(["github", "--method=personal-account"])).toEqual(
      e.Result.succeed({
        connector: "github",
        maybeId: e.Option.none(),
        maybeMethod: e.Option.some("personal-account"),
        inputs: {},
        requested: [],
        maybeBlob: e.Option.none(),
        reach: [],
      }),
    );
    expect(e.Result.isFailure(parseConnectArgs([]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--method"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--method", "Bad_Slug"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--method", "a", "--method", "b"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--input", "no-equals"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--resource", "missingdot"]))).toBe(true);
    expect(e.Result.isFailure(parseConnectArgs(["maple", "--unknown", "x"]))).toBe(true);
  });

  test("formatDeviceStepInstruction omits code suffix when userCode is empty", () => {
    expect(
      formatDeviceStepInstruction(
        {
          verificationUrl: "https://github.com/login/device",
          verificationUrlComplete: e.Option.none(),
          userCode: "ABCD-1234",
        },
        "finish connecting github.default",
      ),
    ).toBe("Open https://github.com/login/device and enter code ABCD-1234 to finish connecting github.default.");
    expect(
      formatDeviceStepInstruction(
        {
          verificationUrl: "https://github.com/login/device",
          verificationUrlComplete: e.Option.some("https://github.com/login/device?user_code=ABCD-1234"),
          userCode: "ABCD-1234",
        },
        "finish connecting github.default",
      ),
    ).toBe(
      "Open https://github.com/login/device?user_code=ABCD-1234 (or https://github.com/login/device with code ABCD-1234) to finish connecting github.default.",
    );
    expect(
      formatDeviceStepInstruction(
        {
          verificationUrl: "https://github.com/apps/jive-sh/installations/new",
          verificationUrlComplete: e.Option.some("https://github.com/apps/jive-sh/installations/new?state=abc"),
          userCode: "",
        },
        "finish connecting github.default",
      ),
    ).toBe("Open https://github.com/apps/jive-sh/installations/new?state=abc to finish connecting github.default.");
    expect(
      formatDeviceStepInstruction(
        {
          verificationUrl: "https://github.com/apps/jive-sh/installations/new",
          verificationUrlComplete: e.Option.none(),
          userCode: "   ",
        },
        "finish connecting github.default",
      ),
    ).toBe("Open https://github.com/apps/jive-sh/installations/new to finish connecting github.default.");
  });

  test("validateConnectInputs validates choices, free text, unknown keys, and reports missing fields", () => {
    const option = {
      inputs: [
        { name: "region", input: { _tag: "Choice" as const, options: ["us", "eu"] } },
        { name: "label", input: { _tag: "FreeText" as const } },
      ],
    };
    expect(validateConnectInputs(option, { region: "us" })).toEqual(
      e.Result.succeed({ inputs: { region: "us" }, missing: [{ name: "label", input: { _tag: "FreeText" } }] }),
    );
    expect(e.Result.isFailure(validateConnectInputs(option, { region: "mars" }))).toBe(true);
    expect(e.Result.isFailure(validateConnectInputs(option, { extra: "1" }))).toBe(true);
    expect(e.Result.isFailure(validateConnectInputs(option, { label: "" }))).toBe(true);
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
    const createSchema = resolveActionSchema({
      catalog,
      provider: "observability",
      resource: "monitor",
      action: "create",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "user",
    });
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

    const listNullParent = resolveActionSchema({
      catalog,
      provider: "observability",
      resource: "metric",
      action: "list",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "user",
    });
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
      maybeWorkflow: e.Option.none(),
      callerKind: "user",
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
    maybeWorkflow: e.Option.none(),
    callerKind: "user",
  });
  expect(e.Result.map(resolved, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("datadog"));
});

const staticSiteResource = (name: string, operations: SerializedResourceType["operations"]): SerializedResourceType => ({
  ...RESOURCE_TYPE,
  name,
  module: `${name}s`,
  label: name,
  description: name,
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  spec: { type: "object", value: { name: { fieldType: { type: "string" }, optional: false } } },
  resource: { type: "object", value: { id: { fieldType: { type: "string" }, optional: false } } },
  changes: { type: "object", value: {} },
  parent: { type: "null" },
  operations,
});

const staticSiteCatalog = (bindings: ReadonlyArray<DiscoveredBinding>): DiscoveredCatalog => ({
  status: "discovered",
  organization: "jive-sh",
  canManage: false,
  connectors: [
    {
      connector: "github",
      mount: "github",
      name: "GitHub",
      connect: e.Option.none(),
      connectOptions: e.Option.none(),
      schemaAvailable: true,
      providers: [{ provider: "static-site-host", resourceTypes: [staticSiteResource("site", [])] }],
      connections: [
        {
          ref: "github.default",
          connector: "github",
          id: "default",
          mount: "github",
          connectionId: "github:gh1",
          account: { id: "gh-1", name: "jive-sh" },
          expiresAt: e.Option.none(),
          enabled: [{ provider: "static-site-host", resourceType: "site" }],
        },
      ],
    },
    {
      connector: "cloudflare",
      mount: "cloudflare",
      name: "Cloudflare",
      connect: e.Option.none(),
      connectOptions: e.Option.none(),
      schemaAvailable: true,
      providers: [
        {
          provider: "static-site-host",
          resourceTypes: [
            staticSiteResource("site", [
              {
                name: "stagePreviewFiles",
                requires: "preview",
                authorizeAt: e.Option.none(),
                idArguments: [],
                args: {
                  files: {
                    fieldType: {
                      type: "array",
                      value: {
                        type: "object",
                        value: {
                          path: { fieldType: { type: "string" }, optional: false },
                          sha256: { fieldType: { type: "string" }, optional: false },
                        },
                      },
                    },
                    optional: false,
                  },
                },
                returns: { type: "object", value: { staged: { fieldType: { type: "number" }, optional: false } } },
              },
            ]),
            staticSiteResource("domain", []),
          ],
        },
      ],
      connections: [
        {
          ref: "cloudflare.pages",
          connector: "cloudflare",
          id: "pages",
          mount: "cloudflare",
          connectionId: "cloudflare:cf1",
          account: { id: "cf-1", name: "jive-sh" },
          expiresAt: e.Option.none(),
          enabled: [
            { provider: "static-site-host", resourceType: "site" },
            { provider: "static-site-host", resourceType: "domain" },
          ],
        },
      ],
    },
    {
      connector: "netlify",
      mount: "netlify",
      name: "Netlify",
      connect: e.Option.none(),
      connectOptions: e.Option.none(),
      schemaAvailable: true,
      providers: [
        {
          provider: "static-site-host",
          resourceTypes: [
            staticSiteResource("site", [
              {
                name: "purgeEdge",
                requires: "write",
                authorizeAt: e.Option.none(),
                idArguments: [],
                args: { region: { fieldType: { type: "string" }, optional: false } },
                returns: { type: "null" },
              },
            ]),
          ],
        },
      ],
      connections: [
        {
          ref: "netlify.alt",
          connector: "netlify",
          id: "alt",
          mount: "netlify",
          connectionId: "netlify:n1",
          account: { id: "n-1", name: "jive-sh" },
          expiresAt: e.Option.none(),
          enabled: [{ provider: "static-site-host", resourceType: "site" }],
        },
      ],
    },
  ],
  defaults: {
    "static-site-host": {
      provider: "static-site-host",
      ref: "github.default",
      connector: "github",
      id: "default",
      mount: "github",
      connectionId: "github:gh1",
      source: "configured",
    },
  },
  bindings,
});

describe("action schema binding precedence", () => {
  const repoBinding: DiscoveredBinding = {
    scopeKind: "repository",
    scopeId: "1444982662",
    provider: "static-site-host",
    resource: e.Option.none(),
    ref: "cloudflare.pages",
    connectionId: "cloudflare:cf1",
  };
  const workflowBinding: DiscoveredBinding = {
    scopeKind: "workflow",
    scopeId: "preview-docs",
    provider: "static-site-host",
    resource: e.Option.none(),
    ref: "cloudflare.pages",
    connectionId: "cloudflare:cf1",
  };

  test("CI repository binding overrides org default so connector-specific actions like stagePreviewFiles validate cleanly", () => {
    const discovered = staticSiteCatalog([repoBinding]);
    const ciResolved = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "stagePreviewFiles",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(ciResolved, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("cloudflare"));

    // Interactive users without `--workflow` do not inherit repository bindings and keep the org default (`github`).
    const userResolved = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "stagePreviewFiles",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "user",
    });
    expect(e.Result.isFailure(userResolved)).toBe(true);
  });

  test("workflow binding overrides org default for matching --workflow and powers Tab completion", () => {
    const discovered = staticSiteCatalog([workflowBinding]);
    const bound = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "stagePreviewFiles",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.some("preview-docs"),
      callerKind: "user",
    });
    expect(e.Result.map(bound, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("cloudflare"));

    const unbound = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "get",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.some("other-workflow"),
      callerKind: "user",
    });
    expect(e.Result.map(unbound, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("github"));

    const completedFlags = completeOnWords({
      catalog: discovered,
      typed: ["static-site-host.site", "stagePreviewFiles", "--workflow", "preview-docs"],
      current: "--",
    });
    expect(completedFlags).toContain("--files");
  });

  test("explicit --connector overrides both repository and workflow bindings", () => {
    const discovered = staticSiteCatalog([repoBinding, workflowBinding]);
    const ciExplicit = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "get",
      maybeConnector: e.Option.some("github.default"),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(ciExplicit, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("github"));

    const workflowExplicit = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "get",
      maybeConnector: e.Option.some("github.default"),
      maybeWorkflow: e.Option.some("preview-docs"),
      callerKind: "user",
    });
    expect(e.Result.map(workflowExplicit, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("github"));
  });

  test("resource-specific binding overrides provider-wide binding and repository ID beats owner/name", () => {
    const discovered = staticSiteCatalog([
      repoBinding,
      {
        scopeKind: "repository",
        scopeId: "1444982662",
        provider: "static-site-host",
        resource: e.Option.some("site"),
        ref: "netlify.alt",
        connectionId: "netlify:n1",
      },
      workflowBinding,
      {
        scopeKind: "workflow",
        scopeId: "preview-docs",
        provider: "static-site-host",
        resource: e.Option.some("site"),
        ref: "netlify.alt",
        connectionId: "netlify:n1",
      },
    ]);
    const ciSite = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "purgeEdge",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(ciSite, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("netlify"));

    // Unrelated resource still matches the provider-wide repository binding (`cloudflare`).
    const ciDomain = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "domain",
      action: "get",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(ciDomain, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("cloudflare"));

    const workflowSite = resolveActionSchema({
      catalog: discovered,
      provider: "static-site-host",
      resource: "site",
      action: "purgeEdge",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.some("preview-docs"),
      callerKind: "user",
    });
    expect(e.Result.map(workflowSite, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("netlify"));

    // Repository ID binding (no `/`) outranks `owner/name` binding even when the name binding names the resource.
    const idBeatsName = staticSiteCatalog([
      {
        scopeKind: "repository",
        scopeId: "jive-sh/docs",
        provider: "static-site-host",
        resource: e.Option.some("site"),
        ref: "netlify.alt",
        connectionId: "netlify:n1",
      },
      repoBinding,
    ]);
    const resolvedById = resolveActionSchema({
      catalog: idBeatsName,
      provider: "static-site-host",
      resource: "site",
      action: "stagePreviewFiles",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(resolvedById, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("cloudflare"));
  });

  test("ambiguous same-rank bindings fall back cleanly to org default, while inactive or non-providing bindings refuse", () => {
    const ambiguous = staticSiteCatalog([
      repoBinding,
      {
        scopeKind: "repository",
        scopeId: "9999999999",
        provider: "static-site-host",
        resource: e.Option.none(),
        ref: "netlify.alt",
        connectionId: "netlify:n1",
      },
    ]);
    const fallback = resolveActionSchema({
      catalog: ambiguous,
      provider: "static-site-host",
      resource: "site",
      action: "get",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(fallback, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("github"));

    const agreeing = staticSiteCatalog([repoBinding, { ...repoBinding, scopeId: "2222222222" }]);
    const agreed = resolveActionSchema({
      catalog: agreeing,
      provider: "static-site-host",
      resource: "site",
      action: "stagePreviewFiles",
      maybeConnector: e.Option.none(),
      maybeWorkflow: e.Option.none(),
      callerKind: "ci",
    });
    expect(e.Result.map(agreed, ({ connector }) => connector.connector)).toEqual(e.Result.succeed("cloudflare"));

    const disconnected = staticSiteCatalog([
      {
        scopeKind: "repository",
        scopeId: "1444982662",
        provider: "static-site-host",
        resource: e.Option.none(),
        ref: "vercel.gone",
        connectionId: "vercel:v1",
      },
    ]);
    expect(
      resolveActionSchema({
        catalog: disconnected,
        provider: "static-site-host",
        resource: "site",
        action: "get",
        maybeConnector: e.Option.none(),
        maybeWorkflow: e.Option.none(),
        callerKind: "ci",
      }),
    ).toEqual(e.Result.fail('bound connection "vercel.gone" for repository "1444982662" is not active on jive-sh'));

    const missingResource = staticSiteCatalog([
      {
        scopeKind: "repository",
        scopeId: "1444982662",
        provider: "static-site-host",
        resource: e.Option.none(),
        ref: "github.default",
        connectionId: "github:gh1",
      },
    ]);
    expect(
      resolveActionSchema({
        catalog: missingResource,
        provider: "static-site-host",
        resource: "domain",
        action: "get",
        maybeConnector: e.Option.none(),
        maybeWorkflow: e.Option.none(),
        callerKind: "ci",
      }),
    ).toEqual(e.Result.fail('bound connection "github.default" does not provide static-site-host.domain'));
  });
});

describe("dynamic Tab completion for jive org", () => {
  test("Tab distinguishes generated metric names from a catalog with only wire names", () => {
    const typed = ["observability.metric"];
    const maple = e.Option.getOrThrow(e.Array.findFirst(catalog.connectors, (connector) => connector.connector === "maple"));
    const provider = e.Option.getOrThrow(e.Array.findFirst(maple.providers, (entry) => entry.provider === "observability"));
    const metric = e.Option.getOrThrow(e.Array.findFirst(provider.resourceTypes, (entry) => entry.name === "metric"));
    const resource = {
      ...metric,
      parent: { type: "object", value: {} },
      cli: {
        name: "metric",
        actions: {
          create: { name: "create", args: { namespace: "namespace" } },
          get: { name: "get", args: { id: "id" } },
          list: { name: "list", args: {} },
          update: { name: "update", args: { id: "id" } },
          remove: { name: "remove", args: { id: "id" } },
          ingestBatch: { name: "ingest-batch", args: { id: "id", samples: "samples", dryRun: "dry-run" } },
        },
      },
    };
    const generated = { ...catalog, connectors: [{ ...maple, providers: [{ ...provider, resourceTypes: [resource] }] }] };
    expect(completeOnWords({ catalog: generated, typed, current: "" })).toEqual(["create", "get", "ingest-batch", "list", "remove", "update"]);
    const flags = completeOnWords({ catalog: generated, typed: [...typed, "ingest-batch"], current: "--" });
    expect(flags).toContain("--dry-run");
    expect(flags).not.toContain("--dryRun");
    expect(completeOnWords({ catalog: generated, typed: [...typed, "ingestBatch", "--dry-run"], current: "" })).toEqual(["false", "true"]);
  });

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
    expect(completeConnectWords({ catalog, typed: ["github"], current: "" })).toEqual(["--input", "--method", "--resource"]);
    expect(completeConnectWords({ catalog, typed: ["github", "--method"], current: "" })).toEqual(["custom-app", "jive-app", "personal-account"]);
    expect(completeConnectWords({ catalog, typed: ["github", "--method", "personal-account"], current: "" })).toEqual(["--input", "--resource"]);
    expect(completeConnectWords({ catalog, typed: ["github", "--method", "personal-account", "--input"], current: "" })).toEqual(["scope="]);
    expect(completeConnectWords({ catalog, typed: ["github", "--method", "jive-app", "--input"], current: "" })).toEqual([]);
    expect(completeConnectWords({ catalog, typed: ["maple", "--method"], current: "" })).toEqual(["default"]);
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

  interface PromptScript {
    readonly interactive: boolean;
    readonly choices: ReadonlyArray<e.Option.Option<string>>;
    readonly answers: ReadonlyArray<string>;
  }
  const NON_INTERACTIVE_PROMPT: PromptScript = { interactive: false, choices: [], answers: [] };
  interface HarnessState {
    readonly mode: "user" | "pipeline" | "signedOut";
    readonly env: Readonly<Record<string, string>>;
    readonly maybeJob: e.Option.Option<CiJobSession>;
    readonly afterDiscovery: "unchanged" | "expired" | "refused";
    readonly stdinText: string;
    readonly maybeOnReply: e.Option.Option<OnResult>;
    readonly maybeWorkflowRefusal: e.Option.Option<string>;
    readonly maybeWorkflowServer: e.Option.Option<ReturnType<typeof fakeServers>>;
    readonly withWorkflowClient: boolean;
    readonly changeSessionAfter: e.Option.Option<number>;
    readonly sessionReset: boolean;
    readonly connectReply: ConnectResult;
    /** What each poll answers, the last one from then on. */
    readonly pollReplies: ReadonlyArray<ConnectResult>;
    readonly prompt: PromptScript;
    readonly discoveredCatalog: DiscoveredCatalog;
    readonly maybeOrganizationIdentity: e.Option.Option<OrganizationIdentity>;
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
  const SIGNED_IN: HarnessState = {
    mode: "user",
    env: {},
    maybeJob: e.Option.none(),
    afterDiscovery: "unchanged",
    stdinText: "",
    maybeOnReply: e.Option.none(),
    maybeWorkflowRefusal: e.Option.none(),
    maybeWorkflowServer: e.Option.none(),
    withWorkflowClient: false,
    changeSessionAfter: e.Option.none(),
    sessionReset: false,
    connectReply: connected,
    pollReplies: [connected],
    prompt: NON_INTERACTIVE_PROMPT,
    discoveredCatalog: catalog,
    maybeOrganizationIdentity: e.Option.none(),
  };
  const job: CiJobSession = {
    organization: "jive-sh",
    url: "https://jive-sh.convex.cloud",
    sessionToken: "ci-job-secret",
    expiresAt: Date.now() + 3_600_000,
  };
  const AS_JOB: HarnessState = { ...SIGNED_IN, env: { GITHUB_ACTIONS: "true" }, maybeJob: e.Option.some(job) };

  const workflowPackage = "jive-agentic-workflow-release";
  const installed = [
    { name: "release", packageName: workflowPackage, version: "1.0.0" },
    { name: "outdated", packageName: workflowPackage, version: "0.8.0" },
  ];
  const snapshot: CompletionSnapshot = {
    organizations: ["jive-sh"],
    catalog,
    workflows: installed,
    index: {
      format: 1,
      packages: [
        {
          kind: "connector",
          name: "jive-connector-sentry",
          version: "1.0.0",
          methods: [{ id: "oauth", inputs: [{ name: "mode", input: { _tag: "Choice", options: ["auto", "manual"] } }] }],
        },
        { kind: "connector", name: "jive-connector-maple", version: "2.0.0", methods: [] },
        {
          kind: "workflow",
          name: "jive-agentic-workflow-other",
          version: "1.0.0",
          workflows: [
            { name: "ambiguous", inputs: [{ name: "hidden", input: { _tag: "Number" } }] },
            { name: "release", inputs: [{ name: "wrongPackage", input: { _tag: "FreeText" } }] },
          ],
        },
        {
          kind: "workflow",
          name: workflowPackage,
          version: "1.0.0",
          workflows: [
            {
              name: "release",
              inputs: [
                { name: "dryRun", input: { _tag: "Boolean" } },
                { name: "region", input: { _tag: "Choice", options: ["eu", "us"] } },
              ],
            },
            { name: "ambiguous", inputs: [{ name: "other", input: { _tag: "FreeText" } }] },
            { name: "preview", inputs: [{ name: "limit", input: { _tag: "Number" } }] },
            { name: "outdated", inputs: [{ name: "newField", input: { _tag: "Json" } }] },
          ],
        },
      ],
    },
  };

  async function runOrgCli(args: ReadonlyArray<string>, state: HarnessState) {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const logs: Array<string> = [];
    const connect: Array<unknown> = [];
    const poll: Array<unknown> = [];
    const disconnect: Array<unknown> = [];
    const invokeUser: Array<unknown> = [];
    const invokeCi: Array<unknown> = [];
    const promptQuestions: Array<{ readonly question: string; readonly maybeOptions: e.Option.Option<ReadonlyArray<string>>; readonly secret: boolean }> = [];
    const calls = {
      connect,
      poll,
      disconnect,
      invokeUser,
      invokeCi,
      promptQuestions,
      discoverCi: 0,
      discoverUser: 0,
      workflowReads: 0,
      oidc: 0,
      userReads: 0,
      userChecks: 0,
    };
    let choiceIndex = 0;
    let answerIndex = 0;
    const promptScript = state.prompt;
    const fakePrompt = TerminalPromptImpl.mockLayer({
      *isInteractive() {
        return promptScript.interactive;
      },
      *ask(question) {
        promptQuestions.push({ question, maybeOptions: e.Option.none(), secret: false });
        if (!promptScript.interactive) return yield* new NoTerminalToAsk();
        return e.Option.getOrElse(e.Array.get(promptScript.answers, answerIndex++), () => "");
      },
      *askSecret(question) {
        promptQuestions.push({ question, maybeOptions: e.Option.none(), secret: true });
        if (!promptScript.interactive) return yield* new NoTerminalToAsk();
        return e.Option.getOrElse(e.Array.get(promptScript.answers, answerIndex++), () => "");
      },
      *choose({ question, options }) {
        promptQuestions.push({ question, maybeOptions: e.Option.some(options), secret: false });
        if (!promptScript.interactive) return yield* new NoTerminalToAsk();
        return e.Option.getOrElse(e.Array.get(promptScript.choices, choiceIndex++), () => e.Option.none());
      },
    });

    const fakeSession = SessionImpl.mockLayer({
      *currentUser() {
        calls.userReads += 1;
        if (e.Option.exists(state.changeSessionAfter, (after) => calls.userReads > after)) {
          return e.Option.some({ sessionToken: "replacement-secret", expiresAt: Date.now() + 3_600_000 });
        }
        return state.mode === "user" ? e.Option.some({ sessionToken: "user-tok-secret", expiresAt: Date.now() + 3_600_000 }) : e.Option.none();
      },
      *currentCiJob(organization) {
        expect(organization).toBe("jive-sh");
        if (calls.discoverCi > 0 && state.afterDiscovery === "expired") return e.Option.none();
        return e.Option.filter(state.maybeJob, (session) => session.organization === organization);
      },
      *currentPipeline() {
        return state.mode === "pipeline" ? e.Option.some({ sessionToken: "ci-pipeline-secret", expiresAt: Date.now() + 3_600_000 }) : e.Option.none();
      },
      *checkWithServer(session) {
        calls.userChecks += 1;
        if (state.sessionReset) return e.Option.none();
        return e.Option.some({ username: "alex", session });
      },
    });

    const fakeServer = JiveServerImpl.mockLayer({
      *listOrganizationWorkflows() {
        calls.workflowReads += 1;
        if (e.Option.isSome(state.maybeWorkflowRefusal)) {
          return yield* new JiveServerRefused({ call: "workflowView:list", reason: state.maybeWorkflowRefusal.value });
        }
        return installed;
      },
      *organizationIdentity() {
        return state.maybeOrganizationIdentity;
      },
      *discoverOrganizationConnectors() {
        calls.discoverUser += 1;
        return state.discoveredCatalog;
      },
      *discoverOrganizationConnectorsAsCi(input) {
        calls.discoverCi += 1;
        expect(input).toEqual({ organization: "jive-sh", session: job });
        return state.discoveredCatalog;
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
        if (e.Option.isSome(state.maybeOnReply)) return state.maybeOnReply.value;
        return {
          status: "answered",
          connection: { ref: "maple.prod", connector: "maple", id: "prod", mount: "maple", connectionId: "maple:c1", source: "default" },
          result: { status: "ok", echo: input.args },
        } satisfies OnResult;
      },
      *invokeOrganizationConnectorAsCi(input) {
        calls.invokeCi.push(input);
        if (state.afterDiscovery === "refused") {
          return yield* new JiveServerRefused({ call: "connectors:on", reason: "The job session has ended." });
        }
        if (e.Option.isSome(state.maybeOnReply)) return state.maybeOnReply.value;
        return {
          status: "answered",
          connection: { ref: "maple.prod", connector: "maple", id: "prod", mount: "maple", connectionId: "maple:c1", source: "binding" },
          result: { status: "ingested", count: 1 },
        } satisfies OnResult;
      },
    });

    const fakePipelineIdentity = GitHubActionsIdentityImpl.mockLayer({
      *idToken(audience: string) {
        calls.oidc += 1;
        return `oidc-secret-token-for-${audience}`;
      },
    });

    const host = e.Layer.effect(
      OSPlatform,
      e.Effect.gen(function* () {
        const real = yield* OSPlatform;
        return Object.assign(Object.create(real), {
          *readEnv(name: string) {
            return e.Record.get(state.env, name);
          },
        });
      }),
    ).pipe(e.Layer.provide(OSPlatformImpl.Layer));

    const exit = await e.Effect.runPromise(
      e.pipe(
        Cli.run(jive, { version: "0.0.0-test" }),
        e.Effect.provide(state.withWorkflowClient ? workflowClient(e.Option.getOrThrow(state.maybeWorkflowServer).layer) : e.Layer.empty),
        e.Effect.provide(
          e.Logger.layer([
            e.Logger.make(({ message }) => {
              logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
            }),
          ]),
        ),
        e.Effect.provide(
          e.pipe(
            OrgConnectorsImpl.Layer,
            e.Layer.provideMerge(fakeSession),
            e.Layer.provideMerge(
              e.Option.match(state.maybeWorkflowServer, {
                onNone: () => fakeServer,
                onSome: ({ layer }) => e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer)),
              }),
            ),
            e.Layer.provideMerge(fakePipelineIdentity),
            e.Layer.provideMerge(fakePrompt),
          ),
        ),
        e.Effect.provide(
          DaemonClientImpl.mockLayer({
            *completions(request) {
              if (e.Option.contains(e.Option.fromUndefinedOr(request.organization), "offline")) return yield* new DaemonNotRunning({ socketPath: "/missing" });
              if (state.mode !== "user") return { index: snapshot.index, organizations: [] };
              return e.Option.contains(e.Option.fromUndefinedOr(request.organization), "jive-sh")
                ? snapshot
                : { index: snapshot.index, organizations: snapshot.organizations };
            },
          }),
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

    if (e.Option.contains(e.Array.head(args), "--compgen")) expect(calls.discoverUser + calls.discoverCi + calls.workflowReads).toBe(0);
    const combined = stdout.join("") + stderr.join("") + logs.join("\n");
    expect(combined).not.toContain("user-tok-secret");
    expect(combined).not.toContain("ci-pipeline-secret");
    expect(combined).not.toContain("ci-job-secret");
    expect(calls.oidc).toBe(0);
    expect(combined).not.toContain("oidc-secret-token");
    return { stdout: stdout.join(""), stderr: stderr.join(""), logs, exit, calls };
  }

  /** What the command failed with; nothing when it succeeded. */
  const errorsOf = (exit: e.Exit.Exit<void, unknown>) => e.Option.toArray(e.Exit.findErrorOption(exit));
  const only = (kind: new (...args: Array<never>) => unknown) => [expect.any(kind)];

  test("connectors prints installed connectors and active connections; connector install/uninstall do not exist", async () => {
    const listed = await runOrgCli(["org", "jive-sh", "connectors"], SIGNED_IN);
    expect(listed.exit).toEqual(e.Exit.void);
    expect(listed.logs.join("\n")).toContain("maple (Maple) [observability]");
    expect(listed.logs.join("\n")).toContain("maple.prod — Maple Prod");
    expect(listed.logs.join("\n")).toContain("[default: observability]");

    const asJson = await runOrgCli(["org", "jive-sh", "connectors", "--json"], SIGNED_IN);
    expect(asJson.exit).toEqual(e.Exit.void);
    expect(JSON.parse(asJson.stdout)).toMatchObject({ status: "discovered", organization: "jive-sh" });
    expect(JSON.parse(asJson.stdout)).not.toHaveProperty("declaredResources");

    const resource = { provider: "git-host", resourceType: "organization", connectorMount: "github", id: "jive-sh" };
    const withDeclarations = await runOrgCli(["org", "jive-sh", "connectors", "--json"], {
      ...SIGNED_IN,
      discoveredCatalog: { ...catalog, declaredResources: [{ ...resource, name: e.Option.none(), immutableId: e.Option.some("123") }] },
    });
    expect(withDeclarations.exit).toEqual(e.Exit.void);
    expect(JSON.parse(withDeclarations.stdout)).toMatchObject({ declaredResources: [{ ...resource, immutableId: "123" }] });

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

    const deviceFlow = await runOrgCli(["org", "jive-sh", "connect", "maple", "prod", "--input", "region=us"], {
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

  test("connect handles multi-option --method, interactive picker, non-interactive refusal, option inputs, and empty userCode URL", async () => {
    // Non-interactive without --method refuses with valid --method IDs.
    const nonInteractive = await runOrgCli(["org", "jive-sh", "connect", "github"], SIGNED_IN);
    expect(errorsOf(nonInteractive.exit)).toEqual([
      expect.objectContaining({
        _tag: "BadArgumentError",
        argument: "--method",
        reason: expect.stringContaining("personal-account, jive-app, custom-app"),
      }),
    ]);
    expect(nonInteractive.calls.connect).toHaveLength(0);

    // Unknown --method refuses with valid --method IDs.
    const unknownMethod = await runOrgCli(["org", "jive-sh", "connect", "github", "--method", "bogus"], SIGNED_IN);
    expect(errorsOf(unknownMethod.exit)).toEqual([
      expect.objectContaining({
        _tag: "BadArgumentError",
        argument: "--method",
        reason: expect.stringContaining("personal-account, jive-app, custom-app"),
      }),
    ]);
    expect(unknownMethod.calls.connect).toHaveLength(0);

    // Explicit --method jive-app forwards method and prints clean one-line link when userCode is empty.
    const appInstallUrl = "https://github.com/apps/jive-sh/installations/new?state=abc";
    const appFlow = await runOrgCli(["org", "jive-sh", "connect", "github", "--method", "jive-app"], {
      ...SIGNED_IN,
      connectReply: {
        status: "waiting",
        connector: "github",
        mount: "github",
        id: "default",
        ref: "github.default",
        requestId: "req-gh-1",
        step: {
          kind: "device-code",
          verificationUrl: "https://github.com/apps/jive-sh/installations/new",
          verificationUrlComplete: e.Option.some(appInstallUrl),
          userCode: "",
          expiresAt: Date.now() + 60_000,
          pollAfterMs: 1,
        },
      },
      pollReplies: [
        {
          status: "connected",
          connector: "github",
          mount: "github",
          id: "default",
          ref: "github.default",
          connectionId: "github:g2",
          account: { id: "g-2", name: "jive-sh (GitHub App)" },
        },
      ],
    });
    expect(appFlow.exit).toEqual(e.Exit.void);
    expect(appFlow.calls.connect).toMatchObject([{ connector: "github", maybeMethod: e.Option.some("jive-app"), inputs: {} }]);
    expect(appFlow.logs).toContain(`Open ${appInstallUrl} to finish connecting github.default.`);
    expect(appFlow.logs.join("\n")).not.toContain("with code");

    // Interactive TTY without --method prompts with label + description and then prompts for selected option's inputs.
    const interactiveFlow = await runOrgCli(["org", "jive-sh", "connect", "github"], {
      ...SIGNED_IN,
      prompt: {
        interactive: true,
        choices: [e.Option.some("Personal account (personal-account) — Connect your personal GitHub account via OAuth device code."), e.Option.some("repo")],
        answers: [],
      },
    });
    expect(interactiveFlow.exit).toEqual(e.Exit.void);
    expect(interactiveFlow.calls.promptQuestions).toEqual([
      {
        question: "How would you like to connect GitHub?",
        maybeOptions: e.Option.some([
          "Personal account (personal-account) — Connect your personal GitHub account via OAuth device code.",
          "Jive GitHub App (jive-app) — Install the Jive GitHub App on your repositories.",
          "Custom GitHub App (custom-app) — Connect your organization's own GitHub App.",
        ]),
        secret: false,
      },
      {
        question: "GitHub scope:",
        maybeOptions: e.Option.some(["repo", "read"]),
        secret: false,
      },
    ]);
    expect(interactiveFlow.calls.connect).toMatchObject([{ connector: "github", maybeMethod: e.Option.some("personal-account"), inputs: { scope: "repo" } }]);

    // Non-interactive with --method personal-account missing required input refuses clearly.
    const missingInput = await runOrgCli(["org", "jive-sh", "connect", "github", "--method", "personal-account"], SIGNED_IN);
    expect(errorsOf(missingInput.exit)).toEqual([
      expect.objectContaining({
        _tag: "BadArgumentError",
        argument: "--input",
        reason: expect.stringContaining("--input scope=<repo|read>"),
      }),
    ]);
    expect(missingInput.calls.connect).toHaveLength(0);
  });

  test("connect renders guided instructions, masks secrets with askSecret, reads @file inputs, skips optional inputs, and accepts 16 KiB values", async () => {
    const pemContent = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(3200)}\n-----END PRIVATE KEY-----\n`;
    const pemFile = path.join(scratch, "custom-app.pem");
    writeFileSync(pemFile, pemContent, "utf8");

    // Non-interactive with --input privateKey=@<path> reads the PEM file (> 2048 chars) and omits optional webhookSecret cleanly.
    const nonInteractiveDirect = await runOrgCli(
      ["org", "jive-sh", "connect", "github", "--method", "custom-app", "--input", "appId=12345", "--input", `privateKey=@${pemFile}`],
      SIGNED_IN,
    );
    expect(nonInteractiveDirect.exit).toEqual(e.Exit.void);
    expect(nonInteractiveDirect.calls.connect).toMatchObject([
      {
        connector: "github",
        maybeMethod: e.Option.some("custom-app"),
        inputs: { appId: "12345", privateKey: pemContent },
      },
    ]);

    // Interactive mode prints instructions + field descriptions, uses askSecret for secret fields, reads @<path>, and allows skipping optional webhookSecret.
    const interactiveGuided = await runOrgCli(["org", "jive-sh", "connect", "github", "--method", "custom-app"], {
      ...SIGNED_IN,
      prompt: {
        interactive: true,
        choices: [],
        answers: ["67890", `@${pemFile}`, ""],
      },
    });
    expect(interactiveGuided.exit).toEqual(e.Exit.void);
    expect(interactiveGuided.logs.join("\n")).toContain("https://org-uuid.org.jive.sh/connectors/github/webhook");
    expect(interactiveGuided.logs.join("\n")).toContain("Numeric App ID from GitHub App settings.");
    expect(interactiveGuided.calls.promptQuestions).toEqual([
      { question: "GitHub GitHub App ID:", maybeOptions: e.Option.none(), secret: false },
      { question: "GitHub Private key (.pem):", maybeOptions: e.Option.none(), secret: true },
      { question: "GitHub Webhook secret (optional, press Enter to skip):", maybeOptions: e.Option.none(), secret: true },
    ]);
    expect(interactiveGuided.calls.connect).toMatchObject([
      {
        connector: "github",
        maybeMethod: e.Option.some("custom-app"),
        inputs: { appId: "67890", privateKey: pemContent },
      },
    ]);

    // Rejects values > 16 KiB.
    const oversized = validateConnectInputs({ inputs: [{ name: "privateKey", input: { _tag: "FreeText" } }] }, { privateKey: "X".repeat(16_385) });
    expect(e.Result.isFailure(oversized)).toBe(true);
  });

  test("connect substitutes concrete <org-uuid>.org.jive.sh webhook URL when org identity is known and falls back when absent", async () => {
    const orgUuid = "11111111-2222-4333-8444-555555555555";
    const orgDomain = `${orgUuid}.org.jive.sh`;
    const placeholderInstructions =
      "1. Create a GitHub App.\n2. Set Webhook URL to https://<org-uuid>.org.jive.sh/connectors/github/webhook.\n3. Verify https://<org-uuid>.org.jive.sh/connectors/github/webhook.";

    // Pure helper unit assertions: concrete domain, {{webhookUrl}}, absent fallback, and refusal of .convex.site.
    expect(
      renderConnectInstructionsForDisplay({
        instructions: placeholderInstructions,
        mount: "github",
        maybeDomain: e.Option.some(orgDomain),
      }),
    ).toBe(
      `1. Create a GitHub App.\n2. Set Webhook URL to https://${orgDomain}/connectors/github/webhook.\n3. Verify https://${orgDomain}/connectors/github/webhook.`,
    );
    expect(
      renderConnectInstructionsForDisplay({
        instructions: "Set Webhook URL to {{webhookUrl}}.",
        mount: "github",
        maybeDomain: e.Option.some(orgDomain),
      }),
    ).toBe(`Set Webhook URL to https://${orgDomain}/connectors/github/webhook.`);
    expect(
      renderConnectInstructionsForDisplay({
        instructions: placeholderInstructions,
        mount: "github",
        maybeDomain: e.Option.none(),
      }),
    ).toBe(placeholderInstructions);
    expect(
      renderConnectInstructionsForDisplay({
        instructions: placeholderInstructions,
        mount: "github",
        maybeDomain: e.Option.some("happy-otter-123.convex.site"),
      }),
    ).toBe(placeholderInstructions);

    const placeholderCatalog: DiscoveredCatalog = {
      ...catalog,
      connectors: catalog.connectors.map((entry) =>
        entry.connector !== "github"
          ? entry
          : {
              ...entry,
              connectOptions: e.Option.map(entry.connectOptions, (options) =>
                options.map((option) => (option.id !== "custom-app" ? option : { ...option, instructions: placeholderInstructions })),
              ),
            },
      ),
    };

    const pemFile = path.join(scratch, "placeholder-app.pem");
    writeFileSync(pemFile, "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n", "utf8");

    const withConcreteDomain = await runOrgCli(["org", "jive-sh", "connect", "github", "--method", "custom-app"], {
      ...SIGNED_IN,
      discoveredCatalog: placeholderCatalog,
      maybeOrganizationIdentity: e.Option.some({ uuid: orgUuid, domain: orgDomain }),
      prompt: {
        interactive: true,
        choices: [],
        answers: ["12345", `@${pemFile}`, ""],
      },
    });
    expect(withConcreteDomain.exit).toEqual(e.Exit.void);
    expect(withConcreteDomain.logs.join("\n")).toContain(`https://${orgDomain}/connectors/github/webhook`);
    expect(withConcreteDomain.logs.join("\n")).not.toContain("<org-uuid>.org.jive.sh");

    const withoutIdentity = await runOrgCli(["org", "jive-sh", "connect", "github", "--method", "custom-app"], {
      ...SIGNED_IN,
      discoveredCatalog: placeholderCatalog,
      maybeOrganizationIdentity: e.Option.none(),
      prompt: {
        interactive: true,
        choices: [],
        answers: ["12345", `@${pemFile}`, ""],
      },
    });
    expect(withoutIdentity.exit).toEqual(e.Exit.void);
    expect(withoutIdentity.logs.join("\n")).toContain("https://<org-uuid>.org.jive.sh/connectors/github/webhook");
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

  describe("connector action approvals", () => {
    const challengeId = "tfa_86242adf-1377-4cff-b8d4-8d135313a640";
    const challenge = {
      status: "two_factor_required",
      challengeId,
      challengeNonce: "private-nonce",
      webAuthnChallenge: e.Option.some("private-passkey"),
      argsHash: "private-hash",
      reason: "private reason",
      actor: "human",
      provider: "observability",
      resourceType: "monitor",
      connectorMount: "datadog",
      instance: "staging",
      permission: "read",
      functionName: "list",
      changeSummary: "List monitors",
      actionLabel: "List",
      resourceTypeLabel: "Monitor",
      targetLabel: "Staging",
      deviceId: e.Option.none(),
      description: e.Option.none(),
      expiresAt: Date.now() + 60_000,
      connection: { ref: "datadog.staging", connector: "datadog", id: "staging", mount: "datadog", connectionId: "c1", source: "explicit" },
    } satisfies OnResult;

    const list = (state: HarnessState, id: string) =>
      runOrgCli(["org", "jive-sh", "on", "observability.monitor", "list", "--connector", "datadog.staging", "--namespace", "prod"], {
        ...state,
        maybeOnReply: e.Option.some({ ...challenge, challengeId: id }),
      });

    test("a human sees only a validated request ID and the action stops", async () => {
      for (const [id, cause] of [
        [challengeId, `This action requires approval. Request ID: ${challengeId}.`],
        [challengeId + "\nprivate-injection", "The organization returned an invalid approval request ID."],
      ] as const) {
        const outcome = await list(SIGNED_IN, id);
        expect(errorsOf(outcome.exit)).toEqual([expect.objectContaining({ _tag: "BadPreconditionsError", cause })]);
        expect(outcome.calls.invokeUser).toHaveLength(1);
        expect(outcome.calls.invokeCi).toHaveLength(0);
        expect(outcome.stdout).toBe("");
        expect(JSON.stringify([errorsOf(outcome.exit), outcome.stderr, outcome.logs])).not.toContain("private");
      }
    });

    test("a CI job never retries an approval challenge or prints its contents", async () => {
      const outcome = await runOrgCli(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--input", "-"], {
        ...AS_JOB,
        stdinText: JSON.stringify({ samples: [{ name: "cpu", value: 0.9 }] }),
        maybeOnReply: e.Option.some(challenge),
      });
      expect(errorsOf(outcome.exit)).toEqual([
        expect.objectContaining({ _tag: "BadPreconditionsError", cause: "This action requires approval. The CI job cannot approve it." }),
      ]);
      expect(outcome.calls.invokeCi).toHaveLength(1);
      expect(outcome.calls.invokeUser).toHaveLength(0);
      expect(outcome.stdout).toBe("");
      const output = JSON.stringify([errorsOf(outcome.exit), outcome.stderr, outcome.logs]);
      expect(output).not.toContain(challengeId);
      expect(output).not.toContain("private");
    });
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

  test("a job uses its organization session for discovery and invocation, even with a personal session saved", async () => {
    const ciOn = await runOrgCli(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "prod", "--input", "-"], {
      ...AS_JOB,
      stdinText: JSON.stringify({ samples: [{ name: "cpu", value: 0.9 }] }),
    });
    expect(ciOn.exit).toEqual(e.Exit.void);
    expect(ciOn.calls.discoverCi).toBe(1);
    expect(ciOn.calls.discoverUser).toBe(0);
    expect(ciOn.calls.invokeCi).toMatchObject([{ organization: "jive-sh", session: job }]);
    expect(ciOn.calls.userReads).toBe(0);
    expect(ciOn.calls.invokeUser).toHaveLength(0);
    expect(JSON.parse(ciOn.stdout)).toEqual({ status: "ingested", count: 1 });
  });

  test("only a signed-in person can choose a workflow, inspect workflows, connect or disconnect", async () => {
    const ciWorkflow = await runOrgCli(["org", "jive-sh", "on", "git-host.repository", "get", "--id", "jive-sh/jive", "--workflow", "deploy"], AS_JOB);
    expect(errorsOf(ciWorkflow.exit)).toEqual(only(BadPreconditionsError));
    expect(ciWorkflow.calls.invokeCi).toHaveLength(0);
    expect(ciWorkflow.calls.invokeUser).toHaveLength(0);

    const ciList = await runOrgCli(["org", "jive-sh", "workflows"], AS_JOB);
    expect(errorsOf(ciList.exit)).toEqual(only(BadPreconditionsError));
    expect(ciList.calls.workflowReads).toBe(0);

    const ciConnect = await runOrgCli(["org", "jive-sh", "connect", "maple"], AS_JOB);
    expect(errorsOf(ciConnect.exit)).toEqual(only(BadPreconditionsError));
    expect(ciConnect.calls.connect).toHaveLength(0);
    expect(ciConnect.calls.discoverUser).toBe(0);

    const ciDisconnect = await runOrgCli(["org", "jive-sh", "disconnect", "maple.prod"], AS_JOB);
    expect(errorsOf(ciDisconnect.exit)).toEqual(only(BadPreconditionsError));
    expect(ciDisconnect.calls.disconnect).toHaveLength(0);

    const signedOut = await runOrgCli(["org", "jive-sh", "connector", "list"], { ...SIGNED_IN, mode: "signedOut" });
    expect(errorsOf(signedOut.exit)).toEqual(only(NotLoggedInError));
  });

  const missingLoginCases: Array<{ name: string; state: HarnessState }> = [
    { name: "GitHub Actions without id-token permission", state: { ...SIGNED_IN, env: AS_JOB.env } },
    { name: "OIDC request URL only", state: { ...SIGNED_IN, env: { ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid" } } },
    { name: "OIDC request token only", state: { ...SIGNED_IN, env: { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret-token" } } },
    { name: "legacy pipeline session", state: { ...SIGNED_IN, mode: "pipeline" } },
    { name: "another organization's session", state: { ...AS_JOB, maybeJob: e.Option.some({ ...job, organization: "elsewhere" }) } },
  ];
  test.each(missingLoginCases)("$name cannot substitute for CI login", async ({ state }) => {
    const result = await runOrgCli(["org", "jive-sh", "connectors"], state);
    expect(errorsOf(result.exit)).toMatchObject([{ _tag: "BadPreconditionsError", fix: expect.stringContaining("jive login --ci") }]);
    expect(result.calls).toMatchObject({ discoverCi: 0, discoverUser: 0, userReads: 0, userChecks: 0 });
  });

  test("a supplied job session takes precedence even without GitHub environment markers", async () => {
    const result = await runOrgCli(["org", "jive-sh", "connectors"], { ...AS_JOB, env: {} });
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.calls).toMatchObject({ discoverCi: 1, discoverUser: 0, userReads: 0 });
  });

  const interruptedJobs: Array<{ afterDiscovery: "expired" | "refused"; attempts: number }> = [
    { afterDiscovery: "expired", attempts: 0 },
    { afterDiscovery: "refused", attempts: 1 },
  ];
  test.each(interruptedJobs)("a job session $afterDiscovery after discovery never triggers a retry or personal login", async ({ afterDiscovery, attempts }) => {
    const result = await runOrgCli(["org", "jive-sh", "on", "git-host.repository", "get", "--id", "jive-sh/jive"], { ...AS_JOB, afterDiscovery });
    expect(errorsOf(result.exit)).toEqual(only(BadPreconditionsError));
    expect(result.calls).toMatchObject({ discoverCi: 1, discoverUser: 0, userReads: 0, userChecks: 0 });
    expect(result.calls.invokeCi).toHaveLength(attempts);
    expect(result.calls.invokeUser).toHaveLength(0);
  });

  test("CI and workflow on commands validate action schemas against matching catalog.bindings instead of org defaults", async () => {
    const boundCatalog = staticSiteCatalog([
      {
        scopeKind: "repository",
        scopeId: "1444982662",
        provider: "static-site-host",
        resource: e.Option.none(),
        ref: "cloudflare.pages",
        connectionId: "cloudflare:cf1",
      },
      {
        scopeKind: "workflow",
        scopeId: "preview-docs",
        provider: "static-site-host",
        resource: e.Option.none(),
        ref: "cloudflare.pages",
        connectionId: "cloudflare:cf1",
      },
    ]);
    const previewInput = JSON.stringify({ id: "jive-sh-docs", files: [{ path: "/index.html", sha256: "abc123" }] });

    const ciStaged = await runOrgCli(["org", "jive-sh", "on", "static-site-host.site", "stagePreviewFiles", "--input", "-"], {
      ...AS_JOB,
      stdinText: previewInput,
      discoveredCatalog: boundCatalog,
    });
    expect(ciStaged.exit).toEqual(e.Exit.void);
    expect(ciStaged.calls.invokeCi).toMatchObject([
      {
        organization: "jive-sh",
        provider: "static-site-host",
        resource: "site",
        action: "stagePreviewFiles",
        maybeConnector: e.Option.none(),
        args: { id: "jive-sh-docs", files: [{ path: "/index.html", sha256: "abc123" }] },
      },
    ]);

    const workflowStaged = await runOrgCli(
      ["org", "jive-sh", "on", "static-site-host.site", "stagePreviewFiles", "--workflow", "preview-docs", "--input", "-"],
      {
        ...SIGNED_IN,
        stdinText: previewInput,
        discoveredCatalog: boundCatalog,
      },
    );
    expect(workflowStaged.exit).toEqual(e.Exit.void);
    expect(workflowStaged.calls.invokeUser).toMatchObject([
      {
        organization: "jive-sh",
        provider: "static-site-host",
        resource: "site",
        action: "stagePreviewFiles",
        maybeWorkflow: e.Option.some("preview-docs"),
        args: { id: "jive-sh-docs", files: [{ path: "/index.html", sha256: "abc123" }] },
      },
    ]);
  });

  test("compgen dynamically completes orgs, targets, actions, flags, and provider-filtered --connector values", async () => {
    expect((await runOrgCli(["--compgen", "org", ""], SIGNED_IN)).stdout).toBe("init\njive-sh\n");
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "on", ""], SIGNED_IN)).stdout).toBe(
      "git-host.repository\nobservability.metric\nobservability.monitor\n",
    );
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "on", "observability.monitor", "list", "--connector", ""], SIGNED_IN)).stdout).toBe(
      "datadog.staging\nmaple.prod\nmaple.staging\n",
    );
  });

  test("Tab combines public connectors with installed methods and inputs, scoped to a signed-in organization", async () => {
    const tab = async (...words: ReadonlyArray<string>) => (await runOrgCli(["--compgen", "org", "jive-sh", "connect", ...words], SIGNED_IN)).stdout;
    expect(await tab("")).toBe("datadog\ngithub\nmaple\nsentry\n");
    expect(await tab("maple", "--input", "region=")).toBe("region=eu\nregion=us\n");
    expect((await tab("maple", "--input", "region=us", "--input", "")).trim()).toBe("");
    expect(await tab("maple", "--input", "region", "=", "e")).toBe("eu\n");
    expect(await tab("sentry", "--method", "")).toBe("oauth\n");
    expect(await tab("sentry", "--input", "mode=m")).toBe("mode=manual\n");
    expect(await tab("sentry", "--input=mode=")).toBe("--input=mode=auto\n--input=mode=manual\n");
    expect((await runOrgCli(["--compgen", "org", "elsewhere", "connect", ""], SIGNED_IN)).stdout.trim()).toBe("");
    expect((await runOrgCli(["--compgen", "org", "jive-sh", "connect", ""], { ...SIGNED_IN, mode: "signedOut" })).stdout.trim()).toBe("");
  });

  test("workflow help and Tab expose only the operations with handlers", async () => {
    const command = ["org", "jive-sh", "workflow"];
    const help = await runOrgCli([...command, "--help"], SIGNED_IN);
    expect(help.exit).toEqual(e.Exit.void);
    expect(help.stdout).toContain("workflow list | workflow <workflow> get [--input <field>[=<choice>]]");
    expect(help.stdout).toContain("workflow <workflow> counts");
    expect(help.stdout).toContain("workflow <workflow> task <task-id> get");
    expect(help.stdout).not.toMatch(/task (list|create)|\b(notes|move-to)\b|--fields|--event/);
    expect(help.calls.workflowReads).toBe(0);
    const tab = async (...words: ReadonlyArray<string>) => (await runOrgCli(["--compgen", ...command, "release", ...words], SIGNED_IN)).stdout;
    expect(await tab("")).toBe("get\ncounts\ntask\n");
    expect(await tab("task", "")).toBe("");
    expect(await tab("task", "abc", "")).toBe("get\n");
    expect(await tab("task", "create", "")).toBe("");
    expect((await runOrgCli(["--compgen", ...command, "preview", ""], SIGNED_IN)).stdout).toBe("get\n");
    expect(await tab("get", "--input", "region", "=", "e")).toBe("eu\n");
  });

  test.each([
    { words: ["counts", "extra"] },
    { words: ["task"] },
    { words: ["task", "list"] },
    { words: ["task", "create", "--fields", "{}"] },
    { words: ["task", "abc", "get", "extra"] },
    { words: ["task", "abc", "workers:take"] },
    { words: ["task", "abc", "notes"] },
    { words: ["task", "abc", "move-to", "review"] },
  ])("the CLI refuses unwired $words before reading workflow data or invoking a connector", async ({ words }) => {
    const result = await runOrgCli(["org", "jive-sh", "workflow", "release", ...words], SIGNED_IN);
    expect(errorsOf(result.exit)).toEqual(only(BadArgumentError));
    if (e.Option.contains(e.Array.head(words), "task")) {
      expect(errorsOf(result.exit)).toMatchObject([{ reason: "Use jive org jive-sh workflow <workflow> task <task-id> get" }]);
    }
    expect(result.calls).toMatchObject({ workflowReads: 0, userReads: 0, userChecks: 0, discoverUser: 0, discoverCi: 0, invokeUser: [], invokeCi: [] });
  });

  test.each([{ name: "CI job", state: AS_JOB }, { name: "job without environment markers", state: { ...AS_JOB, env: {} } }, ...missingLoginCases])(
    "workflow get never falls back to a personal session for $name",
    async ({ state }) => {
      const result = await runOrgCli(["org", "jive-sh", "workflow", "release", "get"], state);
      expect(errorsOf(result.exit)).toEqual(only(BadPreconditionsError));
      expect(errorsOf(result.exit)).toMatchObject([{ cause: "Listing workflows requires a signed-in organization member. Run `jive user login` outside CI." }]);
      expect(result.calls).toMatchObject({ workflowReads: 0, userReads: 0, userChecks: 0 });
    },
  );

  test("a cached workflow cannot replace a sign-in or override a permission refusal", async () => {
    const command = ["org", "jive-sh", "workflow", "release", "get"];
    const signedOut = await runOrgCli(command, { ...SIGNED_IN, mode: "signedOut" });
    expect(errorsOf(signedOut.exit)).toEqual(only(NotLoggedInError));
    expect(signedOut.calls.workflowReads).toBe(0);
    const reason = "Only a member of this organization may read its workflows.";
    const denied = await runOrgCli(command, { ...SIGNED_IN, maybeWorkflowRefusal: e.Option.some(reason) });
    expect(errorsOf(denied.exit)).toMatchObject([{ _tag: "BadPreconditionsError", cause: reason }]);
    expect(denied.calls).toMatchObject({ workflowReads: 1, userChecks: 1, invokeUser: [], invokeCi: [] });
    expect(denied.logs.join("")).not.toContain("release (installed)");
  });

  const readCommands = [
    { words: ["counts"], path: "workflowView:counts", args: { workflow: "release" } },
    { words: ["task", "abc", "get"], path: "workflowView:task", args: { workflow: "release", task: "abc" } },
  ];
  const counts = {
    lines: [{ line: "step.build.done>end.done", tasks: 5 }],
    steps: [{ step: "build", tasks: 0 }],
    ends: [{ end: "done", tasks: 5 }],
  };
  const task = {
    workflow: "release",
    id: "abc",
    fields: { title: "Ship", labels: ["one", "two"] },
    places: [{ startedBy: "arrive", place: "end.done" }],
    files: [{ name: "report" }],
    endedAs: "done",
  };
  const countsReply = {
    ...counts,
    budgets: { agents: { inUse: 0, limit: 2 }, cpu: { inUse: 0, limit: 2 } },
    runLimit: { inProgress: 0, limit: 2, overridden: false, per: { field: "region", limit: 1 } },
  } satisfies FunctionReturnType<typeof workflowCounts>;
  const taskWithoutRuns = {
    ...task,
    createdAt: 123,
    files: [{ name: "report", ref: "private-file" }],
    stepRuns: [],
  } satisfies FunctionReturnType<typeof workflowTask>;
  // The published run type intersects every field with a model record. Exercise private run data at the HTTP boundary.
  const taskReply = {
    ...taskWithoutRuns,
    stepRuns: [
      {
        step: "build",
        status: "done",
        worker: "private-worker",
        startedAt: 124,
        call: 1,
        version: "1",
        spend: { fresh: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, costUsd: 0, compiles: 0 },
        used: { ownCpuSeconds: 0, childCpuSeconds: 0, peakMemoryMb: 0, filesWritten: 1 },
        files: ["report"],
        transcripts: [{ name: "log", ref: "private-transcript" }],
      },
    ],
  };
  const deployment = "https://jive-sh.convex.cloud";
  const command = ["org", "jive-sh", "workflow", "release"];
  const workflowServer = (reply: Response) =>
    fakeServers((request) => {
      if (request.url === `${convexUrl}/api/query` && convexCall(request).path === "organizations:list") {
        return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: deployment } }]);
      }
      return reply;
    });

  test.each(readCommands)("$words uses only the authorized organization view and emits its task data", async ({ words, path, args }) => {
    const isCounts = path === "workflowView:counts";
    const server = workflowServer(convexSuccess(isCounts ? countsReply : taskReply));
    const result = await runOrgCli([...command, ...words], { ...SIGNED_IN, maybeWorkflowServer: e.Option.some(server) });
    expect(result.exit).toEqual(e.Exit.void);
    expect(JSON.parse(result.stdout)).toEqual(isCounts ? counts : task);
    expect(result.calls).toMatchObject({ userReads: 1, userChecks: 0 });
    const sessionToken = await deriveOrgSessionToken("user-tok-secret", "jive-sh");
    expect(server.requests.map(convexCall)).toEqual([
      { path: "organizations:list", args: { sessionToken: "user-tok-secret" } },
      { path, args: { ...args, sessionToken } },
    ]);
    expect(server.requests.map(({ url }) => url)).toEqual([`${convexUrl}/api/query`, `${deployment}/api/query`]);
    expect(server.requests.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([e.Option.none(), e.Option.none()]);
    const output = result.stdout + result.stderr + result.logs.join("");
    expect(output).not.toContain(sessionToken);
    expect(output).not.toContain("private-");
  });

  test("task get shows the withdrawal end state without the private note", async () => {
    const withdrawn = { endState: "cancelled", note: "private-note", at: 140 };
    const server = workflowServer(convexSuccess({ ...taskReply, endedAs: "cancelled", withdrawn }));
    const result = await runOrgCli([...command, "task", "abc", "get"], { ...SIGNED_IN, maybeWorkflowServer: e.Option.some(server) });
    expect(result.exit).toEqual(e.Exit.void);
    expect(JSON.parse(result.stdout)).toEqual({ ...task, endedAs: "cancelled", withdrawn: { endState: "cancelled" } });
    expect(result.stdout + result.stderr + result.logs.join("")).not.toContain("private-");
  });

  test.each(readCommands)("$words cannot use a cached installation after a refusal", async ({ words, path }) => {
    for (const errorData of [
      { tag: "WorkflowAccessRefused", message: "Only a member of this organization may read its workflows." },
      { tag: "WorkflowNotRegistered", message: "workflow release is not installed in this organization" },
    ]) {
      const server = workflowServer(Response.json({ status: "error", errorMessage: "refused", errorData }, { status: 560 }));
      const result = await runOrgCli([...command, ...words], { ...SIGNED_IN, maybeWorkflowServer: e.Option.some(server) });
      expect(errorsOf(result.exit)).toMatchObject([{ _tag: "BadPreconditionsError", cause: errorData.message }]);
      expect(result.calls.userChecks).toBe(1);
      expect(result.stdout).toBe("");
      expect(server.requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", path]);
    }
  });

  test("task get refuses a missing task, a mismatched identity and malformed data", async () => {
    const missing = new Response('{"status":"success","value":null}');
    const wrongId = convexSuccess({ ...taskReply, id: "different" });
    const wrongWorkflow = convexSuccess({ ...taskReply, workflow: "other" });
    for (const reply of [missing, wrongId, wrongWorkflow, convexSuccess({ ...taskReply, fields: [] })]) {
      const server = workflowServer(reply);
      const result = await runOrgCli([...command, "task", "abc", "get"], { ...SIGNED_IN, maybeWorkflowServer: e.Option.some(server) });
      expect(errorsOf(result.exit)).toEqual(only(BadPreconditionsError));
      if (reply === missing) expect(errorsOf(result.exit)).toMatchObject([{ cause: expect.stringContaining("No such task") }]);
      if (reply === wrongId || reply === wrongWorkflow) {
        expect(errorsOf(result.exit)).toMatchObject([{ cause: expect.stringContaining("different task") }]);
      }
      expect(result.stdout).toBe("");
      expect(server.requests).toHaveLength(2);
    }
  });

  test("counts refuses invalid totals and accepts empty breakdowns", async () => {
    const empty = { lines: [], steps: [], ends: [] };
    for (const value of [empty, { ...counts, steps: [{ step: "build", tasks: -1 }] }, { ...counts, ends: "invalid" }]) {
      const server = workflowServer(convexSuccess({ ...countsReply, ...value }));
      const result = await runOrgCli([...command, "counts"], { ...SIGNED_IN, maybeWorkflowServer: e.Option.some(server) });
      if (value === empty) {
        expect(result.exit).toEqual(e.Exit.void);
        expect(JSON.parse(result.stdout)).toEqual(empty);
      } else {
        expect(errorsOf(result.exit)).toEqual(only(BadPreconditionsError));
        expect(result.stdout).toBe("");
      }
    }
  });

  test.each(readCommands)("$words rejects credential echoes in results and refusals", async ({ words, path }) => {
    for (const token of ["user-tok-secret", await deriveOrgSessionToken("user-tok-secret", "jive-sh")]) {
      const answer =
        path === "workflowView:counts" ? { ...counts, lines: [{ line: token, tasks: 1 }] } : { ...task, fields: { nested: [{ [token]: "echo" }] } };
      for (const reply of [convexSuccess(answer), Response.json({ status: "error", errorMessage: `rejected ${token}` })]) {
        const server = workflowServer(reply);
        const result = await runOrgCli([...command, ...words], { ...SIGNED_IN, maybeWorkflowServer: e.Option.some(server) });
        expect(errorsOf(result.exit)).toMatchObject([{ _tag: "BadPreconditionsError", cause: "The server returned a credential in its reply." }]);
        expect(result.stdout + result.stderr + result.logs.join("")).not.toContain(token);
        expect(result.stdout).toBe("");
      }
    }
  });

  test.each(readCommands)("$words requires a personal session before contacting any server", async ({ words }) => {
    for (const state of [AS_JOB, { ...AS_JOB, env: {} }, ...missingLoginCases.map((row) => row.state), { ...SIGNED_IN, mode: "signedOut" as const }]) {
      const server = workflowServer(convexSuccess({}));
      const result = await runOrgCli([...command, ...words], { ...state, maybeWorkflowServer: e.Option.some(server) });
      const signedOut = state.mode === "signedOut";
      expect(errorsOf(result.exit)).toEqual(only(signedOut ? NotLoggedInError : BadPreconditionsError));
      expect(result.calls).toMatchObject({ userReads: signedOut ? 1 : 0, userChecks: 0 });
      expect(server.requests).toEqual([]);
    }
  });

  const taskList = ["task", "list"];
  const taskNotes = ["task", "id-with=opaque-value", "notes"];
  const newest = { id: "z", fields: { title: "Ship\u001b[2J" }, at: { manual: "review" } };
  const oldest = { id: "a", fields: {}, at: { end: "published" }, endedAs: "published" };
  const note = { workflow: "release", at: 1000, note: "first\nsecond\u202e" };
  const noteLine = 'At 1970-01-01T00:00:01.000Z  "first\\nsecond\\u202e"';
  const pageCommands = [
    {
      words: taskList,
      path: "workflowView:tasks",
      args: { workflow: "release" },
      first: newest,
      last: oldest,
      output: ['Task "z"  Manual queue for "review"  Fields {"title":"Ship\\u001b[2J"}', 'Task "a"  End "published"  Ended as "published"  Fields {}'],
      empty: "No tasks in this workflow",
    },
    {
      words: taskNotes,
      path: "workflowView:taskNotes",
      args: { workflow: "release", task: "id-with=opaque-value" },
      first: note,
      last: note,
      output: [noteLine, noteLine],
      empty: "No notes for this task",
    },
  ];
  const more = (page: ReadonlyArray<unknown>, continueCursor = "opaque+/=") => convexSuccess({ page, continueCursor, isDone: false });
  const done = (page: ReadonlyArray<unknown>) => convexSuccess({ page, continueCursor: "", isDone: true });
  const accessRefused = () =>
    Response.json({ status: "error", errorMessage: "private diagnostic", errorData: { tag: "WorkflowAccessRefused" } }, { status: 560 });

  async function runPages(words: ReadonlyArray<string>, replies: ReadonlyArray<Response>, state = SIGNED_IN) {
    let index = 0;
    const server = fakeServers((request) => {
      if (request.url === convexUrl + "/api/query" && convexCall(request).path === "organizations:list") {
        return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: deployment } }]);
      }
      return e.Option.getOrThrow(e.Array.get(replies, index++));
    });
    const result = await runOrgCli([...command, ...words], { ...state, withWorkflowClient: true, maybeWorkflowServer: e.Option.some(server) });
    const token = await deriveOrgSessionToken("user-tok-secret", "jive-sh");
    const visible = result.stdout + result.stderr + result.logs.join("") + JSON.stringify(errorsOf(result.exit));
    expect(visible).not.toContain("user-tok-secret");
    expect(visible).not.toContain(token);
    expect(visible).not.toContain("private diagnostic");
    expect(result.calls).toMatchObject({ workflowReads: 0, discoverUser: 0, discoverCi: 0, invokeUser: [], invokeCi: [] });
    return { ...result, requests: server.requests, token };
  }

  test.each(pageCommands)("$words emits complete, quoted rows in server order, including identical notes on distinct pages", async (entry) => {
    const { words, path, args, first, last, output } = entry;
    const result = await runPages(words, [more([first]), more([], "next"), done([last])]);
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.stdout).toBe(output.join("\n") + "\n");
    expect(result.stderr + result.logs.join("")).not.toContain(e.Option.getOrThrow(e.Array.head(output)));
    expect(result.calls).toMatchObject({ userReads: 7, userChecks: 0 });
    const page = (cursor: unknown) => ({ path, args: { ...args, sessionToken: result.token, paginationOpts: { numItems: 50, cursor } } });
    expect(result.requests.map(convexCall)).toEqual([
      { path: "organizations:list", args: { sessionToken: "user-tok-secret" } },
      page(e.Option.getOrNull(e.Option.none())),
      page("opaque+/="),
      page("next"),
    ]);
    const pageUrl = deployment + "/api/query";
    expect(result.requests.map(({ url }) => url)).toEqual([convexUrl + "/api/query", pageUrl, pageUrl, pageUrl]);
    expect(result.requests.every(({ maybeAuthorization }) => e.Option.isNone(maybeAuthorization))).toBe(true);
  });

  test.each(pageCommands)("$words prints an empty collection only after a complete response", async ({ words, empty }) => {
    const result = await runPages(words, [done([])]);
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.stdout).toBe(empty + "\n");
  });

  test.each(pageCommands)("$words discards prior rows on a cursor cycle, missing function, invalid page or refusal", async ({ words, first, path }) => {
    for (const replies of [
      [more([first], "a"), more([], "b"), more([], "a")],
      [more([first]), Response.json({ code: "FunctionPathNotFound", message: "private diagnostic" })],
      [more([first]), done([{}])],
      [more([first]), convexSuccess({ page: [], continueCursor: "", isDone: true, pageStatus: "SplitRequired" })],
      [more([first]), accessRefused()],
    ]) {
      const result = await runPages(words, replies);
      expect(errorsOf(result.exit)).toEqual(only(BadPreconditionsError));
      expect(result.stdout).toBe("");
      expect(result.calls.userChecks).toBe(1);
      expect(result.requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", ...replies.map(() => path)]);
    }
  });

  test.each(pageCommands)("$words rejects either credential in a page, cursor or refusal before printing anything", async ({ words, first }) => {
    for (const token of ["user-tok-secret", await deriveOrgSessionToken("user-tok-secret", "jive-sh")]) {
      const echo = "fields" in first ? { ...oldest, fields: { deep: [{ [token]: true }] } } : { ...note, note: "echo " + token };
      for (const started of [false, true]) {
        for (const reply of [done([echo]), more([], token), Response.json({ status: "error", errorMessage: token })]) {
          const result = await runPages(words, started ? [more([first]), reply] : [reply]);
          expect(errorsOf(result.exit)).toMatchObject([{ _tag: "BadPreconditionsError", cause: expect.stringContaining("Could not read") }]);
          expect(result.stdout).toBe("");
          expect(result.requests).toHaveLength(started ? 3 : 2);
        }
      }
    }
  });

  test.each(pageCommands)("$words distinguishes revoked access from a reset personal session without replaying a page", async ({ words, first }) => {
    for (const sessionReset of [false, true]) {
      const result = await runPages(words, [more([first]), accessRefused()], { ...SIGNED_IN, sessionReset });
      expect(errorsOf(result.exit)).toEqual(only(sessionReset ? NotLoggedInError : BadPreconditionsError));
      if (!sessionReset) expect(errorsOf(result.exit)).toMatchObject([{ cause: expect.stringContaining("permission") }]);
      expect(result.calls).toMatchObject({ userReads: 5, userChecks: 1 });
      expect(result.requests).toHaveLength(3);
      expect(result.stdout).toBe("");
    }
  });

  test.each(pageCommands)("$words never substitutes a job, pipeline or cached installation for a member", async ({ words }) => {
    for (const state of [AS_JOB, { ...AS_JOB, env: {} }, ...missingLoginCases.map((row) => row.state), { ...SIGNED_IN, mode: "signedOut" as const }]) {
      const result = await runPages(words, [], state);
      const signedOut = state.mode === "signedOut";
      expect(errorsOf(result.exit)).toEqual(only(signedOut ? NotLoggedInError : BadPreconditionsError));
      expect(result.calls).toMatchObject({ userReads: signedOut ? 1 : 0, userChecks: 0 });
      expect(result.requests).toEqual([]);
      expect(result.stdout).toBe("");
    }
  });

  test("a missing task on any page never prints empty or partial notes", async () => {
    for (const started of [false, true]) {
      const missing = convexSuccess(e.Option.getOrNull(e.Option.none()));
      const result = await runPages(taskNotes, started ? [more([note]), missing] : [missing]);
      expect(errorsOf(result.exit)).toMatchObject([{ _tag: "BadPreconditionsError", cause: expect.stringContaining("No such task") }]);
      expect(result.stdout).toBe("");
      expect(result.requests).toHaveLength(started ? 3 : 2);
    }
  });

  const writes = [
    {
      words: ["task", "create", "--fields", '{"title":"Ship"}', "--event", "arrive"],
      path: "workflowView:createTask",
      args: { fields: { title: "Ship" }, event: "arrive" },
      reply: { task: "abc" },
      line: "Created task abc",
    },
    {
      words: ["task", "abc", "move-to", "review"],
      path: "workflowView:moveTaskTo",
      args: { task: "abc", step: "review" },
      reply: { status: "moved", step: "review" },
      line: "Moved task abc to review",
    },
  ];

  async function runWithClient(words: ReadonlyArray<string>, reply: () => Response | Promise<Response>, state = SIGNED_IN, role = "owner") {
    const server = fakeServers((request) => {
      if (request.url === convexUrl + "/api/query") {
        if (convexCall(request).path === "organizationMemberships:list") return convexSuccess({ role });
        return convexSuccess([{ name: "jive-sh", convexServer: { hosting: "managed", url: deployment } }]);
      }
      return reply();
    });
    const result = await runOrgCli([...command, ...words], { ...state, withWorkflowClient: true, maybeWorkflowServer: e.Option.some(server) });
    const token = await deriveOrgSessionToken("user-tok-secret", "jive-sh");
    const visible = result.stdout + result.stderr + result.logs.join("") + JSON.stringify(errorsOf(result.exit));
    for (const secret of ["user-tok-secret", "replacement-secret", token, "private-"]) expect(visible).not.toContain(secret);
    return { ...result, requests: server.requests, token };
  }

  test.each(readCommands)("the SDK projects $words without private fields or Option wrappers", async ({ words, path, args }) => {
    const manual = [{ step: "review", tasks: 3 }];
    const places = [{ startedBy: "arrive", place: "manual:review" }];
    const isCounts = path === "workflowView:counts";
    const answer = isCounts ? { ...countsReply, manual } : { ...taskReply, places, withdrawn: { endState: "done", note: "private-note", at: 125 } };
    const result = await runWithClient(words, () => convexSuccess(answer));
    expect(result.exit).toEqual(e.Exit.void);
    expect(JSON.parse(result.stdout)).toEqual(isCounts ? { ...counts, manual } : { ...task, places, withdrawn: { endState: "done" } });
    expect(result.requests.map(convexCall)).toEqual([
      { path: "organizations:list", args: { sessionToken: "user-tok-secret" } },
      { path, args: { ...args, sessionToken: result.token } },
    ]);
  });

  test.each(readCommands)("the SDK refuses a changed session or a credential echo for $path", async ({ words, path }) => {
    const answer = path === "workflowView:counts" ? countsReply : taskReply;
    const changed = await runWithClient(words, () => convexSuccess(answer), { ...SIGNED_IN, changeSessionAfter: e.Option.some(2) });
    expect(errorsOf(changed.exit)).toMatchObject([{ cause: expect.stringContaining("session changed") }]);
    expect(changed.stdout).toBe("");
    for (const secret of ["user-tok-secret", changed.token]) {
      const echo = () => convexSuccess({ ...answer, extra: { [secret]: true } });
      const refusal = () => Response.json({ status: "error", errorMessage: secret });
      for (const response of [echo, refusal]) {
        const result = await runWithClient(words, response);
        expect(errorsOf(result.exit)).toMatchObject([{ cause: "The server returned a credential in its reply." }]);
        expect(result.stdout).toBe("");
        expect(result.requests).toHaveLength(2);
      }
    }
  });

  test.each(writes)("the SDK dispatches $path once after checking ownership", async ({ words, path, args, reply, line }) => {
    const result = await runWithClient(words, () => convexSuccess(reply));
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.logs).toEqual([line]);
    expect(result.requests.map(convexCall)).toEqual([
      { path: "organizations:list", args: { sessionToken: "user-tok-secret" } },
      { path: "organizationMemberships:list", args: { name: "jive-sh", sessionToken: "user-tok-secret" } },
      { path, args: { workflow: "release", ...args, sessionToken: result.token } },
    ]);
    expect(result.requests.map(({ url }) => url)).toEqual([convexUrl + "/api/query", convexUrl + "/api/query", deployment + "/api/mutation"]);
    for (const role of ["member", "unknown"]) {
      const denied = await runWithClient(words, () => convexSuccess(reply), SIGNED_IN, role);
      expect(errorsOf(denied.exit)).toEqual(only(BadPreconditionsError));
      expect(denied.requests.map(convexCall).map((call) => call.path)).toEqual(["organizations:list", "organizationMemberships:list"]);
      expect(denied.logs).toEqual([]);
    }
  });

  test.each(writes)("$path does not retry a lost response or reuse a changed session", async ({ words, reply }) => {
    for (const response of [() => Promise.reject(new Error("private-lost")), () => convexSuccess({}), () => accessRefused()]) {
      const result = await runWithClient(words, response);
      expect(errorsOf(result.exit)).toEqual(only(BadPreconditionsError));
      expect(result.requests.filter(({ url }) => url.endsWith("/api/mutation"))).toHaveLength(1);
      expect(result.logs).toEqual([]);
    }
    const changed = await runWithClient(words, () => convexSuccess(reply), { ...SIGNED_IN, changeSessionAfter: e.Option.some(1) });
    expect(errorsOf(changed.exit)).toMatchObject([{ cause: expect.stringContaining("session changed") }]);
    expect(changed.requests.some(({ url }) => url.endsWith("/api/mutation"))).toBe(false);
    expect(changed.logs).toEqual([]);
    const switched = await runWithClient(words, () => convexSuccess(reply), { ...SIGNED_IN, changeSessionAfter: e.Option.some(2) });
    expect(errorsOf(switched.exit)).toMatchObject([{ cause: expect.stringContaining("session changed") }]);
    expect(switched.requests.filter(({ url }) => url.endsWith("/api/mutation"))).toHaveLength(1);
    expect(switched.logs).toEqual([]);
  });

  test("move-to names the running step and never claims success", async () => {
    const result = await runWithClient(["task", "abc", "move-to", "review"], () => convexSuccess({ status: "running", step: "Build / sign" }));
    expect(errorsOf(result.exit)).toMatchObject([{ cause: "Cannot move task abc while Build / sign is running." }]);
    expect(result.logs).toEqual([]);
    expect(result.requests).toHaveLength(3);
  });

  const SIGNED_OUT: HarnessState = { ...SIGNED_IN, mode: "signedOut" };
  test.each([...readCommands, ...pageCommands, ...writes])("the SDK never dispatches $path with CI or absent credentials", async ({ words }) => {
    for (const state of [AS_JOB, { ...AS_JOB, env: {} }, ...missingLoginCases.map((row) => row.state), SIGNED_OUT]) {
      const result = await runWithClient(words, () => convexSuccess({}), state);
      expect(errorsOf(result.exit)).toEqual(only(state.mode === "signedOut" ? NotLoggedInError : BadPreconditionsError));
      expect(result.requests).toEqual([]);
    }
  });

  test.each(pageCommands)("a personal session change between pages discards all $path rows", async ({ words, first }) => {
    const result = await runPages(words, [more([first]), done([])], { ...SIGNED_IN, changeSessionAfter: e.Option.some(3) });
    expect(errorsOf(result.exit)).toMatchObject([{ cause: expect.stringContaining("session changed") }]);
    expect(result.stdout).toBe("");
    expect(result.requests).toHaveLength(2);
  });

  test("the SDK preserves note record order even when run completion times are reversed", async () => {
    const result = await runPages(taskNotes, [more([{ ...note, at: 3000, step: "build", note: "finished" }]), done([note])]);
    expect(result.exit).toEqual(e.Exit.void);
    expect(result.stdout).toBe('At 1970-01-01T00:00:03.000Z  Step "build"  "finished"\n' + noteLine + "\n");
  });

  test.each([{ words: ["task", "list", "extra"] }, { words: ["task", "abc", "notes", "--event", "publish"] }])(
    "providing the SDK still rejects malformed $words",
    async ({ words }) => {
      const result = await runPages(words, []);
      expect(errorsOf(result.exit)).toEqual(only(BadArgumentError));
      expect(result.calls.userReads).toBe(0);
      expect(result.requests).toEqual([]);
      expect(result.stdout).toBe("");
    },
  );

  test("Tab offers workflow inputs and choices only for a matching package version", async () => {
    const tab = async (...words: ReadonlyArray<string>) => (await runOrgCli(["--compgen", "org", "jive-sh", "workflows", ...words], SIGNED_IN)).stdout;
    expect(await tab("")).toBe("outdated\npreview\nrelease\n");
    expect(await tab("preview", "--input", "")).toBe("limit\n");
    expect(await tab("release", "--input", "")).toBe("dryRun\nregion\n");
    expect(await tab("release", "--input", "dryRun=")).toBe("dryRun=false\ndryRun=true\n");
    expect(await tab("release", "--input", "dryRun", "=", "t")).toBe("true\n");
    expect(await tab("release", "--input", "region=u")).toBe("region=us\n");
    expect((await tab("outdated", "--input", "")).trim()).toBe("");
    expect((await tab("ambiguous", "--input", "")).trim()).toBe("");
    const offline = await runOrgCli(["--compgen", "org", "offline", "workflows", ""], SIGNED_IN);
    expect(offline.stdout + offline.stderr).toBe("");
    expect(offline.exit).toEqual(e.Exit.void);
  });

  test("workflow inspection checks live installation, labels public workflows and never executes a workflow", async () => {
    const run = (...args: ReadonlyArray<string>) => runOrgCli(["org", "jive-sh", ...args], SIGNED_IN);
    for (const list of [await run("workflows"), await run("workflow", "list")]) {
      expect(list.calls.workflowReads).toBe(1);
      expect(list.logs).toContain("outdated\nrelease");
    }
    expect((await run("workflow", "release", "get")).logs.join("")).toContain("release (installed)");
    expect((await run("workflows", "preview")).logs.join("")).toContain("preview (not installed)");
    expect((await run("workflows", "release", "--input", "region=us")).logs.join("")).toContain("region accepts us");
    expect(errorsOf((await run("workflows", "release", "--input", "region=mars")).exit)).toEqual(only(BadArgumentError));
    expect(errorsOf((await run("workflows", "ambiguous")).exit)).toEqual(only(BadArgumentError));
    expect((await run("workflows", "outdated")).logs.join("")).toContain("Inputs unavailable");
    expect(errorsOf((await run("workflows", "outdated", "--input", "newField")).exit)).toEqual(only(BadArgumentError));
  });
});
