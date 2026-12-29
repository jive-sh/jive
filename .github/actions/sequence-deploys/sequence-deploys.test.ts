import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as e from "effect";
import {
  PlanHook,
  UnifiedPlanHook,
  decodeDeployPlan,
  decodeUnifiedDeployPlan,
  planDeployments,
  planUnifiedDeployments,
  selectEnvironments,
} from "./sequence-deploys";

setDefaultTimeout(30_000);

const SCRIPT = resolve(import.meta.dir, "sequence-deploys.ts");

const decode = (stdout: string) => e.Effect.runSync(e.Effect.result(decodeDeployPlan("latest", stdout)));

describe("decodeDeployPlan", () => {
  test("accepts nothing to deploy, or a deploy with an absolute HTTP(S) URL, around surrounding whitespace", () => {
    expect(decode('{"deploy":false}\n')).toEqual(e.Result.succeed({ deploy: false }));
    expect(decode('  {"deploy":true,"url":"https://www.npmjs.com/package/x/v/1.0.0"}\n')).toEqual(
      e.Result.succeed({ deploy: true, url: "https://www.npmjs.com/package/x/v/1.0.0" }),
    );
  });

  test("rejects anything else, naming the environment and quoting what was printed", () => {
    for (const stdout of [
      "https://example.com",
      "",
      '{"deploy":true}',
      '{"deploy":true,"url":"ftp://example.com"}',
      '{"deploy":true,"url":"/relative"}',
      '{"deploy":"false"}',
      '{"deploy":false,"url":"https://example.com"}',
      '{"deploy":true,"url":"https://example.com","extra":1}',
      '{"deploy":false}\n{"deploy":false}',
      'Saved lockfile\n{"deploy":false}',
    ]) {
      const result = decode(stdout);
      expect(e.Result.isFailure(result)).toBe(true);
      if (e.Result.isFailure(result)) {
        expect(result.failure).toStartWith("jive:cicd:deploy:plan printed an invalid plan for latest: ");
        expect(result.failure).toEndWith(`it printed:\n${stdout}`);
      }
    }
  });
});

describe("selectEnvironments", () => {
  const maybeMapped = e.Option.some(["Staging", "Production"]);
  const maybeUnmapped = e.Option.none<ReadonlyArray<string>>();
  test.each([
    { name: "a push to a mapped branch", maybeBranchEnvironments: maybeMapped, eventType: "COMMIT", previews: true, expected: ["Staging", "Production"] },
    {
      name: "a manual run on a mapped branch",
      maybeBranchEnvironments: maybeMapped,
      eventType: "DIRECT_WORKFLOW_RUN",
      previews: true,
      expected: ["Staging", "Production"],
    },
    { name: "a pull request, previews on", maybeBranchEnvironments: maybeMapped, eventType: "PULL_REQUEST", previews: true, expected: ["Preview"] },
    { name: "a pull request, previews off", maybeBranchEnvironments: maybeMapped, eventType: "PULL_REQUEST", previews: false, expected: [] },
    {
      name: "a manual run on an unmapped branch, previews on",
      maybeBranchEnvironments: maybeUnmapped,
      eventType: "DIRECT_WORKFLOW_RUN",
      previews: true,
      expected: ["Preview"],
    },
    {
      name: "a manual run on an unmapped branch, previews off",
      maybeBranchEnvironments: maybeUnmapped,
      eventType: "DIRECT_WORKFLOW_RUN",
      previews: false,
      expected: [],
    },
    { name: "a push to an unmapped branch, previews on", maybeBranchEnvironments: maybeUnmapped, eventType: "COMMIT", previews: true, expected: [] },
    { name: "a push to an unmapped branch, previews off", maybeBranchEnvironments: maybeUnmapped, eventType: "COMMIT", previews: false, expected: [] },
  ] as const)("selects $expected for $name", ({ maybeBranchEnvironments, eventType, previews, expected }) => {
    expect(selectEnvironments({ maybeBranchEnvironments, eventType, previews })).toEqual(expected);
  });
});

