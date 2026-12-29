import * as e from "effect";
import { readFileSync } from "node:fs";

/**
 * Computes this run's provider-neutral `PipelineContext` and determines whether the repository uses
 * the plan-driven CI/CD contract (`jive:cicd:build:plan`) or falls back to the legacy `jive:cicd:get-config`
 * contract. Prints `GITHUB_OUTPUT` lines on stdout and logs diagnostics to stderr. CICD_API.md is the
 * contract this implements.
 */

const BUILD_PLAN_HOOK = "jive:cicd:build:plan";
const GET_CONFIG_HOOK = "jive:cicd:get-config";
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

const BuildTaskInput = e.Schema.Struct({
  id: BuildTaskId,
  runsOn: RunsOn,
  requiredSecrets: e.Schema.optionalKey(e.Schema.Array(e.Schema.NonEmptyString)),
});

const AssembleInput = e.Schema.Struct({
  runsOn: RunsOn,
  requiredSecrets: e.Schema.optionalKey(e.Schema.Array(e.Schema.NonEmptyString)),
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
  assemble: e.Schema.optionalKey(AssembleInput),
}).check(
  e.Schema.makeFilter((plan) =>
    plan.tasks.length === 0 || e.Option.isSome(e.Option.fromUndefinedOr(plan.assemble)) ? true : "assemble is required when tasks is non-empty",
  ),
);

/** Normalized build task emitted by `load-context` for the build matrix. */
export interface BuildTask {
  readonly id: string;
  readonly runsOn: RunsOn;
  readonly requiredSecrets: ReadonlyArray<string>;
}

/** Normalized post-matrix assemble configuration. */
export interface AssembleConfig {
  readonly runsOn: RunsOn;
  readonly requiredSecrets: ReadonlyArray<string>;
}

/** Normalized build plan emitted by `load-context`. */
export interface BuildPlan {
  readonly tasks: ReadonlyArray<BuildTask>;
  readonly ordering: BuildOrdering;
  readonly assemble: e.Option.Option<AssembleConfig>;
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

/** Decodes and normalizes `jive:cicd:build:plan` stdout, rejecting unknown keys and malformed fields. */
export function decodeBuildPlan(stdout: string): e.Effect.Effect<BuildPlan, string> {
  return e.pipe(
    e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(BuildPlanInput), { onExcessProperty: "error" })(stdout.trim()),
    e.Effect.map((decoded) => ({
      tasks: decoded.tasks.map((task) => ({
        id: task.id,
        runsOn: task.runsOn,
        requiredSecrets: e.Option.getOrElse(e.Option.fromUndefinedOr(task.requiredSecrets), () => []),
      })),
      ordering: decoded.ordering,
      assemble: e.Option.map(e.Option.fromUndefinedOr(decoded.assemble), (assemble) => ({
        runsOn: assemble.runsOn,
        requiredSecrets: e.Option.getOrElse(e.Option.fromUndefinedOr(assemble.requiredSecrets), () => []),
      })),
    })),
    e.Effect.mapError(
      (error) =>
        `${BUILD_PLAN_HOOK} printed an invalid build plan: ${formatSchemaError(error.issue)}\n` +
        `It must print JSON matching { tasks, ordering, assemble }; it printed:\n${stdout}`,
    ),
  );
}

/** Serializes a normalized `BuildPlan` into the single-line JSON written to `GITHUB_OUTPUT`. */
export function serializeBuildPlan(plan: BuildPlan): string {
  return JSON.stringify(
    e.Option.match(plan.assemble, {
      onNone: () => ({ tasks: plan.tasks, ordering: plan.ordering }),
      onSome: (assemble) => ({ tasks: plan.tasks, ordering: plan.ordering, assemble }),
    }),
  );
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

const LegacyPackageConfig = e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown));

