import * as e from "effect";
import { readFileSync } from "node:fs";

/**
 * Computes this run's provider-neutral `PipelineContext` and invokes `jive:cicd:build:plan` to load
 * and validate the repository's build plan. Prints `GITHUB_OUTPUT` lines on stdout and logs diagnostics
 * to stderr. CICD_API.md is the contract this implements.
 */

const BUILD_PLAN_HOOK = "jive:cicd:build:plan";
const ARTIFACT_UNSAFE_PATTERN = /[/\\:"<>|*?\s]/;

const formatSchemaError = e.SchemaIssue.makeFormatterDefault();

const NonEmptyStringArray = e.Schema.Array(e.Schema.NonEmptyString).check(e.Schema.isMinLength(1));

const RunnerGroup = e.Schema.Struct({
  group: e.Schema.optionalKey(e.Schema.NonEmptyString),
  labels: e.Schema.optionalKey(e.Schema.Union([e.Schema.NonEmptyString, NonEmptyStringArray])),
}).check(
  e.Schema.makeFilter((value) =>
    e.Option.isSome(e.Option.fromUndefinedOr(value.group)) || e.Option.isSome(e.Option.fromUndefinedOr(value.labels))
      ? true
      : "runsOn object must specify at least one of group or labels",
  ),
);

/** Runner selector matching GitHub Actions `runs-on`: string, label array, or `{ group, labels }`. */
export const RunsOn = e.Schema.Union([e.Schema.NonEmptyString, NonEmptyStringArray, RunnerGroup]);
export type RunsOn = typeof RunsOn.Type;

export const BuildOrdering = e.Schema.Literals(["parallel", "sequential"]);
export type BuildOrdering = typeof BuildOrdering.Type;

const BuildTaskId = e.Schema.NonEmptyString.check(
  e.Schema.makeFilter((id: string) =>
    ARTIFACT_UNSAFE_PATTERN.test(id) ? `build task id "${id}" must not contain whitespace or artifact-unsafe characters (/ \\ : " < > | * ?)` : true,
  ),
);

const RequiredSecrets = e.Schema.optionalKey(e.Schema.Array(e.Schema.NonEmptyString));

const BuildTaskInput = e.Schema.Struct({
  id: BuildTaskId,
  runsOn: RunsOn,
  requiredSecrets: RequiredSecrets,
});

/**
 * Transitional wire shape for the retired `assemble` key still printed by unbumped
 * `jive-abstract-library@0.32.0` (and downstream abstract such as `jive-abstract-backend-convex@0.16.0`)
 * consumers during rollout. `assemble.runsOn` is ignored and stripped (`assemble` always runs on
 * `ubuntu-latest`), while `assemble.requiredSecrets` is migrated into `assembleRequiredSecrets` so
 * `jive:cicd:deploy:plan` and `jive:cicd:upload-artifacts` continue receiving declared repository secrets.
 */
const LegacyAssembleInput = e.Schema.Struct({
  runsOn: RunsOn,
  requiredSecrets: RequiredSecrets,
});

/** Wire schema accepted from `jive:cicd:build:plan` stdout. */
export const BuildPlanInput = e.Schema.Struct({
  tasks: e.Schema.Array(BuildTaskInput).check(
    e.Schema.makeFilter((tasks) => {
      const seen = new Set<string>();
      for (const task of tasks) {
        if (seen.has(task.id)) return `duplicate build task id "${task.id}"`;
        seen.add(task.id);
      }
      return true;
    }),
  ),
  ordering: BuildOrdering,
  assembleRequiredSecrets: RequiredSecrets,
  // Transitional compatibility for unbumped 0.32.0 consumers: `runsOn` is stripped and
  // `requiredSecrets` is migrated into `assembleRequiredSecrets` by `decodeBuildPlan`.
  assemble: e.Schema.optionalKey(LegacyAssembleInput),
});

/** Normalized build task emitted by `load-context` for the build matrix. */
export interface BuildTask {
  readonly id: string;
  readonly runsOn: RunsOn;
  readonly requiredSecrets: ReadonlyArray<string>;
}

/** Normalized build plan emitted by `load-context`. */
export interface BuildPlan {
  readonly tasks: ReadonlyArray<BuildTask>;
  readonly ordering: BuildOrdering;
  readonly assembleRequiredSecrets: ReadonlyArray<string>;
}

export type PipelineEvent =
  | { readonly type: "PULL_REQUEST"; readonly id: string; readonly destinationBranch: string }
  | { readonly type: "COMMIT" }
  | { readonly type: "DIRECT_WORKFLOW_RUN" };

/** Provider-neutral pipeline context passed to hooks as `JIVE_PIPELINE_CONTEXT`. */
export interface PipelineContext {
  readonly provider: "Github";
  readonly repository: { readonly owner: string; readonly name: string };
  readonly sourceBranch: string;
  readonly sourceCommitSha: string;
  readonly event: PipelineEvent;
}

const PullRequestPayload = e.Schema.Struct({
  number: e.Schema.Number,
  head: e.Schema.Struct({ sha: e.Schema.NonEmptyString }),
});

const GitHubContext = e.Schema.fromJsonString(
  e.Schema.Struct({
    repository: e.Schema.NonEmptyString,
    event_name: e.Schema.NonEmptyString,
    ref_name: e.Schema.String,
    sha: e.Schema.NonEmptyString,
    head_ref: e.Schema.OptionFromOptionalKey(e.Schema.String),
    base_ref: e.Schema.OptionFromOptionalKey(e.Schema.String),
    event: e.Schema.OptionFromOptionalKey(
      e.Schema.Struct({
        pull_request: e.Schema.OptionFromOptionalKey(e.Schema.OptionFromNullOr(PullRequestPayload)),
      }),
    ),
  }),
);

/** Builds the provider-neutral `PipelineContext` from GitHub's `toJSON(github)` payload. */
export function buildPipelineContext(githubContextJson: string): e.Effect.Effect<PipelineContext, string> {
  return e.Effect.gen(function* () {
    const gh = yield* e.pipe(
      e.Schema.decodeUnknownEffect(GitHubContext)(githubContextJson),
      e.Effect.mapError((error) => `load-context was given an invalid GITHUB_CONTEXT: ${formatSchemaError(error.issue)}`),
    );
    const parts = gh.repository.split("/");
    const maybeOwner = e.Option.fromUndefinedOr(parts[0]);
    const maybeName = e.Option.fromUndefinedOr(parts[1]);
    if (parts.length !== 2 || e.Option.isNone(maybeOwner) || e.Option.isNone(maybeName) || maybeOwner.value === "" || maybeName.value === "") {
      return yield* e.Effect.fail(`load-context expected GITHUB_CONTEXT.repository as "<owner>/<name>"; got "${gh.repository}"`);
    }
    const maybePullRequest = e.Option.flatMap(gh.event, (event) => e.Option.flatten(event.pull_request));
    if (e.Option.isSome(maybePullRequest)) {
      const pullRequest = maybePullRequest.value;
      const sourceBranch = e.Option.getOrElse(gh.head_ref, () => "");
      const destinationBranch = e.Option.getOrElse(gh.base_ref, () => "");
      return {
        provider: "Github",
        repository: { owner: maybeOwner.value, name: maybeName.value },
        sourceBranch,
        sourceCommitSha: pullRequest.head.sha,
        event: { type: "PULL_REQUEST", id: String(pullRequest.number), destinationBranch },
      };
    }
    const event: PipelineEvent = gh.event_name === "push" ? { type: "COMMIT" } : { type: "DIRECT_WORKFLOW_RUN" };
    return {
      provider: "Github",
      repository: { owner: maybeOwner.value, name: maybeName.value },
      sourceBranch: gh.ref_name,
      sourceCommitSha: gh.sha,
      event,
    };
  });
}

function dedupeSecrets(secrets: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const secret of secrets) {
    if (seen.has(secret)) continue;
    seen.add(secret);
    result.push(secret);
  }
  return result;
}

