/**
 * Emits low-cardinality CI job and step telemetry metrics to an organization's bound observability
 * connector via the vendor-agnostic Jive CLI v2 command:
 *
 *   jive org <org> on observability.metric ingestBatch --id cicd --input -
 *
 * Relies solely on GitHub Actions CI OIDC (`id-token: write`) with zero GitHub Actions secrets,
 * zero direct HTTP calls, and zero vendor-specific names or endpoints. Telemetry emission is
 * strictly non-fatal so missing connectors, missing grants, fork PRs, or transient network errors
 * never fail a CI job.
 */

import * as e from "effect";

export const TELEMETRY_NAMESPACE = "cicd";
export const TELEMETRY_RESOURCE_TARGET = "observability.metric";
export const TELEMETRY_ACTION = "ingestBatch";
export const CI_STEP_TIMINGS_ENV = "JIVE_CI_STEP_TIMINGS_FILE";
export const DEFAULT_CLI_TIMEOUT_MS = 30_000;

const TrackedJob = e.Schema.Literals(["context", "build", "deploy"]);
export type TrackedJob = typeof TrackedJob.Type;

/** How a job or a step that ran ended, as GitHub names it. */
const ExecutedOutcome = e.Schema.Literals(["success", "failure", "cancelled"]);
export type ExecutedStepOutcome = typeof ExecutedOutcome.Type;
export type OutcomeCategory = ExecutedStepOutcome | "unknown";
const NamedEvent = e.Schema.Literals(["push", "pull_request", "workflow_dispatch"]);
export type EventCategory = typeof NamedEvent.Type | "other";
export type RefCategory = "default_branch" | "branch" | "pull_request" | "tag" | "other";
export type MetricKind = "gauge" | "counter" | "histogram";

/** Mirrors `MetricSample` in `jive-resource-provider-observability`. */
export interface MetricSample {
  readonly timestamp: number;
  readonly value: number;
  readonly kind: MetricKind;
  readonly attributes: Readonly<Record<string, string>>;
}

/** Mirrors `MetricBatchItem` in `jive-resource-provider-observability`. */
export interface MetricBatchItem {
  readonly name: string;
  readonly unit: string;
  readonly samples: ReadonlyArray<MetricSample>;
}

/** Stdin `--input -` payload for `observability.metric ingestBatch` (paired with `--id <namespace>`). */
export interface IngestBatchInput {
  readonly metrics: ReadonlyArray<MetricBatchItem>;
}

export interface StepOutcomeEntry {
  readonly step: string;
  readonly outcome: ExecutedStepOutcome;
}

export interface StepTimingEntry {
  readonly step: string;
  readonly outcome: ExecutedStepOutcome;
  readonly durationMs: number;
  readonly maybeStartedAtMs: e.Option.Option<number>;
}

export interface TelemetryJobInput {
  readonly repository: string;
  readonly maybeAbstraction: e.Option.Option<string>;
  readonly job: TrackedJob;
  readonly maybeStatus: e.Option.Option<string>;
  readonly maybeEventName: e.Option.Option<string>;
  readonly maybeRef: e.Option.Option<string>;
  readonly maybeDefaultBranch: e.Option.Option<string>;
  readonly maybeEnvironment: e.Option.Option<string>;
  readonly maybeStartedAtMs: e.Option.Option<number>;
  readonly nowMs: number;
  readonly stepOutcomes: ReadonlyArray<StepOutcomeEntry>;
  readonly stepTimings: ReadonlyArray<StepTimingEntry>;
}

const ORGANIZATION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STEP_NAME_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const ABSTRACTION_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

const CICD_HOOK_SCRIPTS: ReadonlyArray<string> = [
  "jive:cicd:get-config",
  "jive:cicd:build",
  "jive:cicd:audit",
  "jive:cicd:deploy:plan",
  "jive:cicd:upload-artifacts",
  "jive:cicd:deploy",
];
const SETUP_STEP_NAMES: ReadonlySet<string> = new Set(["checkout", "download-artifacts", "setup-bun"]);

