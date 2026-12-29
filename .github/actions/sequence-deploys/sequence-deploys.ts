import * as e from "effect";

/**
 * Resolves which deployments this run executes, in order.
 *
 * - In unified `plan` mode, invokes `jive:cicd:deploy:plan` once with `JIVE_PIPELINE_CONTEXT` and validates
 *   `{ tasks: [{ name, environment, url, runsOn, requiredSecrets? }], ordering }`.
 * - In `legacy` mode, selects environments from the branch config and invokes `jive:cicd:deploy:plan` once
 *   per environment with `JIVE_DEPLOY_ENVIRONMENT` and `JIVE_PIPELINE_CONTEXT`.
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

/** What legacy `jive:cicd:deploy:plan` prints for one environment. */
export const DeployPlan = e.Schema.Union([
  e.Schema.Struct({ deploy: e.Schema.Literal(false) }),
  e.Schema.Struct({ deploy: e.Schema.Literal(true), url: HttpUrl }),
]);
export type DeployPlan = typeof DeployPlan.Type;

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

/** Normalized deploy task emitted in plan mode for the deploy job's matrix. */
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

/** One entry of the legacy `environments` output. */
export interface Deployment {
  readonly name: string;
  readonly url: string;
}

const PLAN_HOOK = "jive:cicd:deploy:plan";
const PREVIEW_ENVIRONMENT = "Preview";

const formatSchemaError = e.SchemaIssue.makeFormatterDefault();

/** The tag of `JIVE_PIPELINE_CONTEXT`'s `event`, as CICD_API.md defines it. */
export const PipelineEventType = e.Schema.Literals(["PULL_REQUEST", "COMMIT", "DIRECT_WORKFLOW_RUN"]);
export type PipelineEventType = typeof PipelineEventType.Type;

/**
 * The environments a legacy run considers. A pull request, or a manual run on a branch absent from `deploy.branches`
 * (`maybeBranchEnvironments` is none), gets only a preview, and only when previews are on. A push to such a branch is
 * built and audited but never deployed, so a package that publishes nothing still tests every push. Otherwise the
 * branch's own list, in order.
 */
export function selectEnvironments(input: {
  readonly maybeBranchEnvironments: e.Option.Option<ReadonlyArray<string>>;
  readonly eventType: PipelineEventType;
  readonly previews: boolean;
}): ReadonlyArray<string> {
  const preview = input.previews ? [PREVIEW_ENVIRONMENT] : [];
  if (input.eventType === "PULL_REQUEST") return preview;
  if (e.Option.isSome(input.maybeBranchEnvironments)) return input.maybeBranchEnvironments.value;
  return input.eventType === "DIRECT_WORKFLOW_RUN" ? preview : [];
}

/** Decodes legacy per-environment hook stdout, failing with what it printed when that is not exactly one plan. */
export function decodeDeployPlan(environment: string, stdout: string): e.Effect.Effect<DeployPlan, string> {
  const invalid = (reason: string) =>
    `${PLAN_HOOK} printed an invalid plan for ${environment}: ${reason}\n` +
    `It must print exactly {"deploy":false} or {"deploy":true,"url":"https://…"}; it printed:\n${stdout}`;
  return e.pipe(
    e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(DeployPlan), { onExcessProperty: "error" })(stdout.trim()),
    e.Effect.mapError((error) => invalid(formatSchemaError(error.issue))),
  );
}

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

export interface IPlanHook {
  /**
   * Runs `jive:cicd:deploy:plan` for one environment and returns its stdout; its stderr goes to the job log. A
   * nonzero exit fails with its exit code and what it printed on stdout, since a hook may explain the failure there.
   */
  run(environment: string): e.Effect.fn.Return<string, string>;
}
export class PlanHook extends e.Context.Service<PlanHook, IPlanHook>()("PlanHook") {}

export interface IUnifiedPlanHook {
  /** Runs `jive:cicd:deploy:plan` once with `JIVE_PIPELINE_CONTEXT` and returns its stdout. */
  run(): e.Effect.fn.Return<string, string>;
}
export class UnifiedPlanHook extends e.Context.Service<UnifiedPlanHook, IUnifiedPlanHook>()("UnifiedPlanHook") {}

/** Runs the legacy hook in the package being built, with the run's context and one environment. */
export const planHookLayer = (pipelineContext: string) =>
  e.Layer.succeed(PlanHook, {
    *run(environment) {
      const result = yield* e.Effect.sync(() =>
        Bun.spawnSync(["bun", "run", PLAN_HOOK], {
          env: {
            ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
            JIVE_DEPLOY_ENVIRONMENT: environment,
            JIVE_PIPELINE_CONTEXT: pipelineContext,
          },
          stdout: "pipe",
          stderr: "inherit",
        }),
      );
      const stdout = result.stdout.toString();
      if (result.exitCode !== 0) {
        return yield* e.Effect.fail(
          `${PLAN_HOOK} exited with code ${result.exitCode} for ${environment}; ` +
            (stdout === "" ? "it printed nothing on stdout" : `it printed on stdout:\n${stdout}`),
        );
      }
      return stdout;
    },
  });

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

