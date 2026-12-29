import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { JIVE_API, Jive, decodeRequiredSecrets, githubEnvEntry, jiveLayer, resolveSecrets, splitRequiredSecrets, type JiveAnswer } from "./setup-secrets";

setDefaultTimeout(30_000);

const SCRIPT = resolve(import.meta.dir, "setup-secrets.ts");
/** Gitignored (`.scratch/` in jive's .gitignore); emptied after the run. */
const SCRATCH = resolve(import.meta.dir, ".scratch");

/** A Jive that answers from `issued` and refuses the rest, recording what it was asked. */
function fakeJive(issued: Record<string, string>) {
  const asked: Array<ReadonlyArray<string>> = [];
  const layer = e.Layer.succeed(Jive, {
    *variablesFor(variables) {
      asked.push(variables);
      return {
        issued: e.Record.filter(issued, (_, variable) => variables.includes(variable)),
        refused: variables.filter((variable) => !e.Record.has(issued, variable)).map((variable) => ({ variable, reason: `no ${variable} here` })),
      } satisfies JiveAnswer;
    },
  });
  return { asked, layer };
}

describe("splitRequiredSecrets", () => {
  test("takes what the repository sets, and lists the rest, an empty value among them", () => {
    expect(splitRequiredSecrets({ required: ["A", "NPM_TOKEN", "B"], secrets: { A: "a", B: "", OTHER: "x" } })).toEqual({
      fromRepository: { A: "a" },
      missing: ["NPM_TOKEN", "B"],
    });
  });

  test("a name every object has is set only when the repository sets it", () => {
    expect(splitRequiredSecrets({ required: ["toString"], secrets: {} })).toEqual({ fromRepository: {}, missing: ["toString"] });
  });
});

describe("githubEnvEntry", () => {
  test("writes the multiline form, so a newline in a value can't set another variable", () => {
    expect(e.Effect.runSync(githubEnvEntry({ name: "NPM_TOKEN", value: "line\nEVIL=1", delimiter: "D1" }))).toBe("NPM_TOKEN<<D1\nline\nEVIL=1\nD1\n");
    expect(e.Effect.runSync(e.Effect.flip(githubEnvEntry({ name: "X", value: "a D1 b", delimiter: "D1" })))).toContain("delimiter");
  });
});

describe("resolveSecrets", () => {
  const run = (input: Parameters<typeof resolveSecrets>[0], layer: e.Layer.Layer<Jive>) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(() => resolveSecrets(input)),
        e.Effect.provide(layer),
      ),
    );

  test("a deploy job asks Jive only for what the repository doesn't set", async () => {
    const jive = fakeJive({ NPM_TOKEN: "from-jive" });
    expect(await run({ phase: "deploy", required: ["NPM_TOKEN", "OWN"], secrets: { OWN: "own" } }, jive.layer)).toEqual({
      variables: { OWN: "own", NPM_TOKEN: "from-jive" },
      fromRepository: ["OWN"],
      fromJive: ["NPM_TOKEN"],
      unset: [],
    });
    expect(jive.asked).toEqual([["NPM_TOKEN"]]);
  });

  test("a repository's own secret wins, and Jive isn't asked when nothing is missing", async () => {
    const jive = fakeJive({ NPM_TOKEN: "from-jive" });
    expect((await run({ phase: "deploy", required: ["NPM_TOKEN"], secrets: { NPM_TOKEN: "own" } }, jive.layer)).variables).toEqual({ NPM_TOKEN: "own" });
    expect(jive.asked).toEqual([]);
  });

  test("a deploy job reports what Jive refused, with Jive's reason", async () => {
    const jive = fakeJive({});
    expect((await run({ phase: "deploy", required: ["CLOUDFLARE_API_TOKEN"], secrets: {} }, jive.layer)).unset).toEqual([
      { variable: "CLOUDFLARE_API_TOKEN", reason: "no CLOUDFLARE_API_TOKEN here" },
    ]);
  });

  test("a build job never asks Jive, and says the deploy job will", async () => {
    const jive = fakeJive({ NPM_TOKEN: "from-jive" });
    expect(await run({ phase: "build", required: ["NPM_TOKEN"], secrets: {} }, jive.layer)).toEqual({
      variables: {},
      fromRepository: [],
      fromJive: [],
      unset: [{ variable: "NPM_TOKEN", reason: "the repository doesn't set it; the deploy job asks Jive for it" }],
    });
    expect(jive.asked).toEqual([]);
  });
});