const PackageManifest = e.Schema.fromJsonString(
  e.Schema.Struct({
    scripts: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
    dependencies: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
    devDependencies: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
    jive: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.Unknown)),
  }),
);

const UnknownObject = e.Schema.Record(e.Schema.String, e.Schema.Unknown);

const RawStepTiming = e.Schema.fromJsonString(
  e.Schema.Struct({
    step: e.Schema.String,
    durationMs: e.Schema.Number,
    outcome: e.Schema.String,
    startedAtMs: e.Schema.OptionFromOptionalKey(e.Schema.Number),
  }),
);

/** What an environment variable holds without the spaces around it; none when that is nothing. */
const trimmed = (maybeRaw: e.Option.Option<string>): e.Option.Option<string> =>
  e.pipe(
    maybeRaw,
    e.Option.map((raw) => raw.trim()),
    e.Option.filter((text) => text !== ""),
  );

/** Normalizes a candidate abstract package name; none when empty or invalid. */
export function normalizeAbstraction(maybeRaw: e.Option.Option<string>): e.Option.Option<string> {
  return e.pipe(
    trimmed(maybeRaw),
    e.Option.map((name) => name.toLowerCase()),
    e.Option.filter((name) => ABSTRACTION_PATTERN.test(name)),
  );
}

/**
 * Automatically discovers the Jive abstract package name (for example `jive-abstract-library` or
 * `jive-abstract-connector`) from a repository's `package.json` with zero hand-configuration:
 *
 * 1. Explicit `jive.extends` string when present.
 * 2. `jive.abstract` object block -> `jive-abstract-abstraction` (every abstract extends it).
 * 3. `jive-<kind>` CLI calls in the six `jive:cicd:*` hook scripts -> `jive-abstract-<kind>`.
 * 4. A `jive.<kind>` block whose matching `jive-abstract-<kind>` appears in dependencies.
 * 5. A single `jive-abstract-*` dependency across `dependencies` and `devDependencies`.
 */
