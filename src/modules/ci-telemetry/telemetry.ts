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

export const TELEMETRY_NAMESPACE = "cicd";
export const TELEMETRY_RESOURCE_TARGET = "observability.metric";
export const TELEMETRY_ACTION = "ingestBatch";
export const DEFAULT_CLI_TIMEOUT_MS = 30_000;

export const TRACKED_JOBS = ["context", "build", "deploy"] as const;
export type TrackedJob = (typeof TRACKED_JOBS)[number];

export type OutcomeCategory = "success" | "failure" | "cancelled" | "unknown";
export type ExecutedStepOutcome = "success" | "failure" | "cancelled";
export type EventCategory = "push" | "pull_request" | "workflow_dispatch" | "other";
export type RefCategory = "default_branch" | "branch" | "pull_request" | "tag" | "other";
export type MetricKind = "gauge" | "counter" | "histogram";

/** Mirrors `MetricSample` in `jive-resource-provider-observability`. */
export interface MetricSample {
  readonly timestamp: number;
  readonly value: number;
  readonly kind: MetricKind;
  readonly attributes?: Readonly<Record<string, string>>;
}

/** Mirrors `MetricBatchItem` in `jive-resource-provider-observability`. */
export interface MetricBatchItem {
  readonly name: string;
  readonly unit?: string;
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

export interface TelemetryJobInput {
  readonly repository: string;
  readonly job: TrackedJob;
  readonly status?: string | undefined;
  readonly eventName?: string | undefined;
  readonly ref?: string | undefined;
  readonly defaultBranch?: string | undefined;
  readonly environment?: string | undefined;
  readonly startedAtMs?: number | undefined;
  readonly nowMs: number;
  readonly stepOutcomes?: ReadonlyArray<StepOutcomeEntry> | undefined;
}

const ORGANIZATION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const STEP_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

export function resolveOrganization(input: {
  readonly explicitOrganization?: string | undefined;
  readonly repositoryOwner?: string | undefined;
}): string | null {
  const candidate = (input.explicitOrganization?.trim() || input.repositoryOwner?.trim() || "").toLowerCase();
  return ORGANIZATION_PATTERN.test(candidate) ? candidate : null;
}

export function normalizeEventName(eventName?: string): EventCategory {
  const normalized = eventName?.trim().toLowerCase();
  if (normalized === "push" || normalized === "pull_request" || normalized === "workflow_dispatch") {
    return normalized;
  }
  return "other";
}

export function normalizeOutcome(status?: string): OutcomeCategory {
  const normalized = status?.trim().toLowerCase();
  if (normalized === "success" || normalized === "failure" || normalized === "cancelled") {
    return normalized;
  }
  return "unknown";
}

export function classifyRefCategory(input: {
  readonly eventName?: string | undefined;
  readonly ref?: string | undefined;
  readonly defaultBranch?: string | undefined;
}): RefCategory {
  const event = normalizeEventName(input.eventName);
  const ref = input.ref?.trim() ?? "";
  if (event === "pull_request" || ref.startsWith("refs/pull/")) {
    return "pull_request";
  }
  if (ref.startsWith("refs/tags/")) {
    return "tag";
  }
  const defaultBranch = input.defaultBranch?.trim() || "main";
  if (ref === `refs/heads/${defaultBranch}`) {
    return "default_branch";
  }
  if (ref.startsWith("refs/heads/")) {
    return "branch";
  }
  return "other";
}

export function parseStartedAtMs(raw?: string): number | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "" || !/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Parses comma-separated `step=outcome` pairs from GitHub Actions step expressions, retaining only
 * executed steps (`success`, `failure`, `cancelled`) and skipping `"skipped"` or empty entries.
 */
export function parseStepOutcomes(raw?: string): ReadonlyArray<StepOutcomeEntry> {
  if (raw === undefined || raw.trim() === "") return [];
  const entries: Array<StepOutcomeEntry> = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const step = trimmed.slice(0, eq).trim().toLowerCase();
    const outcome = trimmed.slice(eq + 1).trim().toLowerCase();
    if (!STEP_NAME_PATTERN.test(step) || seen.has(step)) continue;
    if (outcome === "success" || outcome === "failure" || outcome === "cancelled") {
      seen.add(step);
      entries.push({ step, outcome });
    }
  }
  return entries;
}

