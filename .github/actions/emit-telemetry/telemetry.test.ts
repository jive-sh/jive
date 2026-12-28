import { describe, expect, test } from "bun:test";
import * as e from "effect";
import {
  TELEMETRY_NAMESPACE,
  buildCliCommand,
  buildCliEnv,
  buildTelemetryPayload,
  classifyRefCategory,
  detectAbstractionFromPackageJson,
  emitTelemetry,
  normalizeAbstraction,
  normalizeEventName,
  normalizeOutcome,
  organizationOf,
  parseStepOutcomes,
  parseStepTimings,
  redactSensitiveText,
  startedAtMsIn,
} from "./telemetry";

/** Exact ID patterns from `jive-resource-provider-observability/src/internal/public/ids.ts`. */
const NAMESPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const METRIC_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,199}$/;

describe("CI telemetry payload builder and helpers", () => {
  test.each([
    {
      name: "explicit JIVE_ORGANIZATION overrides repository owner",
      maybeExplicitOrganization: e.Option.some("Acme-Org"),
      maybeRepositoryOwner: e.Option.some("jive-sh"),
      maybeExpected: e.Option.some("acme-org"),
    },
    {
      name: "falls back to lowercased repository owner",
      maybeExplicitOrganization: e.Option.some(""),
      maybeRepositoryOwner: e.Option.some("Jive-Sh"),
      maybeExpected: e.Option.some("jive-sh"),
    },
    {
      name: "rejects invalid org characters",
      maybeExplicitOrganization: e.Option.some("bad/org"),
      maybeRepositoryOwner: e.Option.some("jive-sh"),
      maybeExpected: e.Option.none(),
    },
    {
      name: "names none when both are missing",
      maybeExplicitOrganization: e.Option.none(),
      maybeRepositoryOwner: e.Option.none(),
      maybeExpected: e.Option.none(),
    },
  ])("organizationOf: $name", ({ maybeExplicitOrganization, maybeRepositoryOwner, maybeExpected }) => {
    expect(organizationOf({ maybeExplicitOrganization, maybeRepositoryOwner })).toEqual(maybeExpected);
  });

  test.each([
    { name: "default branch push", eventName: "push", ref: "refs/heads/main", defaultBranch: "main", expected: "default_branch" },
    { name: "custom default branch", eventName: "push", ref: "refs/heads/trunk", defaultBranch: "trunk", expected: "default_branch" },
    { name: "non-default feature branch", eventName: "push", ref: "refs/heads/feat/secret-branch-name", defaultBranch: "main", expected: "branch" },
    { name: "pull_request event", eventName: "pull_request", ref: "refs/pull/42/merge", defaultBranch: "main", expected: "pull_request" },
    { name: "tag ref", eventName: "push", ref: "refs/tags/v1.0.0", defaultBranch: "main", expected: "tag" },
    { name: "unknown ref", eventName: "workflow_dispatch", ref: "", defaultBranch: "main", expected: "other" },
  ])("classifyRefCategory: $name", ({ eventName, ref, defaultBranch, expected }) => {
    expect(
      classifyRefCategory({ maybeEventName: e.Option.some(eventName), maybeRef: e.Option.some(ref), maybeDefaultBranch: e.Option.some(defaultBranch) }),
    ).toBe(expected);
  });

  test.each([
    {
      name: "explicit jive.extends",
      manifest: { jive: { extends: "Jive-Abstract-Library", cicd: {} } },
      expected: e.Option.some("jive-abstract-library"),
    },
    {
      name: "jive.abstract block takes precedence over library hooks",
      manifest: {
        scripts: { "jive:cicd:get-config": "jive-library cicd get-config", "jive:cicd:build": "jive-library cicd build && jive-abstraction build-template" },
        devDependencies: { "jive-abstract-abstraction": "0.8.0" },
        jive: { cicd: {}, library: {}, abstract: { replacements: { example: "packageName" } } },
      },
      expected: e.Option.some("jive-abstract-abstraction"),
    },
    {
      name: "library hooks ignore secondary non-cicd CLIs like jive-backend-convex lint-scans",
      manifest: {
        scripts: {
          "jive:cicd:get-config": "jive-library cicd get-config",
          "jive:cicd:build": "jive-library cicd build",
          "jive:cicd:audit": "jive-library cicd audit && jive-backend-convex lint-scans",
        },
        devDependencies: { "jive-abstract-backend-convex": "0.13.0", "jive-abstract-library": "0.22.0", "jive-abstract-organization": "0.33.3" },
        jive: { cicd: {}, library: {} },
      },
      expected: e.Option.some("jive-abstract-library"),
    },
    {
      name: "backend-convex hooks resolve even with multiple abstract dependencies",
      manifest: {
        scripts: {
          "jive:cicd:get-config": "jive-backend-convex cicd get-config",
          "jive:cicd:build": "jive-backend-convex cicd build",
          "jive:cicd:audit": "jive-backend-convex cicd audit && git diff --exit-code convex/_generated",
        },
        dependencies: { "jive-abstract-connector": "0.14.0", "jive-abstract-organization": "0.39.0" },
        devDependencies: { "jive-abstract-backend-convex": "0.9.2" },
      },
      expected: e.Option.some("jive-abstract-backend-convex"),
    },
    {
      name: "connector hooks resolve to jive-abstract-connector",
      manifest: {
        scripts: { "jive:cicd:get-config": "jive-connector cicd get-config", "jive:cicd:build": "jive-connector cicd build" },
        dependencies: { "jive-abstract-connector": "0.14.0" },
      },
      expected: e.Option.some("jive-abstract-connector"),
    },
    {
      name: "organization hooks with pre-command prefix resolve to jive-abstract-organization",
      manifest: {
        scripts: { "jive:cicd:get-config": "jive-organization cicd get-config", "jive:cicd:build": "bun run prepare:legacy && jive-organization cicd build" },
        dependencies: { "jive-abstract-organization": "0.33.1", "jive-abstract-resource-provider-compute": "0.3.0" },
      },
      expected: e.Option.some("jive-abstract-organization"),
    },
    {
      name: "app-expo hooks resolve to jive-abstract-app-expo",
      manifest: {
        scripts: { "jive:cicd:get-config": "jive-app-expo cicd get-config", "jive:cicd:build": "jive-app-expo cicd build" },
      },
      expected: e.Option.some("jive-abstract-app-expo"),
    },
    {
      name: "resource-provider hooks resolve to jive-abstract-resource-provider",
      manifest: {
        scripts: { "jive:cicd:get-config": "jive-resource-provider cicd get-config" },
      },
      expected: e.Option.some("jive-abstract-resource-provider"),
    },
    {
      name: "bootstrapped source entrypoint hook resolves to jive-abstract-abstraction",
      manifest: {
        scripts: { "jive:cicd:get-config": "bun src/entrypoints/jive-abstraction.ts cicd get-config" },
      },
      expected: e.Option.some("jive-abstract-abstraction"),
    },
    {
      name: "jive.<kind> block matched against dependencies when hooks are custom",
      manifest: {
        scripts: { "jive:cicd:get-config": "bun custom-config.ts" },
        devDependencies: { "jive-abstract-app-expo": "0.14.0", "jive-abstract-library": "0.27.0" },
        jive: { cicd: {}, "app-expo": {} },
      },
      expected: e.Option.some("jive-abstract-app-expo"),
    },
    {
      name: "single jive-abstract-* dependency fallback",
      manifest: {
        scripts: { "jive:cicd:get-config": "bun custom-config.ts" },
        devDependencies: { "jive-abstract-library": "0.27.0" },
      },
      expected: e.Option.some("jive-abstract-library"),
    },
    {
      name: "ambiguous multiple abstract dependencies without hooks returns none",
      manifest: {
        devDependencies: { "jive-abstract-library": "0.27.0", "jive-abstract-connector": "0.20.0" },
      },
      expected: e.Option.none(),
    },
  ])("detectAbstractionFromPackageJson: $name", ({ manifest, expected }) => {
    expect(detectAbstractionFromPackageJson(JSON.stringify(manifest))).toEqual(expected);
  });

  test("detectAbstractionFromPackageJson and normalizeAbstraction handle invalid inputs safely", () => {
    expect(detectAbstractionFromPackageJson("not json")).toEqual(e.Option.none());
    expect(normalizeAbstraction(e.Option.some("  @Acme/Jive-Abstract-Custom  "))).toEqual(e.Option.some("@acme/jive-abstract-custom"));
    expect(normalizeAbstraction(e.Option.some("bad name with spaces"))).toEqual(e.Option.none());
  });

  test("normalizes event names, outcomes, startedAtMs, step outcomes, and step timings", () => {
    expect(normalizeEventName(e.Option.some("push"))).toBe("push");
    expect(normalizeEventName(e.Option.some("pull_request"))).toBe("pull_request");
    expect(normalizeEventName(e.Option.some("workflow_dispatch"))).toBe("workflow_dispatch");
    expect(normalizeEventName(e.Option.some("schedule"))).toBe("other");

    expect(normalizeOutcome(e.Option.some("success"))).toBe("success");
    expect(normalizeOutcome(e.Option.some("failure"))).toBe("failure");
    expect(normalizeOutcome(e.Option.some("cancelled"))).toBe("cancelled");
    expect(normalizeOutcome(e.Option.some(""))).toBe("unknown");

    expect(startedAtMsIn(e.Option.some("1735200000000"))).toEqual(e.Option.some(1735200000000));
    for (const raw of ["not-a-number", "", "0", "-1", "1.5", "9".repeat(20)]) expect(startedAtMsIn(e.Option.some(raw))).toEqual(e.Option.none());

    expect(parseStepOutcomes("checkout=success,setup-bun=success,install=skipped,build=failure,audit:tsc=success,audit=,bad!name=success")).toEqual([
      { step: "checkout", outcome: "success" },
      { step: "setup-bun", outcome: "success" },
      { step: "build", outcome: "failure" },
      { step: "audit:tsc", outcome: "success" },
    ]);

    const ndjson = [
      JSON.stringify({ step: "install", startedAtMs: 1_735_200_002_000, durationMs: 1450.4, outcome: "success" }),
      "not valid json",
      JSON.stringify({ step: "audit:tsc", durationMs: 3100, outcome: "failure" }),
      JSON.stringify({ step: "audit:lint-scans", durationMs: -5, outcome: "success" }),
      JSON.stringify({ step: "bad!step", durationMs: 100, outcome: "success" }),
      JSON.stringify({ step: "deploy:plan", startedAtMs: 1_735_200_009_000, durationMs: 420, outcome: "success" }),
    ].join("\n");
    expect(parseStepTimings(ndjson)).toEqual([
      { step: "install", outcome: "success", durationMs: 1450, maybeStartedAtMs: e.Option.some(1_735_200_002_000) },
      { step: "audit:tsc", outcome: "failure", durationMs: 3100, maybeStartedAtMs: e.Option.none() },
      { step: "deploy:plan", outcome: "success", durationMs: 420, maybeStartedAtMs: e.Option.some(1_735_200_009_000) },
    ]);
  });

  test("buildTelemetryPayload emits ci.job.* and ci.step.duration with abstraction, setup synthesis, and sub-step merge", () => {
    const payload = buildTelemetryPayload({
      repository: "jive-sh/jive",
      maybeAbstraction: e.Option.some("jive-abstract-library"),
      job: "build",
      maybeStatus: e.Option.some("success"),
      maybeEventName: e.Option.some("push"),
      maybeRef: e.Option.some("refs/heads/main"),
      maybeDefaultBranch: e.Option.some("main"),
      maybeEnvironment: e.Option.none(),
      maybeStartedAtMs: e.Option.some(1_735_200_000_000),
      nowMs: 1_735_200_012_500,
      stepOutcomes: [
        { step: "checkout", outcome: "success" },
        { step: "setup-bun", outcome: "success" },
        { step: "build", outcome: "success" },
        { step: "audit", outcome: "success" },
      ],
      stepTimings: [
        { step: "build", outcome: "success", durationMs: 2_500, maybeStartedAtMs: e.Option.some(1_735_200_003_000) },
        { step: "audit:tsc", outcome: "success", durationMs: 1_200, maybeStartedAtMs: e.Option.some(1_735_200_006_000) },
        { step: "audit:fmt", outcome: "success", durationMs: 300, maybeStartedAtMs: e.Option.some(1_735_200_007_500) },
        { step: "audit", outcome: "success", durationMs: 4_000, maybeStartedAtMs: e.Option.some(1_735_200_005_800) },
        { step: "deploy:plan", outcome: "success", durationMs: 120, maybeStartedAtMs: e.Option.some(1_735_200_010_000) },
        { step: "deploy:plan", outcome: "success", durationMs: 150, maybeStartedAtMs: e.Option.some(1_735_200_010_000) },
      ],
    });

    expect(NAMESPACE_ID_PATTERN.test(TELEMETRY_NAMESPACE)).toBe(true);
    expect(payload.metrics.map((metric) => metric.name)).toEqual(["ci.job.runs", "ci.job.duration", "ci.step.runs", "ci.step.duration"]);
    for (const metric of payload.metrics) {
      expect(METRIC_NAME_PATTERN.test(metric.name)).toBe(true);
      expect(metric.samples.length).toBeGreaterThan(0);
      for (const sample of metric.samples) {
        expect(Number.isFinite(sample.timestamp)).toBe(true);
        expect(Number.isFinite(sample.value)).toBe(true);
        expect(e.Record.get(sample.attributes, "abstraction")).toEqual(e.Option.some("jive-abstract-library"));
        expect(e.Record.get(sample.attributes, "repository")).toEqual(e.Option.some("jive-sh/jive"));
        // Low-cardinality check: never commit SHAs, branch names, or secrets in attributes.
        expect(Object.keys(sample.attributes)).not.toContain("sha");
        expect(Object.keys(sample.attributes)).not.toContain("commit");
        expect(Object.keys(sample.attributes)).not.toContain("branch");
        expect(Object.keys(sample.attributes)).not.toContain("run_id");
      }
    }

    const stepRuns = e.Option.getOrThrow(e.Array.findFirst(payload.metrics, ({ name }) => name === "ci.step.runs"));
    expect(stepRuns.samples.map(({ attributes }) => e.Record.get(attributes, "step"))).toEqual([
      e.Option.some("checkout"),
      e.Option.some("setup-bun"),
      e.Option.some("build"),
      e.Option.some("audit"),
      e.Option.some("audit:tsc"),
      e.Option.some("audit:fmt"),
      e.Option.some("deploy:plan"),
      e.Option.some("deploy:plan"),
    ]);

    const stepDurations = e.Option.getOrThrow(e.Array.findFirst(payload.metrics, ({ name }) => name === "ci.step.duration"));
    expect(stepDurations.unit).toBe("ms");
    expect(
      stepDurations.samples.map(({ value, kind, attributes }) => ({
        step: e.Record.get(attributes, "step"),
        outcome: e.Record.get(attributes, "outcome"),
        value,
        kind,
      })),
    ).toEqual([
      { step: e.Option.some("setup"), outcome: e.Option.some("success"), value: 3_000, kind: "histogram" },
      { step: e.Option.some("build"), outcome: e.Option.some("success"), value: 2_500, kind: "histogram" },
      { step: e.Option.some("audit:tsc"), outcome: e.Option.some("success"), value: 1_200, kind: "histogram" },
      { step: e.Option.some("audit:fmt"), outcome: e.Option.some("success"), value: 300, kind: "histogram" },
      { step: e.Option.some("audit"), outcome: e.Option.some("success"), value: 4_000, kind: "histogram" },
      { step: e.Option.some("deploy:plan"), outcome: e.Option.some("success"), value: 120, kind: "histogram" },
      { step: e.Option.some("deploy:plan"), outcome: e.Option.some("success"), value: 150, kind: "histogram" },
    ]);
    // Repeated deploy:plan samples get distinct timestamps so neither observation overwrites the other.
    const deployPlanTimestamps = stepDurations.samples
      .filter(({ attributes }) => e.Option.contains(e.Record.get(attributes, "step"), "deploy:plan"))
      .map(({ timestamp }) => timestamp);
    expect(deployPlanTimestamps).toEqual([1_735_200_010_120, 1_735_200_010_150]);
  });

  test("buildTelemetryPayload omits durations when timing data is missing and never passes --connector", () => {
    const payload = buildTelemetryPayload({
      repository: "jive-sh/example",
      maybeAbstraction: e.Option.none(),
      job: "context",
      maybeStatus: e.Option.some("failure"),
      maybeEventName: e.Option.some("pull_request"),
      maybeRef: e.Option.some("refs/pull/99/merge"),
      maybeDefaultBranch: e.Option.none(),
      maybeEnvironment: e.Option.none(),
      maybeStartedAtMs: e.Option.none(),
      nowMs: 1_735_200_005_000,
      stepOutcomes: [],
      stepTimings: [],
    });
    expect(payload.metrics).toMatchObject([{ name: "ci.job.runs", samples: [{ value: 1 }] }]);
    expect(payload.metrics.flatMap(({ samples }) => samples.map(({ attributes }) => attributes))).toEqual([
      { repository: "jive-sh/example", abstraction: "unknown", job: "context", outcome: "failure", event: "pull_request", ref_category: "pull_request" },
    ]);

    const fallbackCmd = buildCliCommand({ organization: "jive-sh", maybeJiveBin: e.Option.none() });
    expect(fallbackCmd).toEqual(["bunx", "@jive-sh/jive", "org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "cicd", "--input", "-"]);
    expect(buildCliCommand({ organization: "jive-sh", maybeJiveBin: e.Option.some("/opt/jive") })).toEqual(["/opt/jive", ...fallbackCmd.slice(2)]);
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
      JIVE_CI_STEP_TIMINGS_FILE: "/runner/temp/timings.jsonl",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      CI: "true",
    });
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
        nowMs: 1_735_200_005_000,
        maybeJiveBin: e.Option.some("jive"),
        timeoutMs: 50,
        maybePackageJsonText: e.Option.none(),
        maybeStepTimingsText: e.Option.none(),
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
      maybeJiveBin: e.Option.some("jive"),
      timeoutMs: 50,
      maybePackageJsonText: e.Option.none(),
      maybeStepTimingsText: e.Option.none(),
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
      maybeJiveBin: e.Option.some("jive"),
      timeoutMs: 50,
      maybePackageJsonText: e.Option.none(),
      maybeStepTimingsText: e.Option.none(),
      runner: async () => ({ exitCode: 137, stderr: "", timedOut: true }),
    });
    expect(timedOut.status).toBe("skipped");
    expect(timedOut.message).toContain("timed out");
    expect(timedOut.message).not.toContain(fakeOidcToken);
  });
});