export function detectAbstractionFromPackageJson(rawJson: string): e.Option.Option<string> {
  const maybeManifest = e.Schema.decodeUnknownOption(PackageManifest)(rawJson);
  if (e.Option.isNone(maybeManifest)) return e.Option.none();
  const manifest = maybeManifest.value;

  if (e.Option.isSome(manifest.jive)) {
    const jiveBlock = manifest.jive.value;
    const maybeExplicitExtends = e.pipe(e.Record.get(jiveBlock, "extends"), e.Option.filter(e.Schema.is(e.Schema.String)), normalizeAbstraction);
    if (e.Option.isSome(maybeExplicitExtends)) return maybeExplicitExtends;

    const maybeAbstractBlock = e.pipe(e.Record.get(jiveBlock, "abstract"), e.Option.filter(e.Schema.is(UnknownObject)));
    if (e.Option.isSome(maybeAbstractBlock)) return e.Option.some("jive-abstract-abstraction");
  }

  if (e.Option.isSome(manifest.scripts)) {
    const counts = new Map<string, { readonly count: number; readonly firstHookIndex: number }>();
    for (const [hookIndex, hookName] of CICD_HOOK_SCRIPTS.entries()) {
      const maybeCommand = e.Record.get(manifest.scripts.value, hookName);
      if (e.Option.isNone(maybeCommand)) continue;
      const matcher = /(?:^|[\s&|;/(])jive-([a-z0-9][a-z0-9-]*)(?:\.ts)?\s+cicd\b/gi;
      for (const match of maybeCommand.value.matchAll(matcher)) {
        const maybeKind = e.Option.fromUndefinedOr(match[1]);
        if (e.Option.isNone(maybeKind)) continue;
        const maybeCandidate = normalizeAbstraction(e.Option.some(`jive-abstract-${maybeKind.value}`));
        if (e.Option.isNone(maybeCandidate)) continue;
        const candidate = maybeCandidate.value;
        const maybePrev = e.Option.fromUndefinedOr(counts.get(candidate));
        counts.set(
          candidate,
          e.Option.match(maybePrev, {
            onNone: () => ({ count: 1, firstHookIndex: hookIndex }),
            onSome: (prev) => ({ count: prev.count + 1, firstHookIndex: prev.firstHookIndex }),
          }),
        );
      }
    }
    const ranked = [...counts.entries()].toSorted(
      ([leftName, left], [rightName, right]) => right.count - left.count || left.firstHookIndex - right.firstHookIndex || leftName.localeCompare(rightName),
    );
    const maybeTop = e.Array.head(ranked);
    if (e.Option.isSome(maybeTop)) return e.Option.some(maybeTop.value[0]);
  }

  const allDeps = new Set<string>(
    [
      ...e.Option.match(manifest.dependencies, { onNone: () => [], onSome: (deps) => Object.keys(deps) }),
      ...e.Option.match(manifest.devDependencies, { onNone: () => [], onSome: (deps) => Object.keys(deps) }),
    ].map((dep) => dep.toLowerCase()),
  );

  if (e.Option.isSome(manifest.jive)) {
    for (const key of Object.keys(manifest.jive.value)) {
      const lowered = key.toLowerCase();
      if (lowered === "cicd" || lowered === "extends") continue;
      const candidate = `jive-abstract-${lowered}`;
      if (allDeps.has(candidate) && ABSTRACTION_PATTERN.test(candidate)) {
        return e.Option.some(candidate);
      }
    }
  }

  const abstractDeps = [...allDeps].filter((dep) => dep.startsWith("jive-abstract-") && ABSTRACTION_PATTERN.test(dep));
  if (abstractDeps.length === 1) return e.Array.head(abstractDeps);

  return e.Option.none();
}

/** The organization a run reports to: the one it names, else its repository's owner; none when that is no organization's name. */
export function organizationOf(input: {
  readonly maybeExplicitOrganization: e.Option.Option<string>;
  readonly maybeRepositoryOwner: e.Option.Option<string>;
}): e.Option.Option<string> {
  return e.pipe(
    trimmed(input.maybeExplicitOrganization),
    e.Option.orElse(() => trimmed(input.maybeRepositoryOwner)),
    e.Option.map((name) => name.toLowerCase()),
    e.Option.filter((name) => ORGANIZATION_PATTERN.test(name)),
  );
}

export function normalizeEventName(maybeEventName: e.Option.Option<string>): EventCategory {
  return e.pipe(
    trimmed(maybeEventName),
    e.Option.map((name) => name.toLowerCase()),
    e.Option.filter(e.Schema.is(NamedEvent)),
    e.Option.getOrElse(() => "other" as const),
  );
}

export function normalizeOutcome(maybeStatus: e.Option.Option<string>): OutcomeCategory {
  return e.pipe(
    trimmed(maybeStatus),
    e.Option.map((status) => status.toLowerCase()),
    e.Option.filter(e.Schema.is(ExecutedOutcome)),
    e.Option.getOrElse(() => "unknown" as const),
  );
}

export function classifyRefCategory(input: {
  readonly maybeEventName: e.Option.Option<string>;
  readonly maybeRef: e.Option.Option<string>;
  readonly maybeDefaultBranch: e.Option.Option<string>;
}): RefCategory {
  const maybeRef = trimmed(input.maybeRef);
  const refStartsWith = (prefix: string) => e.Option.exists(maybeRef, (ref) => ref.startsWith(prefix));
  if (normalizeEventName(input.maybeEventName) === "pull_request" || refStartsWith("refs/pull/")) {
    return "pull_request";
  }
  if (refStartsWith("refs/tags/")) {
    return "tag";
  }
  const defaultBranch = e.Option.getOrElse(trimmed(input.maybeDefaultBranch), () => "main");
  if (e.Option.contains(maybeRef, `refs/heads/${defaultBranch}`)) {
    return "default_branch";
  }
  if (refStartsWith("refs/heads/")) {
    return "branch";
  }
  return "other";
}

/** The moment a job's first step wrote down, none when it is no time. */
export function startedAtMsIn(maybeRaw: e.Option.Option<string>): e.Option.Option<number> {
  return e.pipe(
    trimmed(maybeRaw),
    e.Option.filter((text) => /^\d+$/.test(text)),
    e.Option.map(Number),
    e.Option.filter((moment) => Number.isSafeInteger(moment) && moment > 0),
  );
}

/**
 * Parses comma-separated `step=outcome` pairs from GitHub Actions step expressions, retaining only
 * executed steps (`success`, `failure`, `cancelled`) and skipping `"skipped"` or empty entries.
 */
export function parseStepOutcomes(raw: string): ReadonlyArray<StepOutcomeEntry> {
  const entries: Array<StepOutcomeEntry> = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const pair = part.trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const step = pair.slice(0, eq).trim().toLowerCase();
    const outcome = pair
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    if (!STEP_NAME_PATTERN.test(step) || seen.has(step)) continue;
    if (e.Schema.is(ExecutedOutcome)(outcome)) {
      seen.add(step);
      entries.push({ step, outcome });
    }
  }
  return entries;
}

