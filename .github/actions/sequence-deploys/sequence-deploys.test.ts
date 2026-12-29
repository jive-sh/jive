import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as e from "effect";
import { UnifiedPlanHook, decodeUnifiedDeployPlan, planUnifiedDeployments } from "./sequence-deploys";

setDefaultTimeout(30_000);

const SCRIPT = resolve(import.meta.dir, "sequence-deploys.ts");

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

describe("the action's script", () => {
  const runPlanAction = (hook: string, extraEnv: Readonly<Record<string, string>> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sequence-deploys-plan-test-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "jive:cicd:deploy:plan": hook } }));
    const { PATH = "", HOME = "" } = process.env;
    const result = Bun.spawnSync(["bun", SCRIPT], {
      cwd: dir,
      env: {
        PATH,
        HOME,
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

  test("fails cleanly on nonzero exit, invalid unified plan, or invalid PIPELINE_CONTEXT", () => {
    const nonzero = runPlanAction("echo 'boom'; exit 2");
    expect({ exitCode: nonzero.exitCode, stdout: nonzero.stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(nonzero.stderr).toContain("✗ jive:cicd:deploy:plan exited with code 2; it printed on stdout:\nboom\n");

    const invalidPlan = runPlanAction(`echo '{"deploy":false}'`);
    expect(invalidPlan.exitCode).toBe(1);
    expect(invalidPlan.stderr).toContain("✗ jive:cicd:deploy:plan printed an invalid unified deploy plan:");

    const emptyContext = runPlanAction(`echo '{"tasks":[],"ordering":"parallel"}'`, { PIPELINE_CONTEXT: "" });
    expect(emptyContext.exitCode).toBe(1);
    expect(emptyContext.stderr).toContain("✗ sequence-deploys was given invalid inputs:");

    const badEvent = runPlanAction(`echo '{"tasks":[],"ordering":"parallel"}'`, { PIPELINE_CONTEXT: '{"event":{"type":"RELEASE"}}' });
    expect(badEvent.exitCode).toBe(1);
    expect(badEvent.stderr).toContain("✗ sequence-deploys was given an invalid pipeline context:");
  });
});