describe("jiveLayer, against a fake GitHub ID token service and a fake Jive", () => {
  const seen = {
    maybeAudiences: e.Array.empty<e.Option.Option<string>>(),
    maybeIdTokenAuthorizations: e.Array.empty<e.Option.Option<string>>(),
    maybeSignInBearers: e.Array.empty<e.Option.Option<string>>(),
    issueArgs: e.Array.empty<unknown>(),
  };
  const Call = e.Schema.Struct({ path: e.Schema.String, args: e.Schema.Unknown });
  const authorizationOf = (request: Request) => e.Option.fromNullOr(request.headers.get("authorization"));
  let signInAnswer: unknown = { status: "signedIn", sessionToken: "jive_session" };
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/id-token") {
          seen.maybeAudiences.push(e.Option.fromNullOr(url.searchParams.get("audience")));
          seen.maybeIdTokenAuthorizations.push(authorizationOf(request));
          return Response.json({ value: "github-id-token" });
        }
        if (url.pathname === "/api/action") {
          const body = e.Schema.decodeUnknownSync(Call)(await request.json());
          if (body.path === "pipelineSessions:signIn") {
            seen.maybeSignInBearers.push(authorizationOf(request));
            return Response.json({ status: "success", value: signInAnswer });
          }
          if (body.path === "connectorCredentials:issue") {
            seen.issueArgs.push(body.args);
            return Response.json({
              status: "success",
              value: { issued: { NPM_TOKEN: "npm-from-jive" }, refused: [{ variable: "OTHER", reason: "no connector" }] },
            });
          }
        }
        return new Response("not found", { status: 404 });
      },
    });
  });
  afterAll(() => server.stop(true));

  const ask = (
    variables: ReadonlyArray<string>,
    maybeIdTokenRequest = e.Option.some({ url: `${server.url.origin}/id-token?api-version=2.0`, token: "request-token" }),
  ) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const jive = yield* Jive;
          return yield* jive.variablesFor(variables);
        }),
        e.Effect.provide(e.pipe(jiveLayer({ serverUrl: server.url.origin, maybeIdTokenRequest }), e.Layer.provide(FetchHttpClient.layer))),
      ),
    );

  test("signs in with an ID token for Jive's API, then asks for the variables with the session", async () => {
    signInAnswer = { status: "signedIn", sessionToken: "jive_session" };
    expect(await ask(["NPM_TOKEN", "OTHER"])).toEqual({ issued: { NPM_TOKEN: "npm-from-jive" }, refused: [{ variable: "OTHER", reason: "no connector" }] });
    expect(seen).toEqual({
      maybeAudiences: [e.Option.some(JIVE_API)],
      maybeIdTokenAuthorizations: [e.Option.some("bearer request-token")],
      maybeSignInBearers: [e.Option.some("Bearer github-id-token")],
      issueArgs: [{ sessionToken: "jive_session", variables: ["NPM_TOKEN", "OTHER"] }],
    });
  });

  test("a refused sign-in refuses every variable, with Jive's reason", async () => {
    signInAnswer = { status: "refused", reason: "a pull_request run may not sign in" };
    expect(await ask(["NPM_TOKEN"])).toEqual({
      issued: {},
      refused: [{ variable: "NPM_TOKEN", reason: "Jive refused to sign the job in: a pull_request run may not sign in" }],
    });
  });

  test("a job that can't request an ID token, or a Jive that can't be reached, refuses every variable, saying so", async () => {
    expect((await ask(["NPM_TOKEN"], e.Option.none())).refused).toEqual([{ variable: "NPM_TOKEN", reason: expect.stringContaining("lacks id-token: write") }]);
    const unreachable = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* Jive).variablesFor(["NPM_TOKEN"]);
        }),
        e.Effect.provide(
          e.pipe(
            jiveLayer({ serverUrl: "http://127.0.0.1:1", maybeIdTokenRequest: e.Option.some({ url: `${server.url.origin}/id-token`, token: "t" }) }),
            e.Layer.provide(FetchHttpClient.layer),
          ),
        ),
      ),
    );
    expect(unreachable).toEqual({
      issued: {},
      refused: [{ variable: "NPM_TOKEN", reason: expect.stringContaining("pipelineSessions:signIn could not be reached") }],
    });
  });
});