/**
 * Parses NDJSON step timing records written by pipeline steps and abstract hooks, ignoring blank
 * or malformed lines so a partial or corrupted timing log never blocks telemetry emission.
 */
export function parseStepTimings(rawText: string): ReadonlyArray<StepTimingEntry> {
  const entries: Array<StepTimingEntry> = [];
  for (const line of rawText.split(/\r?\n/)) {
    const text = line.trim();
    if (text === "") continue;
    const maybeDecoded = e.Schema.decodeUnknownOption(RawStepTiming)(text);
    if (e.Option.isNone(maybeDecoded)) continue;
    const raw = maybeDecoded.value;
    const step = raw.step.trim().toLowerCase();
    const outcome = raw.outcome.trim().toLowerCase();
    if (!STEP_NAME_PATTERN.test(step) || !e.Schema.is(ExecutedOutcome)(outcome)) continue;
    if (!Number.isFinite(raw.durationMs) || raw.durationMs < 0) continue;
    const maybeStartedAtMs = e.pipe(
      raw.startedAtMs,
      e.Option.map(Math.round),
      e.Option.filter((moment) => Number.isSafeInteger(moment) && moment > 0),
    );
    entries.push({
      step,
      outcome,
      durationMs: Math.round(raw.durationMs),
      maybeStartedAtMs,
    });
  }
  return entries;
}

function synthesizeSetupTiming(input: {
  readonly maybeStartedAtMs: e.Option.Option<number>;
  readonly stepOutcomes: ReadonlyArray<StepOutcomeEntry>;
  readonly stepTimings: ReadonlyArray<StepTimingEntry>;
}): e.Option.Option<StepTimingEntry> {
  if (e.Option.isNone(input.maybeStartedAtMs)) return e.Option.none();
  if (input.stepTimings.some(({ step }) => step === "setup")) return e.Option.none();
  const setupSteps = input.stepOutcomes.filter(({ step }) => SETUP_STEP_NAMES.has(step));
  if (setupSteps.length === 0) return e.Option.none();
  const recordedStarts = e.Array.getSomes(input.stepTimings.map(({ maybeStartedAtMs }) => maybeStartedAtMs));
  if (recordedStarts.length === 0) return e.Option.none();

  const earliestStartMs = Math.min(...recordedStarts);
  const jobStartedAtMs = input.maybeStartedAtMs.value;
  const outcome: ExecutedStepOutcome = setupSteps.some((entry) => entry.outcome === "failure")
    ? "failure"
    : setupSteps.some((entry) => entry.outcome === "cancelled")
      ? "cancelled"
      : "success";
  return e.Option.some({
    step: "setup",
    outcome,
    durationMs: Math.max(0, Math.round(earliestStartMs - jobStartedAtMs)),
    maybeStartedAtMs: e.Option.some(jobStartedAtMs),
  });
}

