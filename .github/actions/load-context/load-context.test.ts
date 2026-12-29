import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as e from "effect";
import {
  ContextHooks,
  buildPipelineContext,
  decodeBuildPlan,
  hasBuildPlanScript,
  loadContext,
  normalizeLegacyConfig,
  serializeBuildPlan,
} from "./load-context";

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
      name: "only legacy jive:cicd:get-config",
      manifest: JSON.stringify({ scripts: { "jive:cicd:get-config": "jive-library cicd get-config" } }),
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

  test("accepts multi-platform plans, all runsOn shapes, and defaults omitted requiredSecrets to []", () => {
    const raw = JSON.stringify({
      tasks: [
        { id: "linux-x64", runsOn: "ubuntu-latest" },
        { id: "darwin-arm64", runsOn: ["self-hosted", "macos", "arm64"], requiredSecrets: ["SIGNING_CERT"] },
        { id: "linux-arm64", runsOn: { group: "arm-runners", labels: ["ubuntu-24.04-arm"] }, requiredSecrets: [] },
      ],
      ordering: "parallel",
      assemble: { runsOn: { labels: "ubuntu-latest" } },
    });
    const result = decode(`  ${raw}\n`);
    expect(result).toEqual(
      e.Result.succeed({
        tasks: [
          { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
          { id: "darwin-arm64", runsOn: ["self-hosted", "macos", "arm64"], requiredSecrets: ["SIGNING_CERT"] },
          { id: "linux-arm64", runsOn: { group: "arm-runners", labels: ["ubuntu-24.04-arm"] }, requiredSecrets: [] },
        ],
        ordering: "parallel",
        assemble: e.Option.some({ runsOn: { labels: "ubuntu-latest" }, requiredSecrets: [] }),
      }),
    );
    if (e.Result.isSuccess(result)) {
      expect(JSON.parse(serializeBuildPlan(result.success))).toEqual({
        tasks: [
          { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
          { id: "darwin-arm64", runsOn: ["self-hosted", "macos", "arm64"], requiredSecrets: ["SIGNING_CERT"] },
          { id: "linux-arm64", runsOn: { group: "arm-runners", labels: ["ubuntu-24.04-arm"] }, requiredSecrets: [] },
        ],
        ordering: "parallel",
        assemble: { runsOn: { labels: "ubuntu-latest" }, requiredSecrets: [] },
      });
    }
  });

  test("accepts empty tasks to skip build cleanly, with or without assemble", () => {
    const withoutAssemble = decode(JSON.stringify({ tasks: [], ordering: "sequential" }));
    expect(withoutAssemble).toEqual(e.Result.succeed({ tasks: [], ordering: "sequential", assemble: e.Option.none() }));
    if (e.Result.isSuccess(withoutAssemble)) {
      expect(serializeBuildPlan(withoutAssemble.success)).toBe('{"tasks":[],"ordering":"sequential"}');
    }
    const withAssemble = decode(JSON.stringify({ tasks: [], ordering: "parallel", assemble: { runsOn: "ubuntu-latest", requiredSecrets: ["A"] } }));
    expect(withAssemble).toEqual(
      e.Result.succeed({
        tasks: [],
        ordering: "parallel",
        assemble: e.Option.some({ runsOn: "ubuntu-latest", requiredSecrets: ["A"] }),
      }),
    );
  });

  test.each([
    { name: "empty stdout", stdout: "" },
    { name: "non-JSON output", stdout: "hello" },
    {
      name: "missing assemble when tasks is non-empty",
      stdout: JSON.stringify({ tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest" }], ordering: "parallel" }),
    },
    { name: "invalid ordering", stdout: JSON.stringify({ tasks: [], ordering: "concurrent" }) },
    {
      name: "duplicate task ids",
      stdout: JSON.stringify({
        tasks: [
          { id: "linux-x64", runsOn: "ubuntu-latest" },
          { id: "linux-x64", runsOn: "ubuntu-24.04" },
        ],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest" },
      }),
    },
    {
      name: "artifact-unsafe slash in task id",
      stdout: JSON.stringify({
        tasks: [{ id: "linux/x64", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest" },
      }),
    },
    {
      name: "whitespace in task id",
      stdout: JSON.stringify({
        tasks: [{ id: "linux x64", runsOn: "ubuntu-latest" }],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest" },
      }),
    },
    {
      name: "empty runsOn string",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: "" }],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest" },
      }),
    },
    {
      name: "empty runsOn array",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: [] }],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest" },
      }),
    },
    {
      name: "empty runsOn object",
      stdout: JSON.stringify({
        tasks: [{ id: "linux-x64", runsOn: {} }],
        ordering: "parallel",
        assemble: { runsOn: "ubuntu-latest" },
      }),
    },
    {
      name: "null requiredSecrets",
      stdout: '{"tasks":[{"id":"linux-x64","runsOn":"ubuntu-latest","requiredSecrets":null}],"ordering":"parallel","assemble":{"runsOn":"ubuntu-latest"}}',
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
        assemble: { runsOn: "ubuntu-latest" },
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

describe("normalizeLegacyConfig", () => {
  test("collapses valid JSON object to one line and rejects invalid JSON", () => {
    expect(e.Effect.runSync(e.Effect.result(normalizeLegacyConfig('{\n  "cicd": {\n    "runsOn": "ubuntu-latest"\n  }\n}\n')))).toEqual(
      e.Result.succeed('{"cicd":{"runsOn":"ubuntu-latest"}}'),
    );
    expect(e.Result.isFailure(e.Effect.runSync(e.Effect.result(normalizeLegacyConfig("not-json"))))).toBe(true);
    expect(e.Result.isFailure(e.Effect.runSync(e.Effect.result(normalizeLegacyConfig("[]"))))).toBe(true);
  });
});

describe("loadContext", () => {
  test("calls jive:cicd:build:plan and never jive:cicd:get-config when build:plan is defined", () => {
    const seenContexts: string[] = [];
    let getConfigCalls = 0;
    const layer = e.Layer.succeed(ContextHooks, {
      *runBuildPlan(pipelineContext) {
        seenContexts.push(pipelineContext);
        return JSON.stringify({
          tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest" }],
          ordering: "parallel",
          assemble: { runsOn: "ubuntu-latest" },
        });
      },
      *runGetConfig() {
        getConfigCalls += 1;
        return "{}";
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
    expect(getConfigCalls).toBe(0);
    expect(seenContexts).toHaveLength(1);
    expect(e.Result.isSuccess(result)).toBe(true);
    if (e.Result.isSuccess(result)) {
      expect(result.success.mode).toBe("plan");
    }
  });

  test("falls back to jive:cicd:get-config when build:plan is absent", () => {
    let buildPlanCalls = 0;
    const layer = e.Layer.succeed(ContextHooks, {
      *runBuildPlan() {
        buildPlanCalls += 1;
        return "{}";
      },
      *runGetConfig() {
        return '{"cicd":{"runsOn":"ubuntu-latest"}}';
      },
    });
    const result = e.Effect.runSync(
      e.pipe(
        e.Effect.gen(() =>
          loadContext({
            githubContextJson: SAMPLE_PUSH_GH,
            manifestJson: JSON.stringify({ scripts: { "jive:cicd:get-config": "hook" } }),
          }),
        ),
        e.Effect.provide(layer),
        e.Effect.result,
      ),
    );
    expect(buildPlanCalls).toBe(0);
    expect(result).toEqual(
      e.Result.succeed({
        mode: "legacy",
        pipelineContext:
          '{"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"main","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"COMMIT"}}',
        packageConfig: '{"cicd":{"runsOn":"ubuntu-latest"}}',
      }),
    );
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

  test("plan mode passes JIVE_PIPELINE_CONTEXT to build:plan, forwards stderr, and emits normalized outputs", () => {
    const planJson = '{"tasks":[{"id":"linux-x64","runsOn":"ubuntu-latest"}],"ordering":"parallel","assemble":{"runsOn":"ubuntu-latest"}}';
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
        "mode=plan",
        'build-plan={"tasks":[{"id":"linux-x64","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assemble":{"runsOn":"ubuntu-latest","requiredSecrets":[]}}',
        "has-build-tasks=true",
        "package-config={}",
        "",
      ].join("\n"),
    );
  });

  test("plan mode emits has-build-tasks=false when tasks is empty", () => {
    const { exitCode, stdout, stderr } = runAction({
      manifest: e.Option.some({
        scripts: {
          "jive:cicd:build:plan": `echo '{"tasks":[],"ordering":"sequential"}'`,
        },
      }),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toContain("mode=plan\n");
    expect(stdout).toContain('build-plan={"tasks":[],"ordering":"sequential"}\n');
    expect(stdout).toContain("has-build-tasks=false\n");
  });

  test("legacy fallback mode runs jive:cicd:get-config and collapses multiline JSON", () => {
    const { exitCode, stdout, stderr } = runAction({
      manifest: e.Option.some({
        scripts: {
          "jive:cicd:get-config": `printf '{\\n  "cicd": { "runsOn": "macos-latest" }\\n}\\n'`,
        },
      }),
      githubContext: SAMPLE_PUSH_GH,
    });
    expect(exitCode, stderr).toBe(0);
    expect(stdout).toBe(
      [
        'pipeline-context={"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"main","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"COMMIT"}}',
        "mode=legacy",
        'package-config={"cicd":{"runsOn":"macos-latest"}}',
        'build-plan={"tasks":[],"ordering":"parallel"}',
        "has-build-tasks=false",
        "",
      ].join("\n"),
    );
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