/** Asks the legacy hook about each environment, in order, and keeps those it plans to deploy. */
export function* planDeployments(environments: ReadonlyArray<string>): e.Effect.fn.Return<ReadonlyArray<Deployment>, string, PlanHook> {
  const hook = yield* PlanHook;
  const deployments: Deployment[] = [];
  for (const name of environments) {
    const plan = yield* decodeDeployPlan(name, yield* hook.run(name));
    if (!plan.deploy) {
      yield* e.Effect.log(`${name}: nothing to deploy`);
      continue;
    }
    yield* e.Effect.log(`${name}: deploying to ${plan.url}`);
    deployments.push({ name, url: plan.url });
  }
  return deployments;
}

/** Runs the unified `deploy:plan` hook once, validates its output, and logs planned tasks. */
export function* planUnifiedDeployments(): e.Effect.fn.Return<UnifiedDeployPlan, string, UnifiedPlanHook> {
  const hook = yield* UnifiedPlanHook;
  const plan = yield* decodeUnifiedDeployPlan(yield* hook.run());
  for (const task of plan.tasks) {
    yield* e.Effect.log(`${task.name} (${task.environment}): deploying to ${task.url}`);
  }
  return plan;
}

const ModeInput = e.Schema.Struct({
  MODE: e.Schema.OptionFromOptionalKey(e.Schema.Literals(["legacy", "plan"])),
});

const PlanModeInputs = e.Schema.Struct({
  PIPELINE_CONTEXT: e.Schema.NonEmptyString,
});

const LegacyActionInputs = e.Schema.Struct({
  BRANCH: e.Schema.String,
  // A branch with no entry in deploy.branches arrives as the JSON literal null.
  DEPLOY_ENVIRONMENTS: e.Schema.fromJsonString(e.Schema.OptionFromNullOr(e.Schema.Array(e.Schema.String))),
  PREVIEWS: e.Schema.Literals(["true", "false"]),
  // Kept as the raw string for the hook; only the event type is read here.
  PIPELINE_CONTEXT: e.Schema.NonEmptyString,
  SEQUENTIAL_DEPLOYMENTS: e.Schema.Literals(["true", "false"]),
});

const PipelineContextEvent = e.Schema.fromJsonString(e.Schema.Struct({ event: e.Schema.Struct({ type: PipelineEventType }) }));

function* runPlanMode(): e.Effect.fn.Return<void, string> {
  const inputs = yield* e.pipe(
    e.Schema.decodeUnknownEffect(PlanModeInputs)(process.env),
    e.Effect.mapError((error) => `sequence-deploys was given invalid inputs: ${formatSchemaError(error.issue)}`),
  );
  const { event } = yield* e.pipe(
    e.Schema.decodeUnknownEffect(PipelineContextEvent)(inputs.PIPELINE_CONTEXT),
    e.Effect.mapError((error) => `sequence-deploys was given an invalid pipeline context: ${formatSchemaError(error.issue)}`),
  );
  yield* e.Effect.log(`pipeline event: ${event.type} (unified deploy:plan mode)`);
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

function* runLegacyMode(): e.Effect.fn.Return<void, string> {
  const inputs = yield* e.pipe(
    e.Schema.decodeUnknownEffect(LegacyActionInputs)(process.env),
    e.Effect.mapError((error) => `sequence-deploys was given invalid inputs: ${formatSchemaError(error.issue)}`),
  );
  const { event } = yield* e.pipe(
    e.Schema.decodeUnknownEffect(PipelineContextEvent)(inputs.PIPELINE_CONTEXT),
    e.Effect.mapError((error) => `sequence-deploys was given an invalid pipeline context: ${formatSchemaError(error.issue)}`),
  );
  const previews = inputs.PREVIEWS === "true";
  const maybeBranchEnvironments = inputs.DEPLOY_ENVIRONMENTS;
  const listed = e.Option.match(maybeBranchEnvironments, { onNone: () => "null", onSome: (environments) => JSON.stringify(environments) });
  yield* e.Effect.log(`cicd config specified the following deploy environments for branch ${inputs.BRANCH}: ${listed}`);
  yield* e.Effect.log(`pipeline event: ${event.type}`);
  yield* e.Effect.log(previews ? "previews deploys enabled" : "preview deploys disabled");

  const deployments = yield* e.pipe(
    e.Effect.gen(() => planDeployments(selectEnvironments({ maybeBranchEnvironments, eventType: event.type, previews }))),
    e.Effect.provide(planHookLayer(inputs.PIPELINE_CONTEXT)),
  );
  const concurrency = inputs.SEQUENTIAL_DEPLOYMENTS === "true" ? "sequentially" : "in parallel";
  yield* e.Effect.log(
    deployments.length > 0
      ? `Deploying to ${JSON.stringify(deployments)} ${concurrency} (${deployments.length} total).`
      : "Scheduling no deployments for this pipeline run.",
  );
  yield* e.Effect.sync(() => {
    process.stdout.write(`environments=${JSON.stringify(deployments)}\n`);
    process.stdout.write(`will-deploy=${deployments.length > 0}\n`);
  });
}

function* main(): e.Effect.fn.Return<void, string> {
  const { MODE } = yield* e.pipe(
    e.Schema.decodeUnknownEffect(ModeInput)(process.env),
    e.Effect.mapError((error) => `sequence-deploys was given invalid inputs: ${formatSchemaError(error.issue)}`),
  );
  const mode = e.Option.getOrElse(MODE, () => "legacy");
  if (mode === "plan") {
    yield* runPlanMode();
  } else {
    yield* runLegacyMode();
  }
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