describe("planDeployments", () => {
  /** Plans `environments` with the hook printing `printed[environment]`, returning the outcome and the log. */
  const plan = (environments: ReadonlyArray<string>, printed: Record<string, string>) => {
    const logs: string[] = [];
    const result = e.Effect.runSync(
      e.pipe(
        e.Effect.gen(() => planDeployments(environments)),
        e.Effect.provide(
          e.Layer.succeed(PlanHook, {
            *run(environment: string) {
              return yield* e.pipe(
                e.Effect.fromOption(e.Record.get(printed, environment)),
                e.Effect.mapError(() => `jive:cicd:deploy:plan exited with code 1 for ${environment}`),
              );
            },
          }),
        ),
        e.Effect.provide(
          e.Logger.layer([
            e.Logger.make(({ message }) => {
              logs.push(String(message));
            }),
          ]),
        ),
        e.Effect.result,
      ),
    );
    return { result, logs };
  };

  test("drops environments with nothing to deploy and keeps the rest in order", () => {
    const { result, logs } = plan(["Staging", "Canary", "Production"], {
      Staging: '{"deploy":true,"url":"https://staging.example.com"}',
      Canary: '{"deploy":false}',
      Production: '{"deploy":true,"url":"https://example.com"}',
    });
    expect(result).toEqual(
      e.Result.succeed([
        { name: "Staging", url: "https://staging.example.com" },
        { name: "Production", url: "https://example.com" },
      ]),
    );
    expect(logs).toContain("Canary: nothing to deploy");
  });

  test("plans no deployment when every environment has nothing to deploy", () => {
    expect(plan(["latest"], { latest: '{"deploy":false}' }).result).toEqual(e.Result.succeed([]));
  });

  test("fails on an invalid plan or a failing hook", () => {
    expect(e.Result.isFailure(plan(["latest"], { latest: "https://example.com" }).result)).toBe(true);
    expect(plan(["latest"], {}).result).toEqual(e.Result.fail("jive:cicd:deploy:plan exited with code 1 for latest"));
  });
});

