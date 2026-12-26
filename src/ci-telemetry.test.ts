import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import { buildOnPayload, parseOnRawArgs, resolveActionSchema } from "@/modules/org-connectors/schema-args";
import {
  TELEMETRY_NAMESPACE,
  buildCliCommand,
  buildCliEnv,
  buildTelemetryPayload,
  classifyRefCategory,
  emitTelemetry,
  normalizeEventName,
  normalizeOutcome,
  parseStartedAtMs,
  parseStepOutcomes,
  redactSensitiveText,
  resolveOrganization,
} from "@/modules/ci-telemetry/telemetry";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REUSABLE_PIPELINE_PATH = resolve(REPO_ROOT, ".github/workflows/reusable-pipeline.yml");
const EMIT_ACTION_PATH = resolve(REPO_ROOT, ".github/actions/emit-telemetry/action.yml");
const EMIT_SCRIPT_PATH = resolve(REPO_ROOT, ".github/actions/emit-telemetry/emit-telemetry.ts");
const TELEMETRY_MODULE_PATH = resolve(REPO_ROOT, "src/modules/ci-telemetry/telemetry.ts");
const PACKAGE_JSON_PATH = resolve(REPO_ROOT, "package.json");
const SCRATCH = resolve(REPO_ROOT, ".scratch/ci-telemetry-test");

/** Exact ID patterns from `jive-resource-provider-observability/src/internal/public/ids.ts`. */
const NAMESPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const METRIC_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,199}$/;

/**
 * Exact live `observability.metric` `ingestBatch` Convex `ValidatorJSON` contract from
 * `jive-resource-provider-observability/src/internal/public/metrics.ts`.
 */
const liveObservabilityCatalog: DiscoveredCatalog = {
  status: "discovered",
  organization: "jive-sh",
  canManage: false,
  connectors: [
    {
      connector: "observability-provider",
      mount: "obs",
      name: "Observability Provider",
      connect: e.Option.none(),
      schemaAvailable: true,
      providers: [
        {
          provider: "observability",
          resourceTypes: [
            {
              name: "metric",
              idParts: e.Option.none(),
              module: "metrics",
              label: "Metrics",
              description: "Time-series metrics and telemetry samples grouped by namespace",
              permissions: ["read", "ingest"],
              requires: { create: "ingest", get: "read", list: "read", update: "ingest", remove: "ingest" },
              spec: { type: "object", value: {} },
              resource: {
                type: "object",
                value: {
                  id: { fieldType: { type: "string" }, optional: false },
                  namespace: { fieldType: { type: "string" }, optional: false },
                  name: { fieldType: { type: "string" }, optional: false },
                  kind: {
                    fieldType: {
                      type: "union",
                      value: [
                        { type: "literal", value: "gauge" },
                        { type: "literal", value: "counter" },
                        { type: "literal", value: "histogram" },
                      ],
                    },
                    optional: false,
                  },
                  unit: {
                    fieldType: { type: "union", value: [{ type: "string" }, { type: "null" }] },
                    optional: false,
                  },
                },
              },
              changes: { type: "object", value: {} },
              parent: { type: "object", value: { namespace: { fieldType: { type: "string" }, optional: false } } },
              operations: [
                {
                  name: "ingestBatch",
                  requires: "ingest",
                  authorizeAt: e.Option.some("createdIn"),
                  idArguments: [],
                  args: {
                    metrics: {
                      fieldType: {
                        type: "array",
                        value: {
                          type: "object",
                          value: {
                            name: { fieldType: { type: "string" }, optional: false },
                            unit: { fieldType: { type: "string" }, optional: true },
                            samples: {
                              fieldType: {
                                type: "array",
                                value: {
                                  type: "object",
                                  value: {
                                    timestamp: { fieldType: { type: "number" }, optional: false },
                                    value: { fieldType: { type: "number" }, optional: false },
                                    kind: {
                                      fieldType: {
                                        type: "union",
                                        value: [
                                          { type: "literal", value: "gauge" },
                                          { type: "literal", value: "counter" },
                                          { type: "literal", value: "histogram" },
                                        ],
                                      },
                                      optional: false,
                                    },
                                    attributes: {
                                      fieldType: {
                                        type: "record",
                                        keys: { type: "string" },
                                        values: { fieldType: { type: "string" }, optional: false },
                                      },
                                      optional: true,
                                    },
                                  },
                                },
                              },
                              optional: false,
                            },
                          },
                        },
                      },
                      optional: false,
                    },
                  },
                  returns: {
                    type: "object",
                    value: {
                      status: { fieldType: { type: "literal", value: "accepted" }, optional: false },
                      count: { fieldType: { type: "number" }, optional: false },
                    },
                  },
                },
              ],
            },
          ],
        },
      ],
      offers: [],
      connections: [
        {
          ref: "obs.default",
          connector: "observability-provider",
          id: "default",
          mount: "obs",
          connectionId: "obs:c1",
          account: { id: "acc-1", name: "Org Observability" },
          expiresAt: e.Option.none(),
          enabled: [{ provider: "observability", resourceType: "metric" }],
        },
      ],
    },
  ],
  defaults: {
    observability: {
      provider: "observability",
      ref: "obs.default",
      connector: "observability-provider",
      id: "default",
      mount: "obs",
      connectionId: "obs:c1",
      source: "first-connected",
    },
  },
  bindings: [],
};

