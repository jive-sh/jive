import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import { buildOnPayload, parseOnRawArgs, resolveActionSchema } from "@/modules/org-connectors/schema-args";

const REPO_ROOT = resolve(import.meta.dir, "..");
const REUSABLE_PIPELINE_PATH = resolve(REPO_ROOT, ".github/workflows/reusable-pipeline.yml");
const START_ACTION_PATH = resolve(REPO_ROOT, ".github/actions/start-telemetry/action.yml");
const TIME_STEP_SCRIPT_PATH = resolve(REPO_ROOT, ".github/actions/start-telemetry/time-step.ts");
const EMIT_ACTION_PATH = resolve(REPO_ROOT, ".github/actions/emit-telemetry/action.yml");
const EMIT_SCRIPT_PATH = resolve(REPO_ROOT, ".github/actions/emit-telemetry/emit-telemetry.ts");
const TELEMETRY_MODULE_PATH = resolve(REPO_ROOT, ".github/actions/emit-telemetry/telemetry.ts");
const PACKAGE_JSON_PATH = resolve(REPO_ROOT, "package.json");
const SCRATCH = resolve(REPO_ROOT, ".scratch/ci-telemetry-test");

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

describe("subprocess execution of emit-telemetry.ts with a fake jive binary", () => {
  const fakeOidcToken = "gh-oidc-req-token-9876543210";
  const fakeOidcUrl = "https://token.actions.githubusercontent.com/id?sig=verysecreturlparam";

  beforeAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
    mkdirSync(SCRATCH, { recursive: true });
  });

  afterAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
  });

  const SentPayload = e.Schema.Struct({
    metrics: e.Schema.Array(e.Schema.Struct({ name: e.Schema.String, unit: e.Schema.String, samples: e.Schema.Array(e.Schema.Unknown) })),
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
      join(dir, "package.json"),
      JSON.stringify({
        name: "@jive-sh/jive",
        scripts: { "jive:cicd:get-config": "jive-library cicd get-config", "jive:cicd:build": "jive-library cicd build" },
      }),
    );
    const timingsFile = join(dir, "step-timings.jsonl");
    writeFileSync(
      timingsFile,
      [
        JSON.stringify({ step: "build", startedAtMs: 1_735_200_002_000, durationMs: 1200, outcome: "success" }),
        JSON.stringify({ step: "audit:tsc", startedAtMs: 1_735_200_003_500, durationMs: 850, outcome: "success" }),
        JSON.stringify({ step: "audit", startedAtMs: 1_735_200_003_300, durationMs: 1400, outcome: "success" }),
      ].join("\n") + "\n",
    );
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
        PATH: [binDir, ...e.Option.toArray(e.Option.fromUndefinedOr(process.env["PATH"]))].join(":"),
        HOME: dir,
        TELEMETRY_JOB: "build",
        TELEMETRY_STATUS: "success",
        TELEMETRY_STARTED_AT_MS: "1735200000000",
        TELEMETRY_STEP_OUTCOMES: "checkout=success,build=success,audit=success",
        TELEMETRY_STEP_TIMINGS_FILE: timingsFile,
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
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return {
      stdout,
      stderr,
      exitCode,
      args: e.Schema.decodeSync(e.Schema.fromJsonString(e.Schema.Array(e.Schema.String)))(readFileSync(argsOut, "utf8")),
      stdin: e.Schema.decodeSync(e.Schema.fromJsonString(SentPayload))(readFileSync(stdinOut, "utf8")),
      childEnv: e.Schema.decodeSync(e.Schema.fromJsonString(e.Schema.Struct({ hasNpmToken: e.Schema.Boolean, ci: e.Schema.String })))(
        readFileSync(envOut, "utf8"),
      ),
    };
  }

  test("invokes CLI v2 with exact arguments, pipes valid ingestBatch JSON, isolates deploy secrets, and exits 0", async () => {
    const result = await runSubprocess(0);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("jive telemetry: emitted 10 sample(s) for build (success) to jive-sh");
    expect(result.stderr).not.toContain(fakeOidcToken);
    expect(result.stderr).not.toContain(fakeOidcUrl);
    expect(result.args).toEqual(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "cicd", "--input", "-"]);
    expect(result.stdin.metrics.map((m) => m.name)).toEqual(["ci.job.runs", "ci.job.duration", "ci.step.runs", "ci.step.duration"]);
    expect(result.childEnv).toEqual({ hasNpmToken: false, ci: "true" });
  });

  test("sends what jive's command line and the live observability.metric schema accept", async () => {
    const { args, stdin } = await runSubprocess(0);
    // Extract everything after `jive org jive-sh on` and feed into `parseOnRawArgs` + `buildOnPayload`.
    const parsedRaw = parseOnRawArgs(args.slice(3));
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
          maybeBaseInput: e.Option.some(stdin),
          flags: parsedRaw.success.flags.map((flag) => ({ ...flag, fromFileOrStdin: false })),
        });
        expect(built).toEqual(e.Result.succeed({ id: "cicd", metrics: stdin.metrics }));
      }
    }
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

