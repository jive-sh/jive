import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as e from "effect";
import { ContextHooks, buildPipelineContext, decodeBuildPlan, hasBuildPlanScript, loadContext, serializeBuildPlan } from "./load-context";

setDefaultTimeout(30_000);

const SCRIPT = resolve(import.meta.dir, "load-context.ts");
const SCRATCH = resolve(import.meta.dir, ".scratch");

const SAMPLE_PUSH_GH = JSON.stringify({
  repository: "jive-sh/example",
  event_name: "push",
  ref_name: "main",
  sha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  head_ref: "",
  base_ref: "",
  event: {},
});

const SAMPLE_PR_GH = JSON.stringify({
  repository: "jive-sh/example",
  event_name: "pull_request",
  ref_name: "42/merge",
  sha: "0000000000000000000000000000000000000000",
  head_ref: "feature/build-plan",
  base_ref: "main",
  event: {
    pull_request: {
      number: 42,
      head: { sha: "fedcba9876543210fedcba9876543210fedcba98" },
    },
  },
});

const SAMPLE_DISPATCH_GH = JSON.stringify({
  repository: "jive-sh/example",
  event_name: "workflow_dispatch",
  ref_name: "release/1.0",
  sha: "1111111111111111111111111111111111111111",
  event: {},
});

describe("buildPipelineContext", () => {
  test("maps push, pull_request, and workflow_dispatch GitHub contexts to provider-neutral PipelineContext", () => {
    expect(e.Effect.runSync(e.Effect.result(buildPipelineContext(SAMPLE_PUSH_GH)))).toEqual(
      e.Result.succeed({
        provider: "Github",
        repository: { owner: "jive-sh", name: "example" },
        sourceBranch: "main",
        sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        event: { type: "COMMIT" },
      }),
    );
    expect(e.Effect.runSync(e.Effect.result(buildPipelineContext(SAMPLE_PR_GH)))).toEqual(
      e.Result.succeed({
        provider: "Github",
        repository: { owner: "jive-sh", name: "example" },
        sourceBranch: "feature/build-plan",
        sourceCommitSha: "fedcba9876543210fedcba9876543210fedcba98",
        event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
      }),
    );
    expect(e.Effect.runSync(e.Effect.result(buildPipelineContext(SAMPLE_DISPATCH_GH)))).toEqual(
      e.Result.succeed({
        provider: "Github",
        repository: { owner: "jive-sh", name: "example" },
        sourceBranch: "release/1.0",
        sourceCommitSha: "1111111111111111111111111111111111111111",
        event: { type: "DIRECT_WORKFLOW_RUN" },
      }),
    );
  });

  test.each([
    { name: "invalid JSON", input: "not-json" },
    { name: "missing repository", input: JSON.stringify({ event_name: "push", ref_name: "main", sha: "abc" }) },
    { name: "repository without slash", input: JSON.stringify({ repository: "jive-sh", event_name: "push", ref_name: "main", sha: "abc" }) },
    { name: "repository with trailing slash", input: JSON.stringify({ repository: "jive-sh/", event_name: "push", ref_name: "main", sha: "abc" }) },
  ])("rejects $name", ({ input }) => {
    expect(e.Result.isFailure(e.Effect.runSync(e.Effect.result(buildPipelineContext(input))))).toBe(true);
  });
});

describe("hasBuildPlanScript", () => {
  test.each([
    {
      name: "a defined jive:cicd:build:plan script",
      manifest: JSON.stringify({ scripts: { "jive:cicd:build:plan": "jive-library cicd build-plan" } }),
      expected: true,
    },
    {
      name: "only unrelated scripts",
      manifest: JSON.stringify({ scripts: { test: "bun test" } }),
      expected: false,
    },
    { name: "a whitespace-only build:plan script", manifest: JSON.stringify({ scripts: { "jive:cicd:build:plan": "   " } }), expected: false },
    { name: "no scripts field", manifest: JSON.stringify({ name: "pkg" }), expected: false },
  ])("returns $expected for $name", ({ manifest, expected }) => {
    expect(e.Effect.runSync(e.Effect.result(hasBuildPlanScript(manifest)))).toEqual(e.Result.succeed(expected));
  });

  test("fails on invalid package.json", () => {
    expect(e.Result.isFailure(e.Effect.runSync(e.Effect.result(hasBuildPlanScript("{"))))).toBe(true);
  });
});