/**
 * Builds a low-cardinality `observability.metric` `ingestBatch` input matching
 * `jive-resource-provider-observability`'s `metricBatchItem` schema.
 */
export function buildTelemetryPayload(input: TelemetryJobInput): IngestBatchInput {
  const timestamp = Number.isFinite(input.nowMs) && input.nowMs > 0 ? Math.round(input.nowMs) : Date.now();
  const repository = input.repository.trim() || "unknown";
  const outcome = normalizeOutcome(input.status);
  const event = normalizeEventName(input.eventName);
  const refCategory = classifyRefCategory({
    eventName: input.eventName,
    ref: input.ref,
    defaultBranch: input.defaultBranch,
  });
  const environment = input.environment?.trim();
  const safeEnvironment = environment !== undefined && ENVIRONMENT_PATTERN.test(environment)
    ? environment
    : undefined;

  const baseAttributes: Record<string, string> = {
    repository,
    job: input.job,
    outcome,
    event,
    ref_category: refCategory,
    ...(safeEnvironment !== undefined ? { environment: safeEnvironment } : {}),
  };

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

  if (input.startedAtMs !== undefined && Number.isFinite(input.startedAtMs) && input.startedAtMs > 0) {
    const durationMs = Math.max(0, Math.round(timestamp - input.startedAtMs));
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

  const steps = input.stepOutcomes ?? [];
  if (steps.length > 0) {
    metrics.push({
      name: "ci.step.runs",
      unit: "1",
      samples: steps.map(({ step, outcome: stepOutcome }) => ({
        timestamp,
        value: 1,
        kind: "counter",
        attributes: {
          repository,
          job: input.job,
          step,
          outcome: stepOutcome,
          event,
          ref_category: refCategory,
          ...(safeEnvironment !== undefined ? { environment: safeEnvironment } : {}),
        },
      })),
    });
  }

  return { metrics };
}

/** Builds the exact vendor-agnostic CLI v2 command arguments for `observability.metric ingestBatch`. */
export function buildCliCommand(input: {
  readonly organization: string;
  readonly namespace?: string;
  readonly jiveBin?: string | null;
}): ReadonlyArray<string> {
  const namespace = input.namespace ?? TELEMETRY_NAMESPACE;
  if (!NAMESPACE_PATTERN.test(namespace)) {
    throw new Error(`Invalid telemetry namespace "${namespace}"`);
  }
  const base = input.jiveBin !== undefined && input.jiveBin !== null && input.jiveBin.trim() !== ""
    ? [input.jiveBin]
    : ["bunx", "@jive-sh/jive"];
  return [
    ...base,
    "org",
    input.organization,
    "on",
    TELEMETRY_RESOURCE_TARGET,
    TELEMETRY_ACTION,
    "--id",
    namespace,
    "--input",
    "-",
  ];
}

/** Scrubs known credential values and JWT/bearer shapes before any diagnostic line is logged. */
export function redactSensitiveText(text: string, secrets: ReadonlyArray<string | undefined> = []): string {
  let scrubbed = text.replace(JWT_PATTERN, "[redacted-jwt]").replace(BEARER_PATTERN, "Bearer [redacted]");
  for (const secret of secrets) {
    if (secret !== undefined && secret.length >= 4) {
      scrubbed = scrubbed.split(secret).join("[redacted]");
    }
  }
  return scrubbed.replace(/\s+/g, " ").trim();
}

export interface CliRunRequest {
  readonly command: ReadonlyArray<string>;
  readonly stdin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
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
export function buildCliEnv(sourceEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && CLI_ENV_ALLOWLIST.has(key)) {
      env[key] = value;
    }
  }
  // Ensure `CI=true` so package postinstall never attempts daemon registration on a runner.
  env["CI"] = "true";
  return env;
}