describe("CI telemetry payload builder and helpers", () => {
  test.each([
    { name: "explicit JIVE_ORGANIZATION overrides repository owner", explicitOrganization: "Acme-Org", repositoryOwner: "jive-sh", expected: "acme-org" },
    { name: "falls back to lowercased repository owner", explicitOrganization: "", repositoryOwner: "Jive-Sh", expected: "jive-sh" },
    { name: "rejects invalid org characters", explicitOrganization: "bad/org", repositoryOwner: "jive-sh", expected: null },
    { name: "returns null when both are empty", explicitOrganization: undefined, repositoryOwner: undefined, expected: null },
  ])("resolveOrganization: $name", ({ explicitOrganization, repositoryOwner, expected }) => {
    expect(resolveOrganization({ explicitOrganization, repositoryOwner })).toBe(expected);
  });

  test.each([
    { name: "default branch push", eventName: "push", ref: "refs/heads/main", defaultBranch: "main", expected: "default_branch" },
    { name: "custom default branch", eventName: "push", ref: "refs/heads/trunk", defaultBranch: "trunk", expected: "default_branch" },
    { name: "non-default feature branch", eventName: "push", ref: "refs/heads/feat/secret-branch-name", defaultBranch: "main", expected: "branch" },
    { name: "pull_request event", eventName: "pull_request", ref: "refs/pull/42/merge", defaultBranch: "main", expected: "pull_request" },
    { name: "tag ref", eventName: "push", ref: "refs/tags/v1.0.0", defaultBranch: "main", expected: "tag" },
    { name: "unknown ref", eventName: "workflow_dispatch", ref: "", defaultBranch: "main", expected: "other" },
  ])("classifyRefCategory: $name", ({ eventName, ref, defaultBranch, expected }) => {
    expect(classifyRefCategory({ eventName, ref, defaultBranch })).toBe(expected);
  });

  test("normalizes event names, outcomes, startedAtMs, and step outcomes", () => {
    expect(normalizeEventName("push")).toBe("push");
    expect(normalizeEventName("pull_request")).toBe("pull_request");
    expect(normalizeEventName("workflow_dispatch")).toBe("workflow_dispatch");
    expect(normalizeEventName("schedule")).toBe("other");

    expect(normalizeOutcome("success")).toBe("success");
    expect(normalizeOutcome("failure")).toBe("failure");
    expect(normalizeOutcome("cancelled")).toBe("cancelled");
    expect(normalizeOutcome("")).toBe("unknown");

    expect(parseStartedAtMs("1735200000000")).toBe(1735200000000);
    expect(parseStartedAtMs("not-a-number")).toBeUndefined();
    expect(parseStartedAtMs("")).toBeUndefined();

    expect(parseStepOutcomes("checkout=success,setup-bun=success,install=skipped,build=failure,audit=,bad!name=success")).toEqual([
      { step: "checkout", outcome: "success" },
      { step: "setup-bun", outcome: "success" },
      { step: "build", outcome: "failure" },
    ]);
  });

  test("buildTelemetryPayload produces valid observability.metric ingestBatch input accepted by CLI v2 schema validation", () => {
    const payload = buildTelemetryPayload({
      repository: "jive-sh/jive",
      job: "deploy",
      status: "success",
      eventName: "push",
      ref: "refs/heads/main",
      defaultBranch: "main",
      environment: "latest",
      startedAtMs: 1_735_200_000_000,
      nowMs: 1_735_200_012_500,
      stepOutcomes: [
        { step: "download-artifacts", outcome: "success" },
        { step: "setup-bun", outcome: "success" },
        { step: "deploy", outcome: "success" },
      ],
    });

    expect(NAMESPACE_ID_PATTERN.test(TELEMETRY_NAMESPACE)).toBe(true);
    expect(payload.metrics.map((metric) => metric.name)).toEqual(["ci.job.runs", "ci.job.duration", "ci.step.runs"]);
    for (const metric of payload.metrics) {
      expect(METRIC_NAME_PATTERN.test(metric.name)).toBe(true);
      expect(metric.samples.length).toBeGreaterThan(0);
      for (const sample of metric.samples) {
        expect(Number.isFinite(sample.timestamp)).toBe(true);
        expect(Number.isFinite(sample.value)).toBe(true);
        // Low-cardinality check: never commit SHAs, branch names, or secrets in attributes.
        expect(sample.attributes).toBeDefined();
        expect(Object.keys(sample.attributes!)).not.toContain("sha");
        expect(Object.keys(sample.attributes!)).not.toContain("commit");
        expect(Object.keys(sample.attributes!)).not.toContain("branch");
        expect(Object.keys(sample.attributes!)).not.toContain("run_id");
      }
    }
    expect(payload.metrics[1]!.samples[0]!.value).toBe(12_500);
    expect(payload.metrics[1]!.samples[0]!.attributes).toEqual({
      repository: "jive-sh/jive",
      job: "deploy",
      outcome: "success",
      event: "push",
      ref_category: "default_branch",
      environment: "latest",
    });

    // Validate end-to-end through `@jive-sh/jive`'s own CLI v2 `on` parser + live `observability.metric` schema.
    const cliArgs = buildCliCommand({ organization: "jive-sh", jiveBin: "jive" });
    expect(cliArgs).toEqual([
      "jive",
      "org",
      "jive-sh",
      "on",
      "observability.metric",
      "ingestBatch",
      "--id",
      "cicd",
      "--input",
      "-",
    ]);
    // Extract everything after `jive org jive-sh on` and feed into `parseOnRawArgs` + `buildOnPayload`.
    const parsedRaw = parseOnRawArgs(cliArgs.slice(4));
    expect(e.Result.isSuccess(parsedRaw)).toBe(true);
    if (e.Result.isSuccess(parsedRaw)) {
      const resolved = resolveActionSchema({
        catalog: liveObservabilityCatalog,
        provider: parsedRaw.success.provider,
        resource: parsedRaw.success.resource,
        action: parsedRaw.success.action,
        maybeConnector: parsedRaw.success.maybeConnector,
      });
      expect(e.Result.isSuccess(resolved)).toBe(true);
      if (e.Result.isSuccess(resolved)) {
        const built = buildOnPayload({
          actionSchema: resolved.success.input,
          maybeBaseInput: e.Option.some(payload),
          flags: parsedRaw.success.flags.map((flag) => ({ ...flag, fromFileOrStdin: false })),
        });
        expect(built).toEqual(e.Result.succeed({ id: "cicd", metrics: payload.metrics }));
      }
    }
  });

  test("buildTelemetryPayload omits duration when startedAtMs is missing and never passes --connector", () => {
    const payload = buildTelemetryPayload({
      repository: "jive-sh/example",
      job: "context",
      status: "failure",
      eventName: "pull_request",
      ref: "refs/pull/99/merge",
      nowMs: 1_735_200_005_000,
    });
    expect(payload.metrics.map((m) => m.name)).toEqual(["ci.job.runs"]);
    expect(payload.metrics[0]!.samples[0]!.attributes).toEqual({
      repository: "jive-sh/example",
      job: "context",
      outcome: "failure",
      event: "pull_request",
      ref_category: "pull_request",
    });

    const fallbackCmd = buildCliCommand({ organization: "jive-sh", jiveBin: null });
    expect(fallbackCmd).toEqual([
      "bunx",
      "@jive-sh/jive",
      "org",
      "jive-sh",
      "on",
      "observability.metric",
      "ingestBatch",
      "--id",
      "cicd",
      "--input",
      "-",
    ]);
    expect(fallbackCmd).not.toContain("--connector");
    expect(fallbackCmd).not.toContain("--workflow");
  });

  test("buildCliEnv excludes deploy secrets and sets CI=true while preserving GitHub OIDC variables", () => {
    const env = buildCliEnv({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      NPM_TOKEN: "npm-super-secret",
      CLOUDFLARE_API_TOKEN: "cf-super-secret",
      CUSTOM_SECRET: "do-not-pass",
    });
    expect(env["PATH"]).toBe("/usr/bin");
    expect(env["CI"]).toBe("true");
    expect(env["ACTIONS_ID_TOKEN_REQUEST_URL"]).toBe("https://oidc.example/token");
    expect(env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]).toBe("oidc-req-secret");
    expect(env["NPM_TOKEN"]).toBeUndefined();
    expect(env["CLOUDFLARE_API_TOKEN"]).toBeUndefined();
    expect(env["CUSTOM_SECRET"]).toBeUndefined();
  });

  test("redactSensitiveText scrubs JWTs, Bearer headers, and OIDC request tokens", () => {
    const fakeJwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvOmppdmUtc2gvaml2ZSJ9.c2lnbmF0dXJlMTIzNDU";
    const input = `auth failed with Bearer topsecretvalue token=${fakeJwt} req=my-oidc-request-token`;
    const scrubbed = redactSensitiveText(input, ["my-oidc-request-token"]);
    expect(scrubbed).not.toContain("topsecretvalue");
    expect(scrubbed).not.toContain(fakeJwt);
    expect(scrubbed).not.toContain("my-oidc-request-token");
    expect(scrubbed).toContain("[redacted-jwt]");
    expect(scrubbed).toContain("Bearer [redacted]");
  });
});