describe("the action, as the pipeline runs it", () => {
  beforeAll(() => mkdirSync(SCRATCH, { recursive: true }));
  afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

  async function runAction(input: { readonly phase: string; readonly secrets: Record<string, string>; readonly required: ReadonlyArray<string> }) {
    const directory = join(SCRATCH, crypto.randomUUID());
    mkdirSync(directory);
    writeFileSync(join(directory, "package.json"), JSON.stringify({ jive: { cicd: { requiredSecrets: input.required } } }));
    const githubEnv = join(directory, "github-env");
    writeFileSync(githubEnv, "");
    const environment = e.Record.filter(
      e.Record.getSomes(e.Record.map(process.env, e.Option.fromUndefinedOr)),
      (_, name) => !name.startsWith("ACTIONS_ID_TOKEN_"),
    );
    const child = Bun.spawn(["bun", SCRIPT], {
      cwd: directory,
      env: { ...environment, SECRETS_JSON: JSON.stringify(input.secrets), PHASE: input.phase, GITHUB_ENV: githubEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exitCode, githubEnv: readFileSync(githubEnv, "utf8") };
  }

  test("a build job writes the repository's secrets, masks every secret, and passes with the rest left to the deploy job", async () => {
    const result = await runAction({ phase: "build", secrets: { OWN: "own-value", UNLISTED: "unlisted-value" }, required: ["OWN", "NPM_TOKEN"] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("::add-mask::own-value\n");
    expect(result.stdout).toContain("::add-mask::unlisted-value\n");
    expect(result.githubEnv).toMatch(/^OWN<<JIVE_SECRET_[0-9a-f]{32}\nown-value\nJIVE_SECRET_[0-9a-f]{32}\n$/);
    expect(result.stderr).toContain("NPM_TOKEN is not set: the repository doesn't set it; the deploy job asks Jive for it");
  });

  test("a deploy job that can't ask Jive fails, naming what is missing and why", async () => {
    const result = await runAction({ phase: "deploy", secrets: {}, required: ["NPM_TOKEN"] });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("NPM_TOKEN is not set: the job can't request a GitHub Actions ID token (it lacks id-token: write), so it can't ask Jive");
    expect(result.stderr).toContain("the deploy job is missing NPM_TOKEN");
    expect(result.githubEnv).toBe("");
  });

  /** The script in a folder with package.json as `manifest`, asking the test's own server wherever it asks api.jive.sh. */
  async function runAsGiven(input: {
    readonly manifest: string;
    readonly environment: Readonly<Record<string, string>>;
    readonly server: (request: Request) => Promise<Response>;
  }) {
    const directory = join(SCRATCH, crypto.randomUUID());
    mkdirSync(directory);
    writeFileSync(join(directory, "package.json"), input.manifest);
    const githubEnv = join(directory, "github-env");
    writeFileSync(githubEnv, "BEFORE=1\n");
    const jive = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: input.server });
    const { PATH = "", HOME = "" } = process.env;
    const child = Bun.spawn(["bun", "--preload", join(import.meta.dir, "stand-in.ts"), SCRIPT], {
      cwd: directory,
      env: { PATH, HOME, GITHUB_ENV: githubEnv, STAND_IN_FOR_JIVE: jive.url.origin, ...input.environment },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    await jive.stop(true);
    return { stdout, stderr, exitCode, githubEnv: readFileSync(githubEnv, "utf8") };
  }
  const requiring = (...required: ReadonlyArray<string>) => JSON.stringify({ jive: { cicd: { requiredSecrets: required } } });
  const nobodyAsks = async (request: Request) => {
    throw new Error(`asked ${request.url}`);
  };

  test("a deploy job gets what the repository doesn't set from Jive, each token and value masked before anything else is printed", async () => {
    const asked = e.Array.empty<unknown>();
    const answers: Readonly<Record<string, unknown>> = {
      "pipelineSessions:signIn": { status: "signedIn", sessionToken: "jive-session" },
      "connectorCredentials:issue": { issued: { NPM_TOKEN: "npm-from-jive" }, refused: [] },
    };
    const Call = e.Schema.fromJsonString(e.Schema.Struct({ path: e.Schema.String, args: e.Schema.Unknown, format: e.Schema.String }));
    const result = await runAsGiven({
      manifest: requiring("OWN", "NPM_TOKEN"),
      environment: {
        PHASE: "deploy",
        SECRETS_JSON: JSON.stringify({ OWN: "own-value" }),
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://api.jive.sh/github?api-version=2.0",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      },
      server: async (request) => {
        const { pathname, search } = new URL(request.url);
        const authorization = [...request.headers].filter(([name]) => name === "authorization").map(([, value]) => value);
        if (pathname === "/github") {
          asked.push({ pathname, search, authorization });
          return Response.json({ value: "github-id-token" });
        }
        const call = e.Schema.decodeSync(Call)(await request.text());
        asked.push({ pathname, authorization, ...call });
        return Response.json({ status: "success", value: answers[call.path] });
      },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(asked).toEqual([
      { pathname: "/github", search: `?api-version=2.0&audience=${encodeURIComponent(JIVE_API)}`, authorization: ["bearer request-token"] },
      { pathname: "/api/action", authorization: ["Bearer github-id-token"], path: "pipelineSessions:signIn", args: {}, format: "json" },
      {
        pathname: "/api/action",
        authorization: [],
        path: "connectorCredentials:issue",
        args: { sessionToken: "jive-session", variables: ["NPM_TOKEN"] },
        format: "json",
      },
    ]);
    expect(result.stdout).toBe(["own-value", "github-id-token", "jive-session", "npm-from-jive"].map((value) => `::add-mask::${value}\n`).join(""));
    expect(result.githubEnv).toMatch(/^BEFORE=1\nOWN<<(JIVE_SECRET_[0-9a-f]{32})\nown-value\n\1\nNPM_TOKEN<<\1\nnpm-from-jive\n\1\n$/);
    expect(result.stderr).toBe(
      [
        "package.json's jive.cicd.requiredSecrets: OWN, NPM_TOKEN; this is the deploy job",
        "From the repository's secrets: OWN",
        "From Jive (https://api.jive.sh): NPM_TOKEN",
        "",
      ].join("\n"),
    );
  });

  test("a value of several lines is one mask, from the repository and from Jive, and none of its lines is printed", async () => {
    const answers: Readonly<Record<string, unknown>> = {
      "pipelineSessions:signIn": { status: "signedIn", sessionToken: "jive-session" },
      "connectorCredentials:issue": { issued: { CERTIFICATE: "first of Jive's\r\nsecond of Jive's" }, refused: [] },
    };
    const Call = e.Schema.fromJsonString(e.Schema.Struct({ path: e.Schema.String }));
    const result = await runAsGiven({
      manifest: requiring("KEY", "CERTIFICATE"),
      environment: {
        PHASE: "deploy",
        SECRETS_JSON: JSON.stringify({ KEY: "first line\nsecond line\n", PERCENT: "100%0A%25" }),
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://api.jive.sh/github",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      },
      server: async (request) =>
        new URL(request.url).pathname === "/github"
          ? Response.json({ value: "github-id-token" })
          : Response.json({ status: "success", value: answers[e.Schema.decodeSync(Call)(await request.text()).path] }),
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      "::add-mask::first line%0Asecond line%0A",
      "::add-mask::100%250A%2525",
      "::add-mask::github-id-token",
      "::add-mask::jive-session",
      "::add-mask::first of Jive's%0D%0Asecond of Jive's",
      "",
    ]);
    // The hooks get each value as it is.
    expect(result.githubEnv).toMatch(/\nKEY<<(\w+)\nfirst line\nsecond line\n\n\1\nCERTIFICATE<<\1\nfirst of Jive's\r\nsecond of Jive's\n\1\n$/);
  });

  test("a repository's secret that is null or empty counts as not set, and is no mask", async () => {
    const result = await runAsGiven({
      manifest: requiring("A", "B"),
      environment: { PHASE: "build", SECRETS_JSON: '{"A":null,"B":"","C":"c"}' },
      server: nobodyAsks,
    });
    expect(result).toEqual({
      exitCode: 0,
      stdout: "::add-mask::c\n",
      stderr: [
        "package.json's jive.cicd.requiredSecrets: A, B; this is the build job",
        "A is not set: the repository doesn't set it; the deploy job asks Jive for it",
        "B is not set: the repository doesn't set it; the deploy job asks Jive for it",
        "",
      ].join("\n"),
      githubEnv: "BEFORE=1\n",
    });
  });

  test("a job given no secrets at all passes when the package requires none", async () => {
    expect(await runAsGiven({ manifest: requiring(), environment: { PHASE: "deploy", SECRETS_JSON: "" }, server: nobodyAsks })).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "package.json's jive.cicd.requiredSecrets: none; this is the deploy job\n",
      githubEnv: "BEFORE=1\n",
    });
  });

  test.each([
    {
      name: "secrets that are no JSON",
      manifest: requiring(),
      environment: { PHASE: "build", SECRETS_JSON: "very-secret" },
      reason: "setup-secrets was given secrets that are not a JSON object of strings",
    },
    {
      name: "a secret that is no text",
      manifest: requiring(),
      environment: { PHASE: "build", SECRETS_JSON: '{"A":["very-secret"]}' },
      reason: "setup-secrets was given secrets that are not a JSON object of strings",
    },
    {
      name: "another phase",
      manifest: requiring(),
      environment: { PHASE: "audit", SECRETS_JSON: '{"A":"very-secret"}' },
      reason: "setup-secrets was given invalid inputs",
    },
    {
      name: "a package that lists no required secrets",
      manifest: "{}",
      environment: { PHASE: "deploy", SECRETS_JSON: "{}" },
      reason: "package.json has no jive.cicd.requiredSecrets list",
    },
    {
      name: "a package.json that is no JSON",
      manifest: "",
      environment: { PHASE: "deploy", SECRETS_JSON: "{}" },
      reason: "package.json has no jive.cicd.requiredSecrets list",
    },
  ])("fails on $name, and prints no secret", async ({ manifest, environment, reason }) => {
    const { exitCode, stdout, stderr, githubEnv } = await runAsGiven({ manifest, environment, server: nobodyAsks });
    expect({ exitCode, stdout, githubEnv }).toEqual({ exitCode: 1, stdout: "", githubEnv: "BEFORE=1\n" });
    expect(stderr).toContain(`✗ ${reason}`);
    expect(stderr).not.toContain("very-secret");
  });

  test("a package with every secret set passes either job without asking Jive", async () => {
    const result = await runAction({ phase: "deploy", secrets: { NPM_TOKEN: "own" }, required: ["NPM_TOKEN"] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain("From the repository's secrets: NPM_TOKEN");
  });

  test("plan mode uses explicit REQUIRED_SECRETS without requiring jive.cicd.requiredSecrets in package.json", async () => {
    const result = await runAsGiven({
      manifest: JSON.stringify({ name: "migrated-package" }),
      environment: {
        PHASE: "build",
        SECRETS_JSON: JSON.stringify({ OWN: "own-value", EXTRA: "extra-value" }),
        REQUIRED_SECRETS: JSON.stringify(["OWN", "NPM_TOKEN"]),
      },
      server: nobodyAsks,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("::add-mask::own-value\n::add-mask::extra-value\n");
    expect(result.githubEnv).toMatch(/^BEFORE=1\nOWN<<(JIVE_SECRET_[0-9a-f]{32})\nown-value\n\1\n$/);
    expect(result.stderr).toBe(
      [
        "task requiredSecrets: OWN, NPM_TOKEN; this is the build job",
        "From the repository's secrets: OWN",
        "NPM_TOKEN is not set: the repository doesn't set it; the deploy job asks Jive for it",
        "",
      ].join("\n"),
    );
  });

  test("plan mode with empty REQUIRED_SECRETS succeeds in deploy without reading package.json or calling Jive", async () => {
    const result = await runAsGiven({
      manifest: "{}",
      environment: {
        PHASE: "deploy",
        SECRETS_JSON: "",
        REQUIRED_SECRETS: "[]",
      },
      server: nobodyAsks,
    });
    expect(result).toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "task requiredSecrets: none; this is the deploy job\n",
      githubEnv: "BEFORE=1\n",
    });
  });

  test("plan mode deploy fetches missing secrets from Jive and names the task list on refusal", async () => {
    const answers: Readonly<Record<string, unknown>> = {
      "pipelineSessions:signIn": { status: "signedIn", sessionToken: "jive-session" },
      "connectorCredentials:issue": { issued: { NPM_TOKEN: "npm-from-jive" }, refused: [] },
    };
    const Call = e.Schema.fromJsonString(e.Schema.Struct({ path: e.Schema.String }));
    const fetched = await runAsGiven({
      manifest: "{}",
      environment: {
        PHASE: "deploy",
        SECRETS_JSON: "{}",
        REQUIRED_SECRETS: JSON.stringify(["NPM_TOKEN"]),
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://api.jive.sh/github",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      },
      server: async (request) =>
        new URL(request.url).pathname === "/github"
          ? Response.json({ value: "github-id-token" })
          : Response.json({ status: "success", value: answers[e.Schema.decodeSync(Call)(await request.text()).path] }),
    });
    expect(fetched.exitCode, fetched.stderr).toBe(0);
    expect(fetched.stderr).toContain("task requiredSecrets: NPM_TOKEN; this is the deploy job");
    expect(fetched.stderr).toContain("From Jive (https://api.jive.sh): NPM_TOKEN");

    const missing = await runAsGiven({
      manifest: "{}",
      environment: {
        PHASE: "deploy",
        SECRETS_JSON: "{}",
        REQUIRED_SECRETS: JSON.stringify(["NPM_TOKEN"]),
      },
      server: nobodyAsks,
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("✗ the deploy job is missing NPM_TOKEN, which the task's requiredSecrets lists");
  });

  test("empty REQUIRED_SECRETS string falls back to legacy package.json jive.cicd.requiredSecrets", async () => {
    const result = await runAsGiven({
      manifest: requiring("OWN"),
      environment: {
        PHASE: "deploy",
        SECRETS_JSON: JSON.stringify({ OWN: "own-value" }),
        REQUIRED_SECRETS: "",
      },
      server: nobodyAsks,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain("package.json's jive.cicd.requiredSecrets: OWN; this is the deploy job");
  });

  test("rejects invalid REQUIRED_SECRETS without printing any secret", async () => {
    for (const invalid of ["not-json", "{}", "[123]", '[""]']) {
      const result = await runAsGiven({
        manifest: "{}",
        environment: {
          PHASE: "build",
          SECRETS_JSON: JSON.stringify({ SECRET: "very-secret" }),
          REQUIRED_SECRETS: invalid,
        },
        server: nobodyAsks,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("✗ setup-secrets was given an invalid required-secrets list:");
      expect(result.stderr).not.toContain("very-secret");
    }
  });
});

describe("decodeRequiredSecrets", () => {
  test("accepts arrays of non-empty strings and rejects anything else", () => {
    expect(e.Effect.runSync(e.Effect.result(decodeRequiredSecrets('  ["NPM_TOKEN", "CLOUDFLARE_API_TOKEN"]\n')))).toEqual(
      e.Result.succeed(["NPM_TOKEN", "CLOUDFLARE_API_TOKEN"]),
    );
    expect(e.Effect.runSync(e.Effect.result(decodeRequiredSecrets("[]")))).toEqual(e.Result.succeed([]));
    expect(e.Result.isFailure(e.Effect.runSync(e.Effect.result(decodeRequiredSecrets('[""]'))))).toBe(true);
    expect(e.Result.isFailure(e.Effect.runSync(e.Effect.result(decodeRequiredSecrets("null"))))).toBe(true);
  });
});