describe("the action's script", () => {
  /**
   * Runs the script as the action does, on a push to `main` mapped to `latest` unless `inputs` says otherwise, in a
   * package whose plan hook runs the shell command `hook`, returning its exit code and outputs.
   */
  const runAction = (hook: string, inputs: Readonly<Record<string, string>> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sequence-deploys-test-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "jive:cicd:deploy:plan": hook } }));
    const result = Bun.spawnSync(["bun", SCRIPT], {
      cwd: dir,
      env: {
        ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
        BRANCH: "main",
        DEPLOY_ENVIRONMENTS: '["latest"]',
        PREVIEWS: "false",
        PIPELINE_CONTEXT: JSON.stringify({
          provider: "Github",
          repository: { owner: "jive-sh", name: "example" },
          sourceBranch: "main",
          sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
          event: { type: "COMMIT" },
        }),
        SEQUENTIAL_DEPLOYMENTS: "true",
        ...inputs,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  const printPlan = (plan: string) => `echo '${plan}'`;

  test("schedules no deploy job when the only environment has nothing to deploy", () => {
    const { exitCode, stdout, stderr } = runAction(printPlan('{"deploy":false}'));
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "environments=[]\nwill-deploy=false\n" });
    expect(stderr).toContain("latest: nothing to deploy");
  });

  test("passes the hook's stderr to the log and parses only its stdout as the plan", () => {
    const { exitCode, stdout, stderr } = runAction(`echo 'checking the registry' >&2; ${printPlan('{"deploy":false}')}`);
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "environments=[]\nwill-deploy=false\n" });
    expect(stderr).toContain("checking the registry\n");
  });

  test("fails the step when the hook exits nonzero, logging its exit code, its stderr and its stdout", () => {
    const { exitCode, stdout, stderr } = runAction("echo 'cause printed on stdout'; echo 'cause printed on stderr' >&2; exit 3");
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain("cause printed on stderr\n");
    expect(stderr).toContain("✗ jive:cicd:deploy:plan exited with code 3 for latest; it printed on stdout:\ncause printed on stdout\n");
  });

  test("says the failing hook printed nothing on stdout when it printed nothing there", () => {
    const { exitCode, stderr } = runAction("exit 1");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("✗ jive:cicd:deploy:plan exited with code 1 for latest; it printed nothing on stdout\n");
  });

  test("schedules the deploy job with the planned URL", () => {
    const { exitCode, stdout } = runAction(printPlan('{"deploy":true,"url":"https://www.npmjs.com/package/x/v/1.0.1"}'));
    expect({ exitCode, stdout }).toEqual({
      exitCode: 0,
      stdout: 'environments=[{"name":"latest","url":"https://www.npmjs.com/package/x/v/1.0.1"}]\nwill-deploy=true\n',
    });
  });

  test("schedules no deploy and runs no plan hook for a push to a branch absent from deploy.branches, even with previews on", () => {
    const { exitCode, stdout, stderr } = runAction("echo 'plan hook ran' >&2; exit 1", { DEPLOY_ENVIRONMENTS: "null", PREVIEWS: "true" });
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "environments=[]\nwill-deploy=false\n" });
    expect(stderr).not.toContain("plan hook ran");
  });

  test("gives the hook each environment in turn and the run's context as it is, with the job's own environment", () => {
    const { PATH = "", HOME = "" } = process.env;
    const context = '{ "event": {"type":"PULL_REQUEST"},  "more": "kept" }';
    const dir = mkdtempSync(join(tmpdir(), "sequence-deploys-test-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        scripts: { "jive:cicd:deploy:plan": 'echo "$JIVE_DEPLOY_ENVIRONMENT|$JIVE_PIPELINE_CONTEXT|$FROM_THE_JOB" >&2; echo \'{"deploy":false}\'' },
      }),
    );
    const run = (environment: Readonly<Record<string, string>>) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", SCRIPT], {
        cwd: dir,
        env: {
          PATH,
          HOME,
          BRANCH: "main",
          DEPLOY_ENVIRONMENTS: '["Staging","Production"]',
          PREVIEWS: "true",
          PIPELINE_CONTEXT: context,
          SEQUENTIAL_DEPLOYMENTS: "false",
          FROM_THE_JOB: "kept too",
          ...environment,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        exitCode,
        stdout: stdout.toString(),
        stderr: stderr
          .toString()
          .split("\n")
          .filter((line) => !line.startsWith("$ ")),
      };
    };
    const nothing = "environments=[]\nwill-deploy=false\n";
    expect(run({})).toEqual({
      exitCode: 0,
      stdout: nothing,
      stderr: [
        'cicd config specified the following deploy environments for branch main: ["Staging","Production"]',
        "pipeline event: PULL_REQUEST",
        "previews deploys enabled",
        `Preview|${context}|kept too`,
        "Preview: nothing to deploy",
        "Scheduling no deployments for this pipeline run.",
        "",
      ],
    });
    const push = context.replace("PULL_REQUEST", "COMMIT");
    expect(run({ PIPELINE_CONTEXT: push, PREVIEWS: "false" }).stderr).toEqual([
      'cicd config specified the following deploy environments for branch main: ["Staging","Production"]',
      "pipeline event: COMMIT",
      "preview deploys disabled",
      `Staging|${push}|kept too`,
      "Staging: nothing to deploy",
      `Production|${push}|kept too`,
      "Production: nothing to deploy",
      "Scheduling no deployments for this pipeline run.",
      "",
    ]);
    expect(run({ PIPELINE_CONTEXT: push, DEPLOY_ENVIRONMENTS: "null" }).stderr.slice(0, 1)).toEqual([
      "cicd config specified the following deploy environments for branch main: null",
    ]);
    for (const [name, wrong] of [
      ["DEPLOY_ENVIRONMENTS", ""],
      ["DEPLOY_ENVIRONMENTS", '"Staging"'],
      ["DEPLOY_ENVIRONMENTS", "[1]"],
      ["PREVIEWS", ""],
      ["SEQUENTIAL_DEPLOYMENTS", "yes"],
      ["PIPELINE_CONTEXT", ""],
      ["PIPELINE_CONTEXT", '{"event":{"type":"RELEASE"}}'],
    ] as const) {
      const { exitCode, stdout, stderr } = run({ [name]: wrong });
      expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
      expect(stderr.join("\n")).toStartWith("✗ sequence-deploys was given ");
    }
  });

  test("fails the step when the hook prints the old plain URL", () => {
    const { exitCode, stdout, stderr } = runAction(printPlan("https://www.npmjs.com/package/x"));
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain("✗ jive:cicd:deploy:plan printed an invalid plan for latest");
  });
});