/** Validates that legacy `jive:cicd:get-config` printed a JSON object and collapses it to one line. */
export function normalizeLegacyConfig(stdout: string): e.Effect.Effect<string, string> {
  return e.pipe(
    e.Schema.decodeUnknownEffect(LegacyPackageConfig)(stdout.trim()),
    e.Effect.map((config) => JSON.stringify(config)),
    e.Effect.mapError((error) => `${GET_CONFIG_HOOK} printed an invalid JSON object: ${formatSchemaError(error.issue)}\n` + `it printed:\n${stdout}`),
  );
}

export interface IContextHooks {
  /** Runs `jive:cicd:build:plan` with `JIVE_PIPELINE_CONTEXT` and returns stdout. */
  runBuildPlan(pipelineContext: string): e.Effect.fn.Return<string, string>;
  /** Runs legacy `jive:cicd:get-config` and returns stdout. */
  runGetConfig(): e.Effect.fn.Return<string, string>;
}
export class ContextHooks extends e.Context.Service<ContextHooks, IContextHooks>()("ContextHooks") {}

const spawnHook = (hook: string, extraEnv: Readonly<Record<string, string>>): e.Effect.Effect<string, string> =>
  e.Effect.gen(function* () {
    const result = yield* e.Effect.sync(() =>
      Bun.spawnSync(["bun", "run", hook], {
        env: {
          ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
          ...extraEnv,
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
        `${hook} exited with code ${exitLabel}; ` + (stdout === "" ? "it printed nothing on stdout" : `it printed on stdout:\n${stdout}`),
      );
    }
    return stdout;
  });

export const ContextHooksLive = e.Layer.succeed(ContextHooks, {
  *runBuildPlan(pipelineContext) {
    return yield* spawnHook(BUILD_PLAN_HOOK, { JIVE_PIPELINE_CONTEXT: pipelineContext });
  },
  *runGetConfig() {
    return yield* spawnHook(GET_CONFIG_HOOK, {});
  },
});

export type LoadedContext =
  | {
      readonly mode: "plan";
      readonly pipelineContext: string;
      readonly buildPlan: BuildPlan;
    }
  | {
      readonly mode: "legacy";
      readonly pipelineContext: string;
      readonly packageConfig: string;
    };

/** Loads either the build plan or legacy package config depending on `package.json`'s scripts. */
export function* loadContext(input: {
  readonly githubContextJson: string;
  readonly manifestJson: string;
}): e.Effect.fn.Return<LoadedContext, string, ContextHooks> {
  const context = yield* buildPipelineContext(input.githubContextJson);
  const pipelineContext = JSON.stringify(context);
  const useBuildPlan = yield* hasBuildPlanScript(input.manifestJson);
  const hooks = yield* ContextHooks;
  if (useBuildPlan) {
    const buildPlan = yield* decodeBuildPlan(yield* hooks.runBuildPlan(pipelineContext));
    yield* e.Effect.log(`build:plan mode: ${buildPlan.tasks.length} build task(s), ordering=${buildPlan.ordering}`);
    return { mode: "plan", pipelineContext, buildPlan };
  }
  const packageConfig = yield* normalizeLegacyConfig(yield* hooks.runGetConfig());
  yield* e.Effect.log(`legacy get-config mode (package.json does not define ${BUILD_PLAN_HOOK})`);
  return { mode: "legacy", pipelineContext, packageConfig };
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
    if (loaded.mode === "plan") {
      process.stdout.write(`mode=plan\n`);
      process.stdout.write(`build-plan=${serializeBuildPlan(loaded.buildPlan)}\n`);
      process.stdout.write(`has-build-tasks=${loaded.buildPlan.tasks.length > 0}\n`);
      process.stdout.write(`package-config={}\n`);
    } else {
      process.stdout.write(`mode=legacy\n`);
      process.stdout.write(`package-config=${loaded.packageConfig}\n`);
      process.stdout.write(`build-plan={"tasks":[],"ordering":"parallel"}\n`);
      process.stdout.write(`has-build-tasks=false\n`);
    }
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
