import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The action's script, run as the pipeline runs it, with programs of the test's own as `jive` and `bunx`: what they are asked, and what is said when nothing is sent. */

setDefaultTimeout(30_000);
const scratch = mkdtempSync(join(tmpdir(), "emit-telemetry-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const STARTED_AT = 1_735_200_000_000;
const OIDC = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.example/id?sig=url-secret", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-secret" };
const DEPLOY = {
  ...OIDC,
  TELEMETRY_JOB: "deploy",
  TELEMETRY_STATUS: "Success",
  TELEMETRY_STARTED_AT_MS: String(STARTED_AT),
  TELEMETRY_ENVIRONMENT: "latest",
  TELEMETRY_STEP_OUTCOMES: "checkout=skipped,setup-bun=success,setup-bun=failure, Deploy = failure ,upload=,=success,bad!name=success",
  GITHUB_REPOSITORY: "Acme/widget",
  GITHUB_REPOSITORY_OWNER: "Acme",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/trunk",
  GITHUB_DEFAULT_BRANCH: "trunk",
};
const Payload = e.Schema.fromJsonString(e.Schema.Struct({ metrics: e.Schema.Array(e.Schema.Unknown) }));
const SENT = ["org", "acme", "on", "observability.metric", "ingestBatch", "--id", "cicd", "--input", "-"];

/** Runs the script with `programs` on its PATH, each doing what its shell command says once it has written down what it was asked. */
async function run(environment: Readonly<Record<string, string>>, programs: Readonly<Record<string, string>> = { jive: "exit 0", bunx: "exit 9" }) {
  const folder = mkdtempSync(join(scratch, "run-"));
  const bin = join(folder, "bin");
  mkdirSync(bin);
  for (const [name, command] of Object.entries(programs)) {
    const at = (what: string) => join(folder, `${name}.${what}`);
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > ${at("args")}\ncat > ${at("stdin")}\nenv > ${at("env")}\n${command}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "emit-telemetry.ts")], {
    cwd: folder,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: folder, ...environment },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const lines = (file: string) =>
    existsSync(join(folder, file))
      ? readFileSync(join(folder, file), "utf8")
          .split("\n")
          .filter((line) => line !== "")
      : [];
  return { stdout, stderr, exitCode, ran: Object.keys(programs).filter((name) => existsSync(join(folder, `${name}.args`))), lines };
}

interface Outcome {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly ran: ReadonlyArray<string>;
}
const skipped = (why: string, ran: ReadonlyArray<string> = []): Outcome => ({ stdout: "", stderr: `jive telemetry: skipped ${why}\n`, exitCode: 0, ran });
async function outcome(...given: Parameters<typeof run>): Promise<Outcome> {
  const { stdout, stderr, exitCode, ran } = await run(...given);
  return { stdout, stderr, exitCode, ran };
}