/**
 * Builds a low-cardinality `observability.metric` `ingestBatch` input matching
 * `jive-resource-provider-observability`'s `metricBatchItem` schema.
 */
export function buildTelemetryPayload(input: TelemetryJobInput): IngestBatchInput {
  const timestamp = Number.isFinite(input.nowMs) && input.nowMs > 0 ? Math.round(input.nowMs) : Date.now();
  const repository = input.repository.trim() || "unknown";
  const abstraction = e.Option.getOrElse(normalizeAbstraction(input.maybeAbstraction), () => "unknown");
  const attributesOf = (own: Readonly<Record<string, string>>): Readonly<Record<string, string>> => ({
    repository,
    abstraction,
    job: input.job,
    ...own,
    event: normalizeEventName(input.maybeEventName),
    ref_category: classifyRefCategory(input),
    ...e.pipe(
      trimmed(input.maybeEnvironment),
      e.Option.filter((environment) => ENVIRONMENT_PATTERN.test(environment)),
      e.Option.match({ onNone: () => ({}), onSome: (environment) => ({ environment }) }),
    ),
  });
  const baseAttributes = attributesOf({ outcome: normalizeOutcome(input.maybeStatus) });

  const metrics: Array<MetricBatchItem> = [
    {
      name: "ci.job.runs",
      unit: "1",
      samples: [
        {
          timestamp,
          value: 1,
          kind: "counter",
          attributes: baseAttributes,
        },
      ],
    },
  ];

  if (e.Option.isSome(input.maybeStartedAtMs)) {
    const durationMs = Math.max(0, Math.round(timestamp - input.maybeStartedAtMs.value));
    metrics.push({
      name: "ci.job.duration",
      unit: "ms",
      samples: [
        {
          timestamp,
          value: durationMs,
          kind: "histogram",
          attributes: baseAttributes,
        },
      ],
    });
  }

  const outcomeStepNames = new Set(input.stepOutcomes.map(({ step }) => step));
  const subStepRuns: Array<StepOutcomeEntry> = [];
  for (const timing of input.stepTimings) {
    if (!outcomeStepNames.has(timing.step)) {
      subStepRuns.push({ step: timing.step, outcome: timing.outcome });
    }
  }
  const allStepRuns = [...input.stepOutcomes, ...subStepRuns];

  if (allStepRuns.length > 0) {
    const lastRunTsByKey = new Map<string, number>();
    metrics.push({
      name: "ci.step.runs",
      unit: "1",
      samples: allStepRuns.map(({ step, outcome }) => {
        const key = `${step}\0${outcome}`;
        const sampleTs = e.Option.match(e.Option.fromUndefinedOr(lastRunTsByKey.get(key)), {
          onNone: () => timestamp,
          onSome: (prev) => prev + 1,
        });
        lastRunTsByKey.set(key, sampleTs);
        return {
          timestamp: sampleTs,
          value: 1,
          kind: "counter",
          attributes: attributesOf({ step, outcome }),
        };
      }),
    });
  }

  const maybeSetupTiming = synthesizeSetupTiming(input);
  const resolvedStepTimings: ReadonlyArray<StepTimingEntry> = [...e.Option.toArray(maybeSetupTiming), ...input.stepTimings];
  if (resolvedStepTimings.length > 0) {
    const lastDurationTsByKey = new Map<string, number>();
    metrics.push({
      name: "ci.step.duration",
      unit: "ms",
      samples: resolvedStepTimings.map(({ step, outcome, durationMs, maybeStartedAtMs }) => {
        const baseTs = e.Option.match(maybeStartedAtMs, {
          onNone: () => timestamp,
          onSome: (startedAtMs) => Math.min(timestamp, Math.max(startedAtMs, Math.round(startedAtMs + durationMs))),
        });
        const key = `${step}\0${outcome}`;
        const sampleTs = e.Option.match(e.Option.fromUndefinedOr(lastDurationTsByKey.get(key)), {
          onNone: () => baseTs,
          onSome: (prev) => (baseTs <= prev ? prev + 1 : baseTs),
        });
        lastDurationTsByKey.set(key, sampleTs);
        return {
          timestamp: sampleTs,
          value: durationMs,
          kind: "histogram",
          attributes: attributesOf({ step, outcome }),
        };
      }),
    });
  }

  return { metrics };
}