describe("emitTelemetry non-fatal behavior and OIDC token safety", () => {
  const fakeOidcToken = "gh-oidc-req-token-9876543210";
  const fakeOidcUrl = "https://token.actions.githubusercontent.com/id?sig=verysecreturlparam";

  test("skips gracefully without running CLI when GitHub OIDC variables are absent (e.g. fork PR)", async () => {
    let called = false;
    const result = await emitTelemetry(
      {
        TELEMETRY_JOB: "build",
        TELEMETRY_STATUS: "success",
        GITHUB_REPOSITORY: "jive-sh/jive",
        GITHUB_REPOSITORY_OWNER: "jive-sh",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REF: "refs/pull/12/merge",
      },
      {
        runner: async () => {
          called = true;
          return { exitCode: 0, stderr: "", timedOut: false };
        },
      },
    );
    expect(called).toBe(false);
    expect(result.status).toBe("skipped");
    expect(result.message).toContain("OIDC");
  });

  test("handles missing observability connector, grant refusal, timeout, and network errors non-fatally without leaking tokens", async () => {
    const baseEnv = {
      TELEMETRY_JOB: "build",
      TELEMETRY_STATUS: "failure",
      TELEMETRY_STARTED_AT_MS: "1735200000000",
      TELEMETRY_STEP_OUTCOMES: "checkout=success,build=failure",
      GITHUB_REPOSITORY: "jive-sh/jive",
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      ACTIONS_ID_TOKEN_REQUEST_URL: fakeOidcUrl,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: fakeOidcToken,
    };

    const refused = await emitTelemetry(baseEnv, {
      nowMs: 1_735_200_005_000,
      jiveBin: "jive",
      runner: async () => ({
        exitCode: 1,
        stderr: `no active connection provides observability.metric on jive-sh (Bearer ${fakeOidcToken} ${fakeOidcUrl})`,
        timedOut: false,
      }),
    });
    expect(refused.status).toBe("skipped");
    expect(refused.message).toContain("no active connection provides observability.metric");
    expect(refused.message).not.toContain(fakeOidcToken);
    expect(refused.message).not.toContain(fakeOidcUrl);

    const timedOut = await emitTelemetry(baseEnv, {
      nowMs: 1_735_200_005_000,
      jiveBin: "jive",
      timeoutMs: 50,
      runner: async () => ({ exitCode: 137, stderr: "", timedOut: true }),
    });
    expect(timedOut.status).toBe("skipped");
    expect(timedOut.message).toContain("timed out");
    expect(timedOut.message).not.toContain(fakeOidcToken);
  });

  describe("subprocess execution of emit-telemetry.ts with a fake jive binary", () => {
    beforeAll(() => {
      rmSync(SCRATCH, { recursive: true, force: true });
      mkdirSync(SCRATCH, { recursive: true });
    });

    afterAll(() => {
      rmSync(SCRATCH, { recursive: true, force: true });
    });

    async function runSubprocess(fakeJiveExitCode: number, fakeJiveStderr = "") {
      const dir = join(SCRATCH, crypto.randomUUID());
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const argsOut = join(dir, "args.json");
      const stdinOut = join(dir, "stdin.json");
      const envOut = join(dir, "env.json");
      const fakeJivePath = join(binDir, "jive");
      writeFileSync(
        fakeJivePath,
        [
          "#!/usr/bin/env bun",
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));`,
          `const stdin = await new Response(Bun.stdin.stream()).text();`,
          `writeFileSync(${JSON.stringify(stdinOut)}, stdin);`,
          `writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({ hasNpmToken: "NPM_TOKEN" in process.env, ci: process.env.CI }));`,
          fakeJiveStderr !== "" ? `process.stderr.write(${JSON.stringify(fakeJiveStderr)});` : "",
          `process.exit(${fakeJiveExitCode});`,
        ].join("\n"),
      );
      chmodSync(fakeJivePath, 0o755);

      const child = Bun.spawn(["bun", EMIT_SCRIPT_PATH], {
        cwd: dir,
        env: {
          PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
          HOME: dir,
          TELEMETRY_JOB: "build",
          TELEMETRY_STATUS: "success",
          TELEMETRY_STARTED_AT_MS: "1735200000000",
          TELEMETRY_STEP_OUTCOMES: "checkout=success,build=success,audit=success",
          GITHUB_REPOSITORY: "jive-sh/jive",
          GITHUB_REPOSITORY_OWNER: "jive-sh",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/heads/main",
          GITHUB_DEFAULT_BRANCH: "main",
          ACTIONS_ID_TOKEN_REQUEST_URL: fakeOidcUrl,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: fakeOidcToken,
          NPM_TOKEN: "should-never-reach-jive",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return {
        stdout,
        stderr,
        exitCode,
        args: JSON.parse(readFileSync(argsOut, "utf8")) as Array<string>,
        stdin: JSON.parse(readFileSync(stdinOut, "utf8")) as { metrics: Array<{ name: string; samples: Array<unknown> }> },
        childEnv: JSON.parse(readFileSync(envOut, "utf8")) as { hasNpmToken: boolean; ci: string },
      };
    }

    test("invokes CLI v2 with exact arguments, pipes valid ingestBatch JSON, isolates deploy secrets, and exits 0", async () => {
      const result = await runSubprocess(0);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("jive telemetry: emitted 5 sample(s) for build (success) to jive-sh");
      expect(result.stderr).not.toContain(fakeOidcToken);
      expect(result.stderr).not.toContain(fakeOidcUrl);
      expect(result.args).toEqual([
        "org",
        "jive-sh",
        "on",
        "observability.metric",
        "ingestBatch",
        "--id",
        "cicd",
        "--input",
        "-",
      ]);
      expect(result.stdin.metrics.map((m) => m.name)).toEqual(["ci.job.runs", "ci.job.duration", "ci.step.runs"]);
      expect(result.childEnv).toEqual({ hasNpmToken: false, ci: "true" });
    });

    test("still exits 0 when jive CLI fails and scrubs any leaked token from stderr", async () => {
      const result = await runSubprocess(1, `refused: missing grant (${fakeOidcToken})\n`);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("jive telemetry: skipped for build");
      expect(result.stderr).toContain("missing grant");
      expect(result.stderr).not.toContain(fakeOidcToken);
      expect(result.stderr).not.toContain(fakeOidcUrl);
    });
  });
});

describe("reusable-pipeline.yml workflow contract", () => {
  const workflowText = readFileSync(REUSABLE_PIPELINE_PATH, "utf8");
  const actionText = readFileSync(EMIT_ACTION_PATH, "utf8");
  const scriptText = readFileSync(EMIT_SCRIPT_PATH, "utf8");
  const telemetryModuleText = readFileSync(TELEMETRY_MODULE_PATH, "utf8");
  const workflow = Bun.YAML.parse(workflowText) as {
    on: { workflow_call?: { secrets?: Record<string, unknown> } };
    permissions?: Record<string, string>;
    jobs: Record<string, {
      permissions?: Record<string, string>;
      steps: Array<{
        name?: string;
        id?: string;
        if?: string;
        "continue-on-error"?: boolean;
        uses?: string;
        with?: Record<string, string>;
      }>;
    }>;
  };

  test("keeps permissions strictly limited to contents: read and id-token: write with no new secrets", () => {
    expect(workflow.permissions).toBeUndefined();
    expect(Object.keys(workflow.on.workflow_call?.secrets ?? {})).toEqual(["SECRETS"]);
    expect(workflowText).not.toContain("pull_request_target");

    const allowedPermissions: Record<string, string> = {
      contents: "read",
      "id-token": "write",
    };

    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      if (job.permissions === undefined) continue;
      for (const [scope, level] of Object.entries(job.permissions)) {
        expect(allowedPermissions[scope], `unexpected permission ${scope}: ${level} on job ${jobName}`).toBe(level);
      }
    }

    for (const trackedJob of ["context", "build", "deploy"] as const) {
      expect(workflow.jobs[trackedJob]?.permissions).toEqual(allowedPermissions);
    }
  });

  test("instruments context, build, and deploy jobs with always-run non-fatal telemetry emission", () => {
    for (const trackedJob of ["context", "build", "deploy"] as const) {
      const steps = workflow.jobs[trackedJob]!.steps;
      expect(steps[0]?.id).toBe("telemetry-start");
      const last = steps.at(-1);
      expect(last?.name).toBe("Emit Telemetry");
      expect(last?.if).toBe("always()");
      expect(last?.["continue-on-error"]).toBe(true);
      expect(last?.uses).toBe("jive-sh/jive/.github/actions/emit-telemetry@main");
      expect(last?.with?.["job"]).toBe(trackedJob);
      expect(last?.with?.["status"]).toBe("${{ job.status }}");
      expect(last?.with?.["started-at-ms"]).toBe("${{ steps.telemetry-start.outputs['started-at-ms'] }}");
    }
    expect(workflow.jobs["deploy"]!.steps.at(-1)?.with?.["environment"]).toBe("${{ matrix.environment.name }}");

    // GitHub Actions evaluates `${{ ... }}` expressions inside composite action metadata descriptions.
    const actionManifest = Bun.YAML.parse(actionText) as {
      description?: string;
      inputs?: Record<string, { description?: string }>;
    };
    expect(actionManifest.description ?? "").not.toContain("${{");
    for (const [inputName, inputDef] of Object.entries(actionManifest.inputs ?? {})) {
      expect(inputDef.description ?? "", `input ${inputName} description must not contain GitHub expression syntax`).not.toContain("${{");
    }
  });

  test("contains zero bespoke HTTP/curl glue, zero vendor names/URLs, and zero package.json selectors", () => {
    const combinedTelemetryFiles = `${workflowText}\n${actionText}\n${scriptText}\n${telemetryModuleText}`;
    const forbiddenVendors = [
      /\bmaple\b/i,
      /\bdatadog\b/i,
      /\bgrafana\b/i,
      /\bhoneycomb\b/i,
      /\bsentry\b/i,
      /\bnewrelic\b/i,
      /\bprometheus\b/i,
      /\botlp\b/i,
    ];
    for (const pattern of forbiddenVendors) {
      expect(combinedTelemetryFiles).not.toMatch(pattern);
    }
    expect(`${actionText}\n${scriptText}\n${telemetryModuleText}`).not.toMatch(/\b(curl|wget|fetch)\b/i);
    expect(workflowText).not.toMatch(/\b(curl|wget)\b/i);

    const manifest = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as { jive?: Record<string, unknown> };
    expect(manifest.jive).toBeDefined();
    expect(Object.hasOwn(manifest.jive!, "selectors")).toBe(false);
  });
});