/**
 * Decodes and normalizes `jive:cicd:build:plan` stdout, rejecting unknown keys and malformed fields.
 * Tolerates an optional legacy `assemble` key from unbumped `0.32.0` consumers during rollout:
 * `assemble.runsOn` is stripped and `assemble.requiredSecrets` is merged into `assembleRequiredSecrets`.
 */
export function decodeBuildPlan(stdout: string): e.Effect.Effect<BuildPlan, string> {
  return e.pipe(
    e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(BuildPlanInput), { onExcessProperty: "error" })(stdout.trim()),
    e.Effect.map((decoded) => {
      const canonicalAssembleSecrets = e.Option.getOrElse(e.Option.fromUndefinedOr(decoded.assembleRequiredSecrets), () => []);
      const legacyAssembleSecrets = e.Option.match(e.Option.fromUndefinedOr(decoded.assemble), {
        onNone: () => [],
        onSome: (assemble) => e.Option.getOrElse(e.Option.fromUndefinedOr(assemble.requiredSecrets), () => []),
      });
      return {
        tasks: decoded.tasks.map((task) => ({
          id: task.id,
          runsOn: task.runsOn,
          requiredSecrets: e.Option.getOrElse(e.Option.fromUndefinedOr(task.requiredSecrets), () => []),
        })),
        ordering: decoded.ordering,
        assembleRequiredSecrets: dedupeSecrets([...canonicalAssembleSecrets, ...legacyAssembleSecrets]),
      };
    }),
    e.Effect.mapError(
      (error) =>
        `${BUILD_PLAN_HOOK} printed an invalid build plan: ${formatSchemaError(error.issue)}\n` +
        `It must print JSON matching { tasks, ordering, assembleRequiredSecrets? }; it printed:\n${stdout}`,
    ),
  );
}

/** Serializes a normalized `BuildPlan` into the single-line JSON written to `GITHUB_OUTPUT`. */
export function serializeBuildPlan(plan: BuildPlan): string {
  return JSON.stringify({
    tasks: plan.tasks,
    ordering: plan.ordering,
    assembleRequiredSecrets: plan.assembleRequiredSecrets,
  });
}

const PackageScripts = e.Schema.fromJsonString(
  e.Schema.Struct({
    scripts: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
  }),
);

