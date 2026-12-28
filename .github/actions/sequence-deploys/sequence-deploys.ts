import * as e from "effect";
import { appendFileSync } from "node:fs";

/**
 * Resolves which environments this run deploys to, in order. For each environment the branch selects, the
 * package's `jive:cicd:deploy:plan` hook says whether there is anything to deploy and where; environments
 * with nothing to deploy are dropped. Prints the action's outputs as `GITHUB_OUTPUT` lines on stdout, so
 * every log line goes to stderr. CICD_API.md is the contract this implements.
 */

const STEP_TIMINGS_ENV = "JIVE_CI_STEP_TIMINGS_FILE";

function recordDeployPlanTiming(input: { readonly startedAtMs: number; readonly durationMs: number; readonly outcome: "success" | "failure" }): void {
  const maybeFile = e.pipe(
    e.Option.fromUndefinedOr(process.env[STEP_TIMINGS_ENV]),
    e.Option.map((value) => value.trim()),
    e.Option.filter((value) => value !== ""),
  );
  if (e.Option.isNone(maybeFile)) return;
  try {
    appendFileSync(
      maybeFile.value,
      `${JSON.stringify({ step: "deploy:plan", startedAtMs: input.startedAtMs, durationMs: Math.max(0, Math.round(input.durationMs)), outcome: input.outcome })}\n`,
    );
  } catch {
    // Fail open: timing collection must never affect deployment sequencing.
  }
}

const HttpUrl = e.Schema.String.check(
  e.Schema.makeFilter((url: string) =>
    URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) && !/\s/.test(url) ? true : `"${url}" is not an absolute HTTP(S) URL`,
  ),
);

/** What `jive:cicd:deploy:plan` prints for one environment. */
export const DeployPlan = e.Schema.Union([
  e.Schema.Struct({ deploy: e.Schema.Literal(false) }),
  e.Schema.Struct({ deploy: e.Schema.Literal(true), url: HttpUrl }),
]);
export type DeployPlan = typeof DeployPlan.Type;

/** One entry of the `environments` output, which the deploy job's matrix runs. */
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
 * The environments a run considers. A pull request, or a manual run on a branch absent from `deploy.branches`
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

/** Decodes the hook's stdout for `environment`, failing with what it printed when that is not exactly one plan. */
export function decodeDeployPlan(environment: string, stdout: string): e.Effect.Effect<DeployPlan, string> {
  const invalid = (reason: string) =>
    `${PLAN_HOOK} printed an invalid plan for ${environment}: ${reason}\n` +
    `It must print exactly {"deploy":false} or {"deploy":true,"url":"https://…"}; it printed:\n${stdout}`;
  return e.pipe(
    e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(DeployPlan), { onExcessProperty: "error" })(stdout.trim()),
    e.Effect.mapError((error) => invalid(formatSchemaError(error.issue))),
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

/** Runs the hook in the package being built, with the run's context and one environment, as CICD_API.md specifies. */
export const planHookLayer = (pipelineContext: string) =>
  e.Layer.succeed(PlanHook, {
    *run(environment) {
      const startedAtMs = Date.now();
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
      const durationMs = Math.max(0, Date.now() - startedAtMs);
      recordDeployPlanTiming({ startedAtMs, durationMs, outcome: result.exitCode === 0 ? "success" : "failure" });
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

/** Asks the hook about each environment, in order, and keeps those it plans to deploy. */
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

const ActionInputs = e.Schema.Struct({
  BRANCH: e.Schema.String,
  // A branch with no entry in deploy.branches arrives as the JSON literal null.
  DEPLOY_ENVIRONMENTS: e.Schema.fromJsonString(e.Schema.OptionFromNullOr(e.Schema.Array(e.Schema.String))),
  PREVIEWS: e.Schema.Literals(["true", "false"]),
  // Kept as the raw string for the hook; only the event type is read here.
  PIPELINE_CONTEXT: e.Schema.NonEmptyString,
  SEQUENTIAL_DEPLOYMENTS: e.Schema.Literals(["true", "false"]),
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