describe("reusable-pipeline.yml workflow contract", () => {
  const workflowText = readFileSync(REUSABLE_PIPELINE_PATH, "utf8");
  const startActionText = readFileSync(START_ACTION_PATH, "utf8");
  const timeStepScriptText = readFileSync(TIME_STEP_SCRIPT_PATH, "utf8");
  const actionText = readFileSync(EMIT_ACTION_PATH, "utf8");
  const scriptText = readFileSync(EMIT_SCRIPT_PATH, "utf8");
  const telemetryModuleText = readFileSync(TELEMETRY_MODULE_PATH, "utf8");
  const Texts = e.Schema.Record(e.Schema.String, e.Schema.String);
  const Step = e.Schema.Struct({
    name: e.Schema.OptionFromOptionalKey(e.Schema.String),
    id: e.Schema.OptionFromOptionalKey(e.Schema.String),
    if: e.Schema.OptionFromOptionalKey(e.Schema.String),
    "continue-on-error": e.Schema.OptionFromOptionalKey(e.Schema.Boolean),
    uses: e.Schema.OptionFromOptionalKey(e.Schema.String),
    with: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.Unknown)),
  });
  const workflow = e.Schema.decodeUnknownSync(
    e.Schema.Struct({
      on: e.Schema.Struct({ workflow_call: e.Schema.Struct({ secrets: e.Schema.Record(e.Schema.String, e.Schema.Unknown) }) }),
      permissions: e.Schema.OptionFromOptionalKey(Texts),
      jobs: e.Schema.Record(e.Schema.String, e.Schema.Struct({ permissions: e.Schema.OptionFromOptionalKey(Texts), steps: e.Schema.Array(Step) })),
    }),
  )(Bun.YAML.parse(workflowText));
  const jobNamed = (name: string) => e.Option.getOrThrow(e.Record.get(workflow.jobs, name));

  test("keeps permissions strictly limited to contents: read and id-token: write with no new secrets", () => {
    expect(workflow.permissions).toEqual(e.Option.none());
    expect(Object.keys(workflow.on.workflow_call.secrets)).toEqual(["SECRETS"]);
    expect(workflowText).not.toContain("pull_request_target");

    const allowedPermissions = { contents: "read", "id-token": "write" };
    const permissions = e.Record.map(workflow.jobs, (job) => job.permissions);
    expect(e.Record.getSomes(permissions)).toEqual({
      "prepare-dependency": allowedPermissions,
      context: allowedPermissions,
      build: allowedPermissions,
      deploy: allowedPermissions,
    });
    // A job that names none has its caller's, so it must do nothing with them.
    expect(Object.keys(workflow.jobs).filter((name) => !e.Record.has(e.Record.getSomes(permissions), name))).toEqual(["read-deploy-plan"]);
    expect(jobNamed("read-deploy-plan").steps.map(({ uses }) => uses)).toEqual([e.Option.none()]);
  });

  test("instruments context, build, and deploy jobs with always-run non-fatal telemetry emission", () => {
    for (const trackedJob of ["context", "build", "deploy"] as const) {
      const { steps } = jobNamed(trackedJob);
      expect(e.Option.flatMap(e.Array.head(steps), ({ id }) => id)).toEqual(e.Option.some("telemetry-start"));
      const last = e.Option.getOrThrow(e.Array.last(steps));
      expect(last).toMatchObject({
        name: e.Option.some("Emit Telemetry"),
        if: e.Option.some("always()"),
        "continue-on-error": e.Option.some(true),
        uses: e.Option.some("jive-sh/jive/.github/actions/emit-telemetry@main"),
      });
      expect(e.Option.getOrThrow(last.with)).toMatchObject({
        job: trackedJob,
        status: "${{ job.status }}",
        "started-at-ms": "${{ steps.telemetry-start.outputs['started-at-ms'] }}",
        "step-timings-file": "${{ steps.telemetry-start.outputs['step-timings-file'] }}",
        ...(trackedJob === "deploy" ? { environment: "${{ matrix.environment.name }}" } : {}),
      });
    }

    // GitHub Actions evaluates `${{ ... }}` expressions inside composite action metadata descriptions.
    const Described = e.Schema.Struct({ description: e.Schema.String });
    const actionManifest = e.Schema.decodeUnknownSync(e.Schema.Struct({ description: e.Schema.String, inputs: e.Schema.Record(e.Schema.String, Described) }))(
      Bun.YAML.parse(actionText),
    );
    expect(actionManifest.description).not.toContain("${{");
    for (const [inputName, inputDef] of Object.entries(actionManifest.inputs)) {
      expect(inputDef.description, `input ${inputName} description must not contain GitHub expression syntax`).not.toContain("${{");
    }
    const startManifest = e.Schema.decodeUnknownSync(e.Schema.Struct({ description: e.Schema.String, outputs: e.Schema.Record(e.Schema.String, Described) }))(
      Bun.YAML.parse(startActionText),
    );
    expect(startManifest.description).not.toContain("${{");
    for (const [outputName, outputDef] of Object.entries(startManifest.outputs)) {
      expect(outputDef.description, `output ${outputName} description must not contain GitHub expression syntax`).not.toContain("${{");
    }
  });

  test("contains zero bespoke HTTP/curl glue, zero vendor names/URLs, and zero package.json selectors", () => {
    const combinedTelemetryFiles = `${workflowText}\n${startActionText}\n${timeStepScriptText}\n${actionText}\n${scriptText}\n${telemetryModuleText}`;
    const forbiddenVendors = [/\bmaple\b/i, /\bdatadog\b/i, /\bgrafana\b/i, /\bhoneycomb\b/i, /\bsentry\b/i, /\bnewrelic\b/i, /\bprometheus\b/i, /\botlp\b/i];
    for (const pattern of forbiddenVendors) {
      expect(combinedTelemetryFiles).not.toMatch(pattern);
    }
    expect(`${startActionText}\n${timeStepScriptText}\n${actionText}\n${scriptText}\n${telemetryModuleText}`).not.toMatch(/\b(curl|wget|fetch)\b/i);
    expect(workflowText).not.toMatch(/\b(curl|wget)\b/i);

    const Manifest = e.Schema.fromJsonString(e.Schema.Struct({ jive: e.Schema.Record(e.Schema.String, e.Schema.Unknown) }));
    expect(Object.keys(e.Schema.decodeSync(Manifest)(readFileSync(PACKAGE_JSON_PATH, "utf8")).jive)).not.toContain("selectors");
  });
});