describe("decodeBuildPlan", () => {
  const decode = (stdout: string) => e.Effect.runSync(e.Effect.result(decodeBuildPlan(stdout)));

  test("accepts multi-platform plans without assemble, all runsOn shapes, and defaults omitted requiredSecrets and assembleRequiredSecrets to []", () => {
    const raw = JSON.stringify({
      tasks: [
        { id: "base", runsOn: { labels: "ubuntu-latest" } },
        { id: "linux-x64", runsOn: "ubuntu-latest" },
        { id: "darwin-arm64", runsOn: ["self-hosted", "macos", "arm64"], requiredSecrets: ["SIGNING_CERT"] },
        { id: "linux-arm64", runsOn: { group: "arm-runners", labels: ["ubuntu-24.04-arm"] }, requiredSecrets: [] },
      ],
      ordering: "parallel",
    });
    const result = decode(`  ${raw}\n`);
    expect(result).toEqual(
      e.Result.succeed({
        tasks: [
          { id: "base", runsOn: { labels: "ubuntu-latest" }, requiredSecrets: [] },
          { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
          { id: "darwin-arm64", runsOn: ["self-hosted", "macos", "arm64"], requiredSecrets: ["SIGNING_CERT"] },
          { id: "linux-arm64", runsOn: { group: "arm-runners", labels: ["ubuntu-24.04-arm"] }, requiredSecrets: [] },
        ],
        ordering: "parallel",
        assembleRequiredSecrets: [],
      }),
    );
    if (e.Result.isSuccess(result)) {
      expect(JSON.parse(serializeBuildPlan(result.success))).toEqual({
        tasks: [
          { id: "base", runsOn: { labels: "ubuntu-latest" }, requiredSecrets: [] },
          { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
          { id: "darwin-arm64", runsOn: ["self-hosted", "macos", "arm64"], requiredSecrets: ["SIGNING_CERT"] },
          { id: "linux-arm64", runsOn: { group: "arm-runners", labels: ["ubuntu-24.04-arm"] }, requiredSecrets: [] },
        ],
        ordering: "parallel",
        assembleRequiredSecrets: [],
      });
    }
  });

  test("preserves canonical assembleRequiredSecrets without leaking tasks[].requiredSecrets", () => {
    const raw = JSON.stringify({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: ["BUILD_ONLY_SECRET"] }],
      ordering: "parallel",
      assembleRequiredSecrets: ["CONVEX_DEPLOY_KEY", "UPLOAD_TOKEN", "CONVEX_DEPLOY_KEY"],
    });
    const result = decode(raw);
    expect(result).toEqual(
      e.Result.succeed({
        tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: ["BUILD_ONLY_SECRET"] }],
        ordering: "parallel",
        assembleRequiredSecrets: ["CONVEX_DEPLOY_KEY", "UPLOAD_TOKEN"],
      }),
    );
    if (e.Result.isSuccess(result)) {
      expect(serializeBuildPlan(result.success)).toBe(
        '{"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":["BUILD_ONLY_SECRET"]}],"ordering":"parallel","assembleRequiredSecrets":["CONVEX_DEPLOY_KEY","UPLOAD_TOKEN"]}',
      );
    }
  });

  test("strips legacy assemble.runsOn while migrating legacy assemble.requiredSecrets into assembleRequiredSecrets", () => {
    const convexBackendPlan = decode(
      JSON.stringify({
        tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
        ordering: "parallel",
        assemble: { runsOn: "macos-latest", requiredSecrets: ["CONVEX_DEPLOY_KEY"] },
      }),
    );
    expect(convexBackendPlan).toEqual(
      e.Result.succeed({
        tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
        ordering: "parallel",
        assembleRequiredSecrets: ["CONVEX_DEPLOY_KEY"],
      }),
    );
    if (e.Result.isSuccess(convexBackendPlan)) {
      expect(serializeBuildPlan(convexBackendPlan.success)).toBe(
        '{"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assembleRequiredSecrets":["CONVEX_DEPLOY_KEY"]}',
      );
    }

    const mergedPlan = decode(
      JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
        assembleRequiredSecrets: ["A", "B"],
        assemble: { runsOn: "ubuntu-latest", requiredSecrets: ["B", "C"] },
      }),
    );
    expect(mergedPlan).toEqual(
      e.Result.succeed({
        tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] }],
        ordering: "parallel",
        assembleRequiredSecrets: ["A", "B", "C"],
      }),
    );

    const emptyWithAssemble = decode(JSON.stringify({ tasks: [], ordering: "parallel", assemble: { runsOn: "ubuntu-latest", requiredSecrets: ["A"] } }));
    expect(emptyWithAssemble).toEqual(e.Result.succeed({ tasks: [], ordering: "parallel", assembleRequiredSecrets: ["A"] }));
    if (e.Result.isSuccess(emptyWithAssemble)) {
      expect(serializeBuildPlan(emptyWithAssemble.success)).toBe('{"tasks":[],"ordering":"parallel","assembleRequiredSecrets":["A"]}');
    }
  });

  test("accepts empty tasks to skip build cleanly", () => {
    const withoutAssemble = decode(JSON.stringify({ tasks: [], ordering: "sequential" }));
    expect(withoutAssemble).toEqual(e.Result.succeed({ tasks: [], ordering: "sequential", assembleRequiredSecrets: [] }));
    if (e.Result.isSuccess(withoutAssemble)) {
      expect(serializeBuildPlan(withoutAssemble.success)).toBe('{"tasks":[],"ordering":"sequential","assembleRequiredSecrets":[]}');
    }
  });

  test.each([
    { name: "empty stdout", stdout: "" },
    { name: "non-JSON output", stdout: "hello" },
    { name: "invalid ordering", stdout: JSON.stringify({ tasks: [], ordering: "concurrent" }) },
    {
      name: "duplicate task ids",
      stdout: JSON.stringify({
        tasks: [
          { id: "linux-x64", runsOn: "ubuntu-latest" },
          { id: "linux-x64", runsOn: "ubuntu-24.04" },
        ],
        ordering: "parallel",
      }),
    },
    {
      name: "artifact-unsafe slash in task id",
      stdout: JSON.stringify({
        tasks: [{ id: "linux/x64", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
      }),
    },
    {
      name: "whitespace in task id",
      stdout: JSON.stringify({
        tasks: [{ id: "linux x64", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
      }),
    },
    {
      name: "empty runsOn string",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: "" }],
        ordering: "parallel",
      }),
    },
    {
      name: "empty runsOn array",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: [] }],
        ordering: "parallel",
      }),
    },
    {
      name: "empty runsOn object",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: {} }],
        ordering: "parallel",
      }),
    },
    {
      name: "null requiredSecrets",
      stdout: '{"tasks":[{"id":"linux-x64","runsOn":"ubuntu-latest","requiredSecrets":null}],"ordering":"parallel"}',
    },
    {
      name: "null assembleRequiredSecrets",
      stdout: '{"tasks":[],"ordering":"parallel","assembleRequiredSecrets":null}',
    },
    {
      name: "empty string in assembleRequiredSecrets",
      stdout: '{"tasks":[],"ordering":"parallel","assembleRequiredSecrets":[""]}',
    },
    {
      name: "null legacy assemble",
      stdout: '{"tasks":[],"ordering":"parallel","assemble":null}',
    },
    {
      name: "null legacy assemble.requiredSecrets",
      stdout: '{"tasks":[],"ordering":"parallel","assemble":{"runsOn":"ubuntu-latest","requiredSecrets":null}}',
    },
    {
      name: "extra unknown key at top level",
      stdout: JSON.stringify({ tasks: [], ordering: "parallel", extra: true }),
    },
    {
      name: "extra unknown key on task",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", unknownField: 1 }],
        ordering: "parallel",
      }),
    },
    {
      name: "extra unknown key on legacy assemble",
      stdout: JSON.stringify({
        tasks: [],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest", unknownField: 1 },
      }),
    },
    {
      name: "leading log noise before JSON",
      stdout: 'Installing...\n{"tasks":[],"ordering":"parallel"}',
    },
  ])("rejects $name", ({ stdout }) => {
    const result = decode(stdout);
    expect(e.Result.isFailure(result)).toBe(true);
    if (e.Result.isFailure(result)) {
      expect(result.failure).toStartWith("jive:cicd:build:plan printed an invalid build plan: ");
      expect(result.failure).toEndWith(`it printed:\n${stdout}`);
    }
  });
});