describe("the install before it", () => {
  /** Runs install.ts with a program of the test's own as bun, in a copy of its own, and says how long it took. */
  const install = (command: string) => {
    const folder = mkdtempSync(join(scratch, "install-"));
    const bun = join(folder, "bun");
    writeFileSync(join(folder, "install.ts"), readFileSync(join(import.meta.dir, "install.ts")));
    writeFileSync(join(folder, "stand-in.ts"), `process.execPath = ${JSON.stringify(bun)};\n`);
    writeFileSync(bun, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > ${join(folder, "asked")}\necho noise; echo noise >&2\n${command}\n`);
    chmodSync(bun, 0o755);
    const { PATH = "" } = process.env;
    const started = performance.now();
    const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "--preload", join(folder, "stand-in.ts"), join(folder, "install.ts")], {
      cwd: scratch,
      env: { PATH, HOME: folder },
      stdout: "pipe",
      stderr: "pipe",
    });
    const asked = readFileSync(join(folder, "asked"), "utf8").replace(folder, "ACTION").split("\n").slice(0, -1);
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString(), asked, seconds: (performance.now() - started) / 1000 };
  };
  const asked = ["ACTION", "install", "--frozen-lockfile", "--production", "--ignore-scripts"];
  const failed = { exitCode: 1, stdout: "", stderr: "jive telemetry: skipped (its dependencies could not be installed within 15 seconds)\n", asked };

  test("takes what the action's own lock names, runs no package's script, and says nothing", () => {
    expect(install("exit 0")).toMatchObject({ exitCode: 0, stdout: "", stderr: "", asked });
  });

  test("says that nothing is sent when it fails, and when it takes too long", () => {
    expect(install("exit 1")).toMatchObject(failed);
    const { seconds, ...slow } = install("exec sleep 60");
    expect(slow).toEqual(failed);
    expect(seconds).toBeLessThan(25);
  });
});

describe("a job of a repository whose owner is an organization", () => {
  test("has its run, its length and each step that ran sent through the installed jive", async () => {
    const before = Date.now();
    const { lines, ...result } = await run(DEPLOY);
    expect(result).toEqual({ stdout: "", stderr: "jive telemetry: emitted 4 sample(s) for deploy (success) to acme\n", exitCode: 0, ran: ["jive"] });
    expect(lines("jive.args")).toEqual(SENT);
    const stdin = lines("jive.stdin").join("");
    const [timestamp = 0] = [...stdin.matchAll(/"timestamp":(\d+)/g)].map(([, digits = ""]) => Number(digits));
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(Date.now());
    const about = { abstraction: "unknown", event: "push", ref_category: "default_branch", environment: "latest" };
    const job = { repository: "Acme/widget", job: "deploy", outcome: "success", ...about };
    const step = (name: string, stepOutcome: string) => ({
      timestamp,
      value: 1,
      kind: "counter",
      attributes: { repository: "Acme/widget", job: "deploy", step: name, outcome: stepOutcome, ...about },
    });
    expect(e.Schema.decodeSync(Payload)(stdin).metrics).toEqual([
      { name: "ci.job.runs", unit: "1", samples: [{ timestamp, value: 1, kind: "counter", attributes: job }] },
      { name: "ci.job.duration", unit: "ms", samples: [{ timestamp, value: timestamp - STARTED_AT, kind: "histogram", attributes: job }] },
      { name: "ci.step.runs", unit: "1", samples: [step("setup-bun", "success"), step("deploy", "failure")] },
    ]);
  });

  test("discovers abstraction from package.json and emits ci.step.duration from recorded step timings", async () => {
    const folder = mkdtempSync(join(scratch, "timed-"));
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({
        name: "acme-connector",
        scripts: { "jive:cicd:get-config": "jive-connector cicd get-config", "jive:cicd:build": "jive-connector cicd build" },
      }),
    );
    const timingsFile = join(folder, "timings.jsonl");
    const timeStepScript = join(import.meta.dir, "..", "start-telemetry", "time-step.ts");

    // Prove time-step.ts keeps stdout 100% pure (vital for stdout-parsed hooks like get-config / deploy:plan).
    const okRun = Bun.spawnSync([process.execPath, timeStepScript, "get-config", "--", process.execPath, "-e", 'process.stdout.write("{\\"cicd\\":{}}\\n")'], {
      cwd: folder,
      env: { ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)), JIVE_CI_STEP_TIMINGS_FILE: timingsFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okRun.exitCode).toBe(0);
    expect(okRun.stdout.toString()).toBe('{"cicd":{}}\n');
    expect(okRun.stderr.toString()).toBe("");

    // Prove time-step.ts preserves nonzero exit codes and still records a failure timing.
    const failRun = Bun.spawnSync([process.execPath, timeStepScript, "audit:lint", "--", process.execPath, "-e", "process.exit(2)"], {
      cwd: folder,
      env: { ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)), JIVE_CI_STEP_TIMINGS_FILE: timingsFile },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(failRun.exitCode).toBe(2);

    // Prove time-step.ts fails open when JIVE_CI_STEP_TIMINGS_FILE cannot be written.
    const unwritableRun = Bun.spawnSync([process.execPath, timeStepScript, "build", "--", process.execPath, "-e", 'process.stdout.write("pure-stdout")'], {
      cwd: folder,
      env: {
        ...e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
        JIVE_CI_STEP_TIMINGS_FILE: join(folder, "no-such-dir", "timings.jsonl"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(unwritableRun.exitCode).toBe(0);
    expect(unwritableRun.stdout.toString()).toBe("pure-stdout");

    const { lines, stderr, exitCode, stdout } = await run({
      ...DEPLOY,
      TELEMETRY_JOB: "build",
      TELEMETRY_ENVIRONMENT: "",
      TELEMETRY_PACKAGE_DIR: folder,
      TELEMETRY_STEP_TIMINGS_FILE: timingsFile,
      TELEMETRY_STEP_OUTCOMES: "checkout=success,setup-bun=success,audit=failure",
    });
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "" });
    expect(stderr).toBe("jive telemetry: emitted 10 sample(s) for build (success) to acme\n");
    const Metrics = e.Schema.fromJsonString(
      e.Schema.Struct({
        metrics: e.Schema.Array(
          e.Schema.Struct({
            name: e.Schema.String,
            unit: e.Schema.String,
            samples: e.Schema.Array(
              e.Schema.Struct({ value: e.Schema.Number, kind: e.Schema.String, attributes: e.Schema.Record(e.Schema.String, e.Schema.String) }),
            ),
          }),
        ),
      }),
    );
    const decoded = e.Schema.decodeSync(Metrics)(lines("jive.stdin").join(""));
    expect(decoded.metrics.map(({ name }) => name)).toEqual(["ci.job.runs", "ci.job.duration", "ci.step.runs", "ci.step.duration"]);
    for (const metric of decoded.metrics) {
      for (const sample of metric.samples) {
        expect(e.Record.get(sample.attributes, "abstraction")).toEqual(e.Option.some("jive-abstract-connector"));
      }
    }
    const durations = e.Option.getOrThrow(e.Array.findFirst(decoded.metrics, ({ name }) => name === "ci.step.duration"));
    expect(durations.samples.map(({ attributes }) => [e.Record.get(attributes, "step"), e.Record.get(attributes, "outcome")])).toEqual([
      [e.Option.some("setup"), e.Option.some("success")],
      [e.Option.some("get-config"), e.Option.some("success")],
      [e.Option.some("audit:lint"), e.Option.some("failure")],
    ]);
  });

  test("whose start, status, branch, environment and steps aren't given has only its run sent", async () => {
    const { lines, stderr } = await run({
      ...OIDC,
      TELEMETRY_JOB: " build ",
      TELEMETRY_ENVIRONMENT: "",
      TELEMETRY_STARTED_AT_MS: "",
      TELEMETRY_STEP_OUTCOMES: "",
      GITHUB_REPOSITORY_OWNER: "acme",
    });
    expect(stderr).toBe("jive telemetry: emitted 1 sample(s) for build (unknown) to acme\n");
    expect(e.Schema.decodeSync(Payload)(lines("jive.stdin").join(""))).toEqual({
      metrics: [
        {
          name: "ci.job.runs",
          unit: "1",
          samples: [
            {
              timestamp: expect.any(Number),
              value: 1,
              kind: "counter",
              attributes: { repository: "unknown", abstraction: "unknown", job: "build", outcome: "unknown", event: "other", ref_category: "other" },
            },
          ],
        },
      ],
    });
  });

  test("runs jive from npm where it isn't installed", async () => {
    const { lines, ran } = await run(DEPLOY, { bunx: "exit 0" });
    expect(ran).toEqual(["bunx"]);
    expect(lines("bunx.args")).toEqual(["@jive-sh/jive", ...SENT]);
  });

  test.each([
    { name: "one of its own", JIVE_ORGANIZATION: " Other-Org ", organization: "other-org" },
    { name: "a blank one", JIVE_ORGANIZATION: "  ", organization: "acme" },
  ])("sends to the organization JIVE_ORGANIZATION names: $name", async ({ JIVE_ORGANIZATION, organization }) => {
    const { lines } = await run({ ...DEPLOY, JIVE_ORGANIZATION });
    expect(lines("jive.args").slice(0, 2)).toEqual(["org", organization]);
  });

  test("gives jive what it needs of the job's environment, and none of its secrets", async () => {
    const needed = {
      ...OIDC,
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "acme/widget",
      GITHUB_REPOSITORY_OWNER: "acme",
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_NAME: "push",
      RUNNER_TEMP: "/tmp/runner",
      JIVE_HOME: "/tmp/jive-home",
      HTTPS_PROXY: "http://proxy.example",
      BUN_INSTALL: "/tmp/bun",
    };
    const { lines } = await run({
      ...DEPLOY,
      ...needed,
      CI: "false",
      NPM_TOKEN: "npm-secret",
      CLOUDFLARE_API_TOKEN: "cloudflare-secret",
      GITHUB_TOKEN: "github-secret",
      SECRETS_JSON: "{}",
      GITHUB_ENV: "/tmp/env",
      npm_token: "npm-secret",
    });
    const passed = lines("jive.env")
      .filter((line) => !/^(PATH|HOME|PWD|OLDPWD|SHLVL|_)=/.test(line))
      .sort();
    expect(passed).toEqual([...Object.entries({ ...needed, CI: "true" })].map(([name, value]) => `${name}=${value}`).sort());
  });
});

describe("nothing is sent, and the job goes on", () => {
  test("from a job that isn't one of the three", async () => {
    expect(await outcome({ ...DEPLOY, TELEMETRY_JOB: "prepare" })).toEqual(skipped('(unsupported job "prepare")'));
    expect(await outcome({})).toEqual(skipped('(unsupported job "")'));
    expect(await outcome({ ...DEPLOY, TELEMETRY_JOB: `x ${OIDC.ACTIONS_ID_TOKEN_REQUEST_TOKEN} ${OIDC.ACTIONS_ID_TOKEN_REQUEST_URL}` })).toEqual(
      skipped('(unsupported job "x [redacted] [redacted]")'),
    );
  });

  test("from a job GitHub gives no token, as on a fork's pull request", async () => {
    const without = skipped("for deploy (GitHub OIDC token endpoint is unavailable for this job)");
    expect(await outcome({ ...DEPLOY, ACTIONS_ID_TOKEN_REQUEST_URL: "" })).toEqual(without);
    expect(await outcome({ ...DEPLOY, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "  " })).toEqual(without);
    const { ACTIONS_ID_TOKEN_REQUEST_TOKEN, ...noToken } = DEPLOY;
    expect(await outcome(noToken)).toEqual(without);
    expect(ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBe(OIDC.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  });

  test("for an owner no organization can be called", async () => {
    const none = skipped("for deploy (could not derive a valid Jive organization name)");
    expect(await outcome({ ...DEPLOY, GITHUB_REPOSITORY_OWNER: "" })).toEqual(none);
    expect(await outcome({ ...DEPLOY, JIVE_ORGANIZATION: "acme/other" })).toEqual(none);
  });

  test("when jive refuses, with what it says and no token in it", async () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvIn0.c2lnbmF0dXJl";
    const says = `printf 'no grant\\n  for %s %s, Bearer abc.def and %s\\n' '${OIDC.ACTIONS_ID_TOKEN_REQUEST_TOKEN}' '${OIDC.ACTIONS_ID_TOKEN_REQUEST_URL}' '${jwt}' >&2; exit 1`;
    expect(await outcome(DEPLOY, { jive: says })).toEqual(
      skipped("for deploy (no grant for [redacted] [redacted], Bearer [redacted] and [redacted-jwt])", ["jive"]),
    );
    expect(await outcome(DEPLOY, { jive: "exit 3" })).toEqual(skipped("for deploy (CLI exited with status 3)", ["jive"]));
    expect(await outcome(DEPLOY, { jive: `printf '%0400d' 0 >&2; exit 1` })).toEqual(skipped(`for deploy (${"0".repeat(300)})`, ["jive"]));
  });

  test("when there is no jive to run at all", async () => {
    const { stderr, ...rest } = await outcome(DEPLOY, {});
    expect(rest).toEqual({ stdout: "", exitCode: 0, ran: [] });
    expect(stderr).toMatch(/^jive telemetry: skipped for deploy \(.*bunx.*\)\n$/);
  });
});