async function defaultCliRunner(request: CliRunRequest): Promise<CliRunResponse> {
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
    const [, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exitCode, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export type EmitTelemetryResult =
  | { readonly status: "emitted"; readonly organization: string; readonly sampleCount: number; readonly message: string }
  | { readonly status: "skipped"; readonly message: string };

function isTrackedJob(value: string | undefined): value is TrackedJob {
  return value === "context" || value === "build" || value === "deploy";
}

/**
 * Orchestrates CI telemetry emission from GitHub Actions environment variables. Never throws and
 * never includes OIDC request tokens or JWTs in its returned diagnostic message.
 */
export async function emitTelemetry(
  env: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly nowMs?: number;
    readonly jiveBin?: string | null;
    readonly timeoutMs?: number;
    readonly runner?: CliRunner;
  },
): Promise<EmitTelemetryResult> {
  const secretValues = [env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"], env["ACTIONS_ID_TOKEN_REQUEST_URL"]];

  const rawJob = env["TELEMETRY_JOB"]?.trim();
  if (!isTrackedJob(rawJob)) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped (unsupported job "${redactSensitiveText(rawJob ?? "", secretValues)}")`,
    };
  }

  const requestUrl = env["ACTIONS_ID_TOKEN_REQUEST_URL"]?.trim();
  const requestToken = env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]?.trim();
  if (!requestUrl || !requestToken) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${rawJob} (GitHub OIDC token endpoint is unavailable for this job)`,
    };
  }

  const organization = resolveOrganization({
    explicitOrganization: env["JIVE_ORGANIZATION"],
    repositoryOwner: env["GITHUB_REPOSITORY_OWNER"],
  });
  if (organization === null) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${rawJob} (could not derive a valid Jive organization name)`,
    };
  }

  const payload = buildTelemetryPayload({
    repository: env["GITHUB_REPOSITORY"] ?? "",
    job: rawJob,
    status: env["TELEMETRY_STATUS"],
    eventName: env["GITHUB_EVENT_NAME"],
    ref: env["GITHUB_REF"],
    defaultBranch: env["GITHUB_DEFAULT_BRANCH"],
    environment: env["TELEMETRY_ENVIRONMENT"],
    startedAtMs: parseStartedAtMs(env["TELEMETRY_STARTED_AT_MS"]),
    nowMs: options?.nowMs ?? Date.now(),
    stepOutcomes: parseStepOutcomes(env["TELEMETRY_STEP_OUTCOMES"]),
  });

  const sampleCount = payload.metrics.reduce((sum, metric) => sum + metric.samples.length, 0);
  const jiveBin = options?.jiveBin !== undefined ? options.jiveBin : Bun.which("jive");
  const command = buildCliCommand({ organization, jiveBin });
  const runner = options?.runner ?? defaultCliRunner;

  try {
    const response = await runner({
      command,
      stdin: JSON.stringify(payload),
      env,
      timeoutMs: options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
    });
    if (response.timedOut) {
      return {
        status: "skipped",
        message: `jive telemetry: skipped for ${rawJob} (CLI timed out after ${options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS}ms)`,
      };
    }
    if (response.exitCode !== 0) {
      const detail = redactSensitiveText(response.stderr, secretValues).slice(0, 300);
      return {
        status: "skipped",
        message: detail !== ""
          ? `jive telemetry: skipped for ${rawJob} (${detail})`
          : `jive telemetry: skipped for ${rawJob} (CLI exited with status ${response.exitCode})`,
      };
    }
    return {
      status: "emitted",
      organization,
      sampleCount,
      message: `jive telemetry: emitted ${sampleCount} sample(s) for ${rawJob} (${normalizeOutcome(env["TELEMETRY_STATUS"])}) to ${organization}`,
    };
  } catch (error) {
    const detail = redactSensitiveText(error instanceof Error ? error.message : String(error), secretValues).slice(0, 300);
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${rawJob} (${detail || "CLI invocation failed"})`,
    };
  }
}