describe("decodeUnifiedDeployPlan", () => {
  const decode = (stdout: string) => e.Effect.runSync(e.Effect.result(decodeUnifiedDeployPlan(stdout)));

  test("accepts unified plans with all runsOn shapes, ordering modes, and optional requiredSecrets", () => {
    const raw = JSON.stringify({
      tasks: [
        {
          name: "Publish Tag latest",
          environment: "latest",
          url: "https://www.npmjs.com/package/@jive-sh/jive/v/0.42.0",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["NPM_TOKEN"],
        },
        {
          name: "Deploy Preview",
          environment: "Preview",
          url: "https://pr-42.example.com",
          runsOn: ["self-hosted", "linux"],
        },
        {
          name: "Deploy Production",
          environment: "Production",
          url: "https://example.com",
          runsOn: { group: "prod-runners", labels: ["ubuntu-latest"] },
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });
    expect(decode(`  ${raw}\n`)).toEqual(
      e.Result.succeed({
        tasks: [
          {
            name: "Publish Tag latest",
            environment: "latest",
            url: "https://www.npmjs.com/package/@jive-sh/jive/v/0.42.0",
            runsOn: "ubuntu-latest",
            requiredSecrets: ["NPM_TOKEN"],
          },
          {
            name: "Deploy Preview",
            environment: "Preview",
            url: "https://pr-42.example.com",
            runsOn: ["self-hosted", "linux"],
            requiredSecrets: [],
          },
          {
            name: "Deploy Production",
            environment: "Production",
            url: "https://example.com",
            runsOn: { group: "prod-runners", labels: ["ubuntu-latest"] },
            requiredSecrets: [],
          },
        ],
        ordering: "sequential",
      }),
    );
  });

  test("accepts an empty task list for nothing to deploy", () => {
    expect(decode('{"tasks":[],"ordering":"parallel"}\n')).toEqual(e.Result.succeed({ tasks: [], ordering: "parallel" }));
  });

  test.each([
    { name: "empty stdout", stdout: "" },
    { name: "legacy deploy:false format", stdout: '{"deploy":false}' },
    { name: "missing ordering", stdout: '{"tasks":[]}' },
    { name: "invalid ordering", stdout: '{"tasks":[],"ordering":"serial"}' },
    {
      name: "relative URL",
      stdout: JSON.stringify({
        tasks: [{ name: "Deploy", environment: "prod", url: "/relative", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
      }),
    },
    {
      name: "non-HTTP URL",
      stdout: JSON.stringify({
        tasks: [{ name: "Deploy", environment: "prod", url: "ftp://example.com", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
      }),
    },
    {
      name: "empty runsOn object",
      stdout: JSON.stringify({
        tasks: [{ name: "Deploy", environment: "prod", url: "https://example.com", runsOn: {} }],
        ordering: "parallel",
      }),
    },
    {
      name: "null requiredSecrets",
      stdout:
        '{"tasks":[{"name":"Deploy","environment":"prod","url":"https://example.com","runsOn":"ubuntu-latest","requiredSecrets":null}],"ordering":"parallel"}',
    },
    {
      name: "unknown top-level key",
      stdout: '{"tasks":[],"ordering":"parallel","extra":1}',
    },
    {
      name: "unknown task key",
      stdout: JSON.stringify({
        tasks: [{ name: "Deploy", environment: "prod", url: "https://example.com", runsOn: "ubuntu-latest", extra: true }],
        ordering: "parallel",
      }),
    },
  ])("rejects $name", ({ stdout }) => {
    const result = decode(stdout);
    expect(e.Result.isFailure(result)).toBe(true);
    if (e.Result.isFailure(result)) {
      expect(result.failure).toStartWith("jive:cicd:deploy:plan printed an invalid unified deploy plan: ");
      expect(result.failure).toEndWith(`it printed:\n${stdout}`);
    }
  });
});

describe("planUnifiedDeployments", () => {
  test("logs each planned task and returns the normalized plan", () => {
    const logs: string[] = [];
    const result = e.Effect.runSync(
      e.pipe(
        e.Effect.gen(planUnifiedDeployments),
        e.Effect.provide(
          e.Layer.succeed(UnifiedPlanHook, {
            *run() {
              return JSON.stringify({
                tasks: [
                  {
                    name: "Publish Tag latest",
                    environment: "latest",
                    url: "https://www.npmjs.com/package/x/v/1.0.0",
                    runsOn: "ubuntu-latest",
                  },
                ],
                ordering: "sequential",
              });
            },
          }),
        ),
        e.Effect.provide(
          e.Logger.layer([
            e.Logger.make(({ message }) => {
              logs.push(String(message));
            }),
          ]),
        ),
        e.Effect.result,
      ),
    );
    expect(result).toEqual(
      e.Result.succeed({
        tasks: [
          {
            name: "Publish Tag latest",
            environment: "latest",
            url: "https://www.npmjs.com/package/x/v/1.0.0",
            runsOn: "ubuntu-latest",
            requiredSecrets: [],
          },
        ],
        ordering: "sequential",
      }),
    );
    expect(logs).toContain("Publish Tag latest (latest): deploying to https://www.npmjs.com/package/x/v/1.0.0");
  });
});

describe("the action's script in unified plan mode", () => {
  const runPlanAction = (hook: string, extraEnv: Readonly<Record<string, string>> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sequence-deploys-plan-test-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "jive:cicd:deploy:plan": hook } }));
    const { PATH = "", HOME = "" } = process.env;
    const result = Bun.spawnSync(["bun", SCRIPT], {
      cwd: dir,
      env: {
        PATH,
        HOME,
        MODE: "plan",
        PIPELINE_CONTEXT: JSON.stringify({
          provider: "Github",
          repository: { owner: "jive-sh", name: "example" },
          sourceBranch: "main",
          sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
          event: { type: "COMMIT" },
        }),
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  test("invokes jive:cicd:deploy:plan once with JIVE_PIPELINE_CONTEXT and strips JIVE_DEPLOY_ENVIRONMENT", () => {
    const plan = JSON.stringify({
      tasks: [
        {
          name: "Publish Tag latest",
          environment: "latest",
          url: "https://www.npmjs.com/package/x/v/1.0.1",
          runsOn: "ubuntu-latest",
          requiredSecrets: ["NPM_TOKEN"],
        },
      ],
      ordering: "sequential",
    });
    const { exitCode, stdout, stderr } = runPlanAction(`echo "env=\${JIVE_DEPLOY_ENVIRONMENT:-UNSET}|ctx=$JIVE_PIPELINE_CONTEXT" >&2; echo '${plan}'`, {
      JIVE_DEPLOY_ENVIRONMENT: "leaked-env",
    });
    expect(exitCode, stderr).toBe(0);
    expect(stderr).toContain("env=UNSET|ctx=");
    expect(stdout).toBe(
      [
        'tasks=[{"name":"Publish Tag latest","environment":"latest","url":"https://www.npmjs.com/package/x/v/1.0.1","runsOn":"ubuntu-latest","requiredSecrets":["NPM_TOKEN"]}]',
        "ordering=sequential",
        "will-deploy=true",
        "",
      ].join("\n"),
    );
  });

  test("emits will-deploy=false when tasks is empty", () => {
    const { exitCode, stdout, stderr } = runPlanAction(`echo '{"tasks":[],"ordering":"parallel"}'`);
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toBe("tasks=[]\nordering=parallel\nwill-deploy=false\n");
    expect(stderr).toContain("Scheduling no deployments for this pipeline run.");
  });

  test("fails cleanly on nonzero exit, invalid unified plan, or invalid MODE", () => {
    const nonzero = runPlanAction("echo 'boom'; exit 2");
    expect({ exitCode: nonzero.exitCode, stdout: nonzero.stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(nonzero.stderr).toContain("✗ jive:cicd:deploy:plan exited with code 2; it printed on stdout:\nboom\n");

    const invalidPlan = runPlanAction(`echo '{"deploy":false}'`);
    expect(invalidPlan.exitCode).toBe(1);
    expect(invalidPlan.stderr).toContain("✗ jive:cicd:deploy:plan printed an invalid unified deploy plan:");

    const invalidMode = runPlanAction(`echo '{"tasks":[],"ordering":"parallel"}'`, { MODE: "unknown" });
    expect(invalidMode.exitCode).toBe(1);
    expect(invalidMode.stderr).toContain("✗ sequence-deploys was given invalid inputs:");
  });
});