/** Builds the exact vendor-agnostic CLI v2 command arguments for `observability.metric ingestBatch`, for the jive installed here or npm's. */
export function buildCliCommand(input: { readonly organization: string; readonly maybeJiveBin: e.Option.Option<string> }): ReadonlyArray<string> {
  return [
    ...e.Option.match(input.maybeJiveBin, { onNone: () => ["bunx", "@jive-sh/jive"], onSome: (jiveBin) => [jiveBin] }),
    "org",
    input.organization,
    "on",
    TELEMETRY_RESOURCE_TARGET,
    TELEMETRY_ACTION,
    "--id",
    TELEMETRY_NAMESPACE,
    "--input",
    "-",
  ];
}

/** Scrubs known credential values and JWT/bearer shapes before any diagnostic line is logged. */
export function redactSensitiveText(text: string, secrets: ReadonlyArray<string>): string {
  let scrubbed = text.replace(JWT_PATTERN, "[redacted-jwt]").replace(BEARER_PATTERN, "Bearer [redacted]");
  for (const secret of secrets) {
    if (secret.length >= 4) {
      scrubbed = scrubbed.split(secret).join("[redacted]");
    }
  }
  return scrubbed.replace(/\s+/g, " ").trim();
}

export interface CliRunRequest {
  readonly command: ReadonlyArray<string>;
  readonly stdin: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface CliRunResponse {
  readonly exitCode: number;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type CliRunner = (request: CliRunRequest) => Promise<CliRunResponse>;

const CLI_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "RUNNER_TEMP",
  "RUNNER_TOOL_CACHE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
  "BUN_TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "GITHUB_ACTIONS",
  "GITHUB_REPOSITORY",
  "GITHUB_REPOSITORY_OWNER",
  "GITHUB_REF",
  "GITHUB_EVENT_NAME",
  "JIVE_ORGANIZATION",
  "JIVE_HOME",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "PATHEXT",
]);

/**
 * Selects only the runner, proxy, Bun, and GitHub OIDC variables the telemetry CLI needs so
 * deploy-phase secrets exported into `GITHUB_ENV` never enter the telemetry subprocess.
 */
export function buildCliEnv(sourceEnv: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return {
    ...e.Record.filter(sourceEnv, (_, name) => CLI_ENV_ALLOWLIST.has(name)),
    // Ensure `CI=true` so package postinstall never attempts daemon registration on a runner.
    CI: "true",
  };
}