describe("loadContext", () => {
  test("calls jive:cicd:build:plan with JIVE_PIPELINE_CONTEXT and returns the normalized plan", () => {
    const seenContexts: string[] = [];
    const layer = e.Layer.succeed(ContextHooks, {
      *runBuildPlan(pipelineContext) {
        seenContexts.push(pipelineContext);
        return JSON.stringify({
          tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest" }],
          ordering: "parallel",
        });
      },
    });
    const result = e.Effect.runSync(
      e.pipe(
        e.Effect.gen(() =>
          loadContext({
            githubContextJson: SAMPLE_PUSH_GH,
            manifestJson: JSON.stringify({ scripts: { "jive:cicd:build:plan": "hook" } }),
          }),
        ),
        e.Effect.provide(layer),
        e.Effect.result,
      ),
    );
    expect(seenContexts).toHaveLength(1);
    expect(result).toEqual(
      e.Result.succeed({
        pipelineContext:
          '{"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"main","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"COMMIT"}}',
        buildPlan: {
          tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] }],
          ordering: "parallel",
          assembleRequiredSecrets: [],
        },
      }),
    );
  });

  test("fails explicitly without invoking runBuildPlan when jive:cicd:build:plan is absent from package.json", () => {
    let buildPlanCalls = 0;
    const layer = e.Layer.succeed(ContextHooks, {
      *runBuildPlan() {
        buildPlanCalls += 1;
        return "{}";
      },
    });
    const result = e.Effect.runSync(
      e.pipe(
        e.Effect.gen(() =>
          loadContext({
            githubContextJson: SAMPLE_PUSH_GH,
            manifestJson: JSON.stringify({ scripts: { "jive:cicd:build": "hook" } }),
          }),
        ),
        e.Effect.provide(layer),
        e.Effect.result,
      ),
    );
    expect(buildPlanCalls).toBe(0);
    expect(e.Result.isFailure(result)).toBe(true);
    if (e.Result.isFailure(result)) {
      expect(result.failure).toContain('package.json does not define scripts["jive:cicd:build:plan"]');
    }
  });
});

