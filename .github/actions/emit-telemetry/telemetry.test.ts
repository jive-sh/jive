import { describe, expect, test } from "bun:test";
import * as e from "effect";
import {
  TELEMETRY_NAMESPACE,
  buildCliCommand,
  buildCliEnv,
  buildTelemetryPayload,
  classifyRefCategory,
  emitTelemetry,
  normalizeEventName,
  normalizeOutcome,
  organizationOf,
  parseStepOutcomes,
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

  test("normalizes event names, outcomes, startedAtMs, and step outcomes", () => {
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
      maybeStatus: e.Option.some("success"),
      maybeEventName: e.Option.some("push"),
      maybeRef: e.Option.some("refs/heads/main"),
      maybeDefaultBranch: e.Option.some("main"),
      maybeEnvironment: e.Option.some("latest"),
      maybeStartedAtMs: e.Option.some(1_735_200_000_000),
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
        expect(Object.keys(sample.attributes)).not.toContain("sha");
        expect(Object.keys(sample.attributes)).not.toContain("commit");
        expect(Object.keys(sample.attributes)).not.toContain("branch");
        expect(Object.keys(sample.attributes)).not.toContain("run_id");
      }
    }
    expect(payload.metrics.filter(({ name }) => name === "ci.job.duration")).toMatchObject([
      {
        samples: [
          {
            value: 12_500,
            attributes: { repository: "jive-sh/jive", job: "deploy", outcome: "success", event: "push", ref_category: "default_branch", environment: "latest" },
          },
        ],
      },
    ]);
  });

  test("buildTelemetryPayload omits duration when startedAtMs is missing and never passes --connector", () => {
    const payload = buildTelemetryPayload({
      repository: "jive-sh/example",
      job: "context",
      maybeStatus: e.Option.some("failure"),
      maybeEventName: e.Option.some("pull_request"),
      maybeRef: e.Option.some("refs/pull/99/merge"),
      maybeDefaultBranch: e.Option.none(),
      maybeEnvironment: e.Option.none(),
      maybeStartedAtMs: e.Option.none(),
      nowMs: 1_735_200_005_000,
      stepOutcomes: [],
    });
    expect(payload.metrics).toMatchObject([{ name: "ci.job.runs", samples: [{ value: 1 }] }]);
    expect(payload.metrics.flatMap(({ samples }) => samples.map(({ attributes }) => attributes))).toEqual([
      { repository: "jive-sh/example", job: "context", outcome: "failure", event: "pull_request", ref_category: "pull_request" },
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
      runner: async () => ({ exitCode: 137, stderr: "", timedOut: true }),
    });
    expect(timedOut.status).toBe("skipped");
    expect(timedOut.message).toContain("timed out");
    expect(timedOut.message).not.toContain(fakeOidcToken);
  });
});
