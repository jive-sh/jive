import * as e from "effect";

/**
 * Resolves which deployments this run executes, in order, by invoking `jive:cicd:deploy:plan` once with
 * `JIVE_PIPELINE_CONTEXT` and validating `{ tasks: [{ name, environment, url, runsOn, requiredSecrets? }], ordering }`.
 *
 * Prints the action's outputs as `GITHUB_OUTPUT` lines on stdout, so every log line goes to stderr.
 * CICD_API.md is the contract this implements.
 */

const HttpUrl = e.Schema.String.check(
  e.Schema.makeFilter((url: string) =>
    URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) && !/\s/.test(url) ? true : `"${url}" is not an absolute HTTP(S) URL`,
  ),
);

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

export const DeployOrdering = e.Schema.Literals(["parallel", "sequential"]);
export type DeployOrdering = typeof DeployOrdering.Type;

/** Wire schema for one task in unified `jive:cicd:deploy:plan` output. */
const UnifiedDeployTaskInput = e.Schema.Struct({
  name: e.Schema.NonEmptyString,
  environment: e.Schema.NonEmptyString,
  url: HttpUrl,
  runsOn: RunsOn,
  requiredSecrets: e.Schema.optionalKey(e.Schema.Array(e.Schema.NonEmptyString)),
});

/** Wire schema for unified `jive:cicd:deploy:plan` stdout. */
export const UnifiedDeployPlanInput = e.Schema.Struct({
  tasks: e.Schema.Array(UnifiedDeployTaskInput),
  ordering: DeployOrdering,
});

/** Normalized deploy task emitted for the deploy job's matrix. */
export interface UnifiedDeployTask {
  readonly name: string;
  readonly environment: string;
  readonly url: string;
  readonly runsOn: RunsOn;
  readonly requiredSecrets: ReadonlyArray<string>;
}

/** Normalized unified deploy plan. */
export interface UnifiedDeployPlan {
  readonly tasks: ReadonlyArray<UnifiedDeployTask>;
  readonly ordering: DeployOrdering;
}

const PLAN_HOOK = "jive:cicd:deploy:plan";

const formatSchemaError = e.SchemaIssue.makeFormatterDefault();

/** The tag of `JIVE_PIPELINE_CONTEXT`'s `event`, as CICD_API.md defines it. */
export const PipelineEventType = e.Schema.Literals(["PULL_REQUEST", "COMMIT", "DIRECT_WORKFLOW_RUN"]);
export type PipelineEventType = typeof PipelineEventType.Type;

/** Decodes and normalizes unified `jive:cicd:deploy:plan` stdout, rejecting extra keys and malformed entries. */
export function decodeUnifiedDeployPlan(stdout: string): e.Effect.Effect<UnifiedDeployPlan, string> {
  return e.pipe(
    e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(UnifiedDeployPlanInput), { onExcessProperty: "error" })(stdout.trim()),
    e.Effect.map((decoded) => ({
      tasks: decoded.tasks.map((task) => ({
        name: task.name,
        environment: task.environment,
        url: task.url,
        runsOn: task.runsOn,
        requiredSecrets: e.Option.getOrElse(e.Option.fromUndefinedOr(task.requiredSecrets), () => []),
      })),
      ordering: decoded.ordering,
    })),
    e.Effect.mapError(
      (error) =>
        `${PLAN_HOOK} printed an invalid unified deploy plan: ${formatSchemaError(error.issue)}\n` +
        `It must print JSON matching { tasks, ordering }; it printed:\n${stdout}`,
    ),
  );
}

export interface IUnifiedPlanHook {
  /** Runs `jive:cicd:deploy:plan` once with `JIVE_PIPELINE_CONTEXT` and returns its stdout. */
  run(): e.Effect.fn.Return<string, string>;
}
export class UnifiedPlanHook extends e.Context.Service<UnifiedPlanHook, IUnifiedPlanHook>()("UnifiedPlanHook") {}

/** Runs the unified hook once with `JIVE_PIPELINE_CONTEXT` and no `JIVE_DEPLOY_ENVIRONMENT`. */
export const unifiedPlanHookLayer = (pipelineContext: string) =>
  e.Layer.succeed(UnifiedPlanHook, {
    *run() {
      const baseEnv = e.Record.filter(e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)), (_, key) => key !== "JIVE_DEPLOY_ENVIRONMENT");
      const result = yield* e.Effect.sync(() =>
        Bun.spawnSync(["bun", "run", PLAN_HOOK], {
          env: {
            ...baseEnv,
            JIVE_PIPELINE_CONTEXT: pipelineContext,
          },
          stdout: "pipe",
          stderr: "inherit",
        }),
      );
      const stdout = result.stdout.toString();
      if (result.exitCode !== 0) {
        return yield* e.Effect.fail(
          `${PLAN_HOOK} exited with code ${result.exitCode}; ` + (stdout === "" ? "it printed nothing on stdout" : `it printed on stdout:\n${stdout}`),
        );
      }
      return stdout;
    },
  });

/** Runs the unified `deploy:plan` hook once, validates its output, and logs planned tasks. */
export function* planUnifiedDeployments(): e.Effect.fn.Return<UnifiedDeployPlan, string, UnifiedPlanHook> {
  const hook = yield* UnifiedPlanHook;
  const plan = yield* decodeUnifiedDeployPlan(yield* hook.run());
  for (const task of plan.tasks) {
    yield* e.Effect.log(`${task.name} (${task.environment}): deploying to ${task.url}`);
  }
  return plan;
}

const ActionInputs = e.Schema.Struct({
  PIPELINE_CONTEXT: e.Schema.NonEmptyString,
});

const PipelineContextEvent = e.Schema.fromJsonString(e.Schema.Struct({ event: e.Schema.Struct({ type: PipelineEventType }) }));

function* main(): e.Effect.fn.Return<void, string> {
  const inputs = yield* e.pipe(
    e.Schema.decodeUnknownEffect(ActionInputs)(process.env),
    e.Effect.mapError((error) => `sequence-deploys was given invalid inputs: ${formatSchemaError(error.issue)}`),
  );
  const { event } = yield* e.pipe(
    e.Schema.decodeUnknownEffect(PipelineContextEvent)(inputs.PIPELINE_CONTEXT),
    e.Effect.mapError((error) => `sequence-deploys was given an invalid pipeline context: ${formatSchemaError(error.issue)}`),
  );
  yield* e.Effect.log(`pipeline event: ${event.type}`);
  const plan = yield* e.pipe(e.Effect.gen(planUnifiedDeployments), e.Effect.provide(unifiedPlanHookLayer(inputs.PIPELINE_CONTEXT)));
  const concurrency = plan.ordering === "sequential" ? "sequentially" : "in parallel";
  yield* e.Effect.log(
    plan.tasks.length > 0
      ? `Deploying ${plan.tasks.length} task(s) ${concurrency}: ${JSON.stringify(plan.tasks.map((task) => task.name))}.`
      : "Scheduling no deployments for this pipeline run.",
  );
  yield* e.Effect.sync(() => {
    process.stdout.write(`tasks=${JSON.stringify(plan.tasks)}\n`);
    process.stdout.write(`ordering=${plan.ordering}\n`);
    process.stdout.write(`will-deploy=${plan.tasks.length > 0}\n`);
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