describe("the action's script", () => {
  beforeAll(() => mkdirSync(SCRATCH, { recursive: true }));
  afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

  const runAction = (input: { readonly manifest: e.Option.Option<Record<string, unknown>>; readonly githubContext: string }) => {
    const dir = join(SCRATCH, crypto.randomUUID());
    mkdirSync(dir);
    if (e.Option.isSome(input.manifest)) {
      writeFileSync(join(dir, "package.json"), JSON.stringify(input.manifest.value));
    }
    const result = Bun.spawnSync(["bun", SCRIPT], {
      cwd: dir,
      env: {
        ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
        GITHUB_CONTEXT: input.githubContext,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: e.Option.getOrElse(e.Option.fromNullOr(result.exitCode), () => -1),
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };

  test("plan mode passes JIVE_PIPELINE_CONTEXT to build:plan, forwards stderr, and emits normalized outputs with assembleRequiredSecrets", () => {
    const planJson = '{"tasks":[{"id":"linux-x64","runsOn":"ubuntu-latest"}],"ordering":"parallel"}';
    const { exitCode, stdout, stderr } = runAction({
      manifest: e.Option.some({
        scripts: {
          "jive:cicd:build:plan": `echo "ctx=$JIVE_PIPELINE_CONTEXT" >&2; echo '${planJson}'`,
        },
      }),
      githubContext: SAMPLE_PR_GH,
    });
    expect(exitCode, stderr).toBe(0);
    const expectedContext =
      '{"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"feature/build-plan","sourceCommitSha":"fedcba9876543210fedcba9876543210fedcba98","event":{"type":"PULL_REQUEST","id":"42","destinationBranch":"main"}}';
    expect(stderr).toContain(`ctx=${expectedContext}\n`);
    expect(stdout).toBe(
      [
        `pipeline-context=${expectedContext}`,
        'build-plan={"tasks":[{"id":"linux-x64","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assembleRequiredSecrets":[]}',
        "has-build-tasks=true",
        "",
      ].join("\n"),
    );
  });

  test("strips legacy assemble.runsOn while preserving legacy assemble.requiredSecrets from unbumped 0.32.0 consumers", () => {
    const legacyPlanJson =
      '{"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assemble":{"runsOn":"macos-latest","requiredSecrets":["CONVEX_DEPLOY_KEY"]}}';
    const { exitCode, stdout, stderr } = runAction({
      manifest: e.Option.some({
        scripts: {
          "jive:cicd:build:plan": `echo '${legacyPlanJson}'`,
        },
      }),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toBe(
      [
        'pipeline-context={"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"main","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"COMMIT"}}',
        'build-plan={"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assembleRequiredSecrets":["CONVEX_DEPLOY_KEY"]}',
        "has-build-tasks=true",
        "",
      ].join("\n"),
    );
  });

  test("emits has-build-tasks=false when tasks is empty", () => {
    const { exitCode, stdout, stderr } = runAction({
      manifest: e.Option.some({
        scripts: {
          "jive:cicd:build:plan": `echo '{"tasks":[],"ordering":"sequential"}'`,
        },
      }),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toBe(
      [
        'pipeline-context={"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"main","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"COMMIT"}}',
        'build-plan={"tasks":[],"ordering":"sequential","assembleRequiredSecrets":[]}',
        "has-build-tasks=false",
        "",
      ].join("\n"),
    );
  });

  test("fails explicitly when package.json does not define jive:cicd:build:plan", () => {
    const { exitCode, stdout, stderr } = runAction({
      manifest: e.Option.some({
        scripts: {
          "jive:cicd:build": "echo build",
        },
      }),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain('✗ package.json does not define scripts["jive:cicd:build:plan"]');
  });

  test("fails cleanly when build:plan exits nonzero, prints invalid output, or package.json is missing", () => {
    const nonzero = runAction({
      manifest: e.Option.some({ scripts: { "jive:cicd:build:plan": "echo 'bad state'; exit 2" } }),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(nonzero.exitCode).toBe(1);
    expect(nonzero.stdout).toBe("");
    expect(nonzero.stderr).toContain("✗ jive:cicd:build:plan exited with code 2; it printed on stdout:\nbad state\n");

    const missingManifest = runAction({
      manifest: e.Option.none(),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(missingManifest.exitCode).toBe(1);
    expect(missingManifest.stderr).toContain("✗ load-context found no package.json");
  });
});