/** Returns true when `package.json` defines a non-empty `scripts["jive:cicd:build:plan"]`. */
export function hasBuildPlanScript(manifestJson: string): e.Effect.Effect<boolean, string> {
  return e.pipe(
    e.Schema.decodeUnknownEffect(PackageScripts)(manifestJson),
    e.Effect.map((manifest) =>
      e.Option.match(manifest.scripts, {
        onNone: () => false,
        onSome: (scripts) =>
          e.Option.match(e.Record.get(scripts, BUILD_PLAN_HOOK), {
            onNone: () => false,
            onSome: (command) => command.trim() !== "",
          }),
      }),
    ),
    e.Effect.mapError((error) => `load-context could not parse package.json: ${formatSchemaError(error.issue)}`),
  );
}

export interface IContextHooks {
  /** Runs `jive:cicd:build:plan` with `JIVE_PIPELINE_CONTEXT` and returns stdout. */
  runBuildPlan(pipelineContext: string): e.Effect.fn.Return<string, string>;
}
export class ContextHooks extends e.Context.Service<ContextHooks, IContextHooks>()("ContextHooks") {}

export const ContextHooksLive = e.Layer.succeed(ContextHooks, {
  *runBuildPlan(pipelineContext) {
    const result = yield* e.Effect.sync(() =>
      Bun.spawnSync(["bun", "run", BUILD_PLAN_HOOK], {
        env: {
          ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
          JIVE_PIPELINE_CONTEXT: pipelineContext,
        },
        stdout: "pipe",
        stderr: "inherit",
      }),
    );
    const stdout = result.stdout.toString();
    const maybeExitCode = e.Option.fromNullOr(result.exitCode);
    if (e.Option.isNone(maybeExitCode) || maybeExitCode.value !== 0) {
      const exitLabel = e.Option.match(maybeExitCode, { onNone: () => "unknown", onSome: (code) => String(code) });
      return yield* e.Effect.fail(
        `${BUILD_PLAN_HOOK} exited with code ${exitLabel}; ` + (stdout === "" ? "it printed nothing on stdout" : `it printed on stdout:\n${stdout}`),
      );
    }
    return stdout;
  },
});

export interface LoadedContext {
  readonly pipelineContext: string;
  readonly buildPlan: BuildPlan;
}

/** Loads the provider-neutral pipeline context and validated build plan from `jive:cicd:build:plan`. */
export function* loadContext(input: {
  readonly githubContextJson: string;
  readonly manifestJson: string;
}): e.Effect.fn.Return<LoadedContext, string, ContextHooks> {
  const context = yield* buildPipelineContext(input.githubContextJson);
  const pipelineContext = JSON.stringify(context);
  const hasBuildPlan = yield* hasBuildPlanScript(input.manifestJson);
  if (!hasBuildPlan) {
    return yield* e.Effect.fail(
      `package.json does not define scripts["${BUILD_PLAN_HOOK}"]; the legacy jive:cicd:get-config fallback has been retired. Upgrade to an abstract that defines ${BUILD_PLAN_HOOK}.`,
    );
  }
  const hooks = yield* ContextHooks;
  const buildPlan = yield* decodeBuildPlan(yield* hooks.runBuildPlan(pipelineContext));
  yield* e.Effect.log(`build:plan: ${buildPlan.tasks.length} build task(s), ordering=${buildPlan.ordering}`);
  return { pipelineContext, buildPlan };
}

const ActionInputs = e.Schema.Struct({
  GITHUB_CONTEXT: e.Schema.NonEmptyString,
});

function* main(): e.Effect.fn.Return<void, string> {
  const inputs = yield* e.pipe(
    e.Schema.decodeUnknownEffect(ActionInputs)(process.env),
    e.Effect.mapError((error) => `load-context was given invalid inputs: ${formatSchemaError(error.issue)}`),
  );
  const manifestJson = yield* e.Effect.try({
    try: () => readFileSync("package.json", "utf8"),
    catch: () => "load-context found no package.json in the job's working directory",
  });
  const loaded = yield* e.pipe(
    e.Effect.gen(() => loadContext({ githubContextJson: inputs.GITHUB_CONTEXT, manifestJson })),
    e.Effect.provide(ContextHooksLive),
  );
  yield* e.Effect.sync(() => {
    process.stdout.write(`pipeline-context=${loaded.pipelineContext}\n`);
    process.stdout.write(`build-plan=${serializeBuildPlan(loaded.buildPlan)}\n`);
    process.stdout.write(`has-build-tasks=${loaded.buildPlan.tasks.length > 0}\n`);
  });
}

const stderrLogger = e.Logger.make(({ message }) => {
  process.stderr.write(`${Array.isArray(message) ? message.join(" ") : String(message)}\n`);
});

if (import.meta.main) {
  const result = await e.Effect.runPromise(e.pipe(e.Effect.gen(main), e.Effect.provide(e.Logger.layer([stderrLogger])), e.Effect.result));
  if (e.Result.isFailure(result)) {
    process.stderr.write(`✗ ${result.failure}\n`);
    process.exit(1);
  }
}