/** Runs the command and waits for it, until `timeoutMs` are over. */
export async function runCli(request: CliRunRequest): Promise<CliRunResponse> {
  const env = buildCliEnv(request.env);

  const child = Bun.spawn([...request.command], {
    env,
    stdin: new Blob([request.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }, request.timeoutMs);

  try {
    const [, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exitCode, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export type EmitTelemetryResult =
  | { readonly status: "emitted"; readonly organization: string; readonly sampleCount: number; readonly message: string }
  | { readonly status: "skipped"; readonly message: string };

/**
 * Orchestrates CI telemetry emission from GitHub Actions environment variables. Never throws and
 * never includes OIDC request tokens or JWTs in its returned diagnostic message.
 */
export async function emitTelemetry(
  env: Readonly<Record<string, string>>,
  options: {
    readonly nowMs: number;
    readonly maybeJiveBin: e.Option.Option<string>;
    readonly timeoutMs: number;
    readonly runner: CliRunner;
    readonly maybePackageJsonText: e.Option.Option<string>;
    readonly maybeStepTimingsText: e.Option.Option<string>;
  },
): Promise<EmitTelemetryResult> {
  const maybeSet = (name: string) => e.Record.get(env, name);
  const secretValues = e.Array.getSomes([maybeSet("ACTIONS_ID_TOKEN_REQUEST_TOKEN"), maybeSet("ACTIONS_ID_TOKEN_REQUEST_URL")]);

  const named = e.Option.getOrElse(trimmed(maybeSet("TELEMETRY_JOB")), () => "");
  if (!e.Schema.is(TrackedJob)(named)) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped (unsupported job "${redactSensitiveText(named, secretValues)}")`,
    };
  }
  const job = named;

  if (e.Option.isNone(trimmed(maybeSet("ACTIONS_ID_TOKEN_REQUEST_URL"))) || e.Option.isNone(trimmed(maybeSet("ACTIONS_ID_TOKEN_REQUEST_TOKEN")))) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${job} (GitHub OIDC token endpoint is unavailable for this job)`,
    };
  }

  const maybeOrganization = organizationOf({
    maybeExplicitOrganization: maybeSet("JIVE_ORGANIZATION"),
    maybeRepositoryOwner: maybeSet("GITHUB_REPOSITORY_OWNER"),
  });
  if (e.Option.isNone(maybeOrganization)) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${job} (could not derive a valid Jive organization name)`,
    };
  }
  const organization = maybeOrganization.value;

  const maybeAbstraction = e.Option.orElse(e.Option.flatMap(options.maybePackageJsonText, detectAbstractionFromPackageJson), () =>
    normalizeAbstraction(maybeSet("TELEMETRY_ABSTRACTION")),
  );
  const stepTimings = e.Option.match(options.maybeStepTimingsText, {
    onNone: () => [],
    onSome: parseStepTimings,
  });

  const payload = buildTelemetryPayload({
    repository: e.Option.getOrElse(maybeSet("GITHUB_REPOSITORY"), () => ""),
    maybeAbstraction,
    job,
    maybeStatus: maybeSet("TELEMETRY_STATUS"),
    maybeEventName: maybeSet("GITHUB_EVENT_NAME"),
    maybeRef: maybeSet("GITHUB_REF"),
    maybeDefaultBranch: maybeSet("GITHUB_DEFAULT_BRANCH"),
    maybeEnvironment: maybeSet("TELEMETRY_ENVIRONMENT"),
    maybeStartedAtMs: startedAtMsIn(maybeSet("TELEMETRY_STARTED_AT_MS")),
    nowMs: options.nowMs,
    stepOutcomes: parseStepOutcomes(e.Option.getOrElse(maybeSet("TELEMETRY_STEP_OUTCOMES"), () => "")),
    stepTimings,
  });

  const sampleCount = payload.metrics.reduce((sum, metric) => sum + metric.samples.length, 0);
  const command = buildCliCommand({ organization, maybeJiveBin: options.maybeJiveBin });

  try {
    const response = await options.runner({
      command,
      stdin: JSON.stringify(payload),
      env,
      timeoutMs: options.timeoutMs,
    });
    if (response.timedOut) {
      return {
        status: "skipped",
        message: `jive telemetry: skipped for ${job} (CLI timed out after ${options.timeoutMs}ms)`,
      };
    }
    if (response.exitCode !== 0) {
      const detail = redactSensitiveText(response.stderr, secretValues).slice(0, 300);
      return {
        status: "skipped",
        message:
          detail !== "" ? `jive telemetry: skipped for ${job} (${detail})` : `jive telemetry: skipped for ${job} (CLI exited with status ${response.exitCode})`,
      };
    }
    return {
      status: "emitted",
      organization,
      sampleCount,
      message: `jive telemetry: emitted ${sampleCount} sample(s) for ${job} (${normalizeOutcome(maybeSet("TELEMETRY_STATUS"))}) to ${organization}`,
    };
  } catch (error) {
    const detail = redactSensitiveText(error instanceof Error ? error.message : String(error), secretValues).slice(0, 300);
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${job} (${detail || "CLI invocation failed"})`,
    };
  }
}
