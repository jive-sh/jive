import * as e from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { appendFileSync, readFileSync } from "node:fs";

/**
 * Puts required secrets into the job's environment (`GITHUB_ENV`), for its build, assemble, and deploy hooks.
 * In plan mode, the task's `requiredSecrets` list is supplied directly via `REQUIRED_SECRETS`; in legacy mode,
 * it falls back to reading `jive.cicd.requiredSecrets` from `package.json`. Each secret comes from the
 * repository's own secrets when it sets one. In the deploy job, every one the repository doesn't set is asked
 * of Jive: the job signs in to @jive-sh/server with its GitHub Actions ID token and Jive hands it each one a
 * connector of its organization provides and the job may hold (`NPM_TOKEN`, from the organization's npm
 * connection), deciding from the token's claims, never from the repository. A deploy still missing one fails,
 * naming Jive's reason; a build job, which never asks Jive, only says which ones the deploy job will ask for.
 */

/** Where the job asks, and the audience its ID token names: Jive's API. */
export const JIVE_API = "https://api.jive.sh";

export type Phase = "build" | "deploy";

/** Jive's answer for the variables a deploy job asked for. */
export interface JiveAnswer {
  readonly issued: Readonly<Record<string, string>>;
  readonly refused: ReadonlyArray<{ readonly variable: string; readonly reason: string }>;
}

/** The required secrets the repository sets, with their values, and the ones it doesn't. */
export function splitRequiredSecrets(input: { readonly required: ReadonlyArray<string>; readonly secrets: Readonly<Record<string, string>> }): {
  readonly fromRepository: Readonly<Record<string, string>>;
  readonly missing: ReadonlyArray<string>;
} {
  const fromRepository = e.Record.filter(input.secrets, (value, name) => value !== "" && input.required.includes(name));
  return {
    // In the order the package lists them, which is the order they are written in.
    fromRepository: Object.fromEntries(
      e.Array.getSomes(input.required.map((name) => e.Option.map(e.Record.get(fromRepository, name), (value) => [name, value] as const))),
    ),
    missing: input.required.filter((name) => !e.Record.has(fromRepository, name)),
  };
}

/**
 * `GITHUB_ENV` lines setting `name` to `value`, in GitHub's multiline form so a value holding a newline can't set a
 * second variable (https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#multiline-strings).
 * Fails for a value holding the delimiter, which would end it early.
 */
export function githubEnvEntry(input: { readonly name: string; readonly value: string; readonly delimiter: string }): e.Effect.Effect<string, string> {
  return input.value.includes(input.delimiter)
    ? e.Effect.fail(`the value of ${input.name} contains the GITHUB_ENV delimiter`)
    : e.Effect.succeed(`${input.name}<<${input.delimiter}\n${input.value}\n${input.delimiter}\n`);
}

/**
 * Has GitHub hide `value` in the job's log. A command ends with its line, so a line break in the value is written as %0A,
 * as GitHub's own toolkit does; GitHub then hides the whole value and each line of it. Printed as it is, a value's second
 * line would be in the log.
 */
const mask = (value: string): e.Effect.Effect<void> =>
  e.Effect.sync(() => {
    process.stdout.write(`::add-mask::${value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}\n`);
  });

/** The deploy job's way to Jive: sign in with the job's ID token, then ask for variables. */
export interface IJive {
  /** Never fails: every variable Jive doesn't hand over comes back refused, with why (a network failure included). */
  variablesFor(variables: ReadonlyArray<string>): e.Effect.fn.Return<JiveAnswer>;
}
export class Jive extends e.Context.Service<Jive, IJive>()("Jive") {}

const ConvexAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.Unknown }),
  e.Schema.Struct({ status: e.Schema.Literal("error"), errorMessage: e.Schema.String }),
]);
const SignInAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("signedIn"), sessionToken: e.Schema.String }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
]);
const IssueAnswer = e.Schema.Struct({
  issued: e.Schema.Record(e.Schema.String, e.Schema.String),
  refused: e.Schema.Array(e.Schema.Struct({ variable: e.Schema.String, reason: e.Schema.String })),
});
const IdTokenAnswer = e.Schema.Struct({ value: e.Schema.String });

const formatSchemaError = e.SchemaIssue.makeFormatterDefault();

/** One Convex function over its HTTP API (`POST /api/action`), its value decoded, or why not. */
const callAction = <A>(input: {
  readonly serverUrl: string;
  readonly path: string;
  readonly args: Record<string, unknown>;
  readonly maybeBearer: e.Option.Option<string>;
  readonly answer: e.Schema.Codec<A, unknown>;
}) =>
  e.Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const request = e.pipe(
      HttpClientRequest.post(`${input.serverUrl}/api/action`),
      HttpClientRequest.bodyJsonUnsafe({ path: input.path, args: input.args, format: "json" }),
      e.Option.isSome(input.maybeBearer) ? HttpClientRequest.bearerToken(input.maybeBearer.value) : e.identity,
    );
    const response = yield* e.pipe(
      client.execute(request),
      e.Effect.mapError((error) => `${input.path} could not be reached: ${error.message}`),
    );
    const answer = yield* e.pipe(
      response.json,
      e.Effect.mapError((error) => `${input.path} answered ${response.status} without JSON: ${error.message}`),
      e.Effect.flatMap(
        e.flow(
          e.Schema.decodeUnknownEffect(ConvexAnswer),
          e.Effect.mapError((error) => `${input.path} answered ${response.status}: ${formatSchemaError(error.issue)}`),
        ),
      ),
    );
    if (answer.status === "error") return yield* e.Effect.fail(`${input.path} failed: ${answer.errorMessage}`);
    return yield* e.pipe(
      e.Schema.decodeUnknownEffect(input.answer)(answer.value),
      e.Effect.mapError((error) => `${input.path} answered something else: ${formatSchemaError(error.issue)}`),
    );
  });

/**
 * Jive at `serverUrl`, reached with the job's GitHub Actions ID token. GitHub gives a job the means to request one
 * (`ACTIONS_ID_TOKEN_REQUEST_URL` and `_TOKEN`) only when it has `id-token: write`, as the shared pipeline's deploy
 * job does; without them every variable is refused, saying so.
 */
export const jiveLayer = (input: {
  readonly serverUrl: string;
  readonly maybeIdTokenRequest: e.Option.Option<{ readonly url: string; readonly token: string }>;
}) =>
  e.Layer.effect(
    Jive,
    e.Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const requestIdToken = (request: { readonly url: string; readonly token: string }) =>
        e.Effect.gen(function* () {
          const url = new URL(request.url);
          url.searchParams.set("audience", JIVE_API);
          const response = yield* e.pipe(
            client.execute(e.pipe(HttpClientRequest.get(url), HttpClientRequest.setHeader("authorization", `bearer ${request.token}`))),
            e.Effect.mapError((error) => `GitHub's ID token service could not be reached: ${error.message}`),
          );
          const answer = yield* e.pipe(
            response.json,
            e.Effect.mapError(() => `GitHub's ID token service answered ${response.status} without JSON`),
            e.Effect.flatMap(
              e.flow(
                e.Schema.decodeUnknownEffect(IdTokenAnswer),
                e.Effect.mapError(() => `GitHub's ID token service answered ${response.status} without a token`),
              ),
            ),
          );
          return answer.value;
        });
      const ask = (variables: ReadonlyArray<string>) =>
        e.pipe(
          e.Effect.gen(function* () {
            if (e.Option.isNone(input.maybeIdTokenRequest)) {
              return yield* e.Effect.fail("the job can't request a GitHub Actions ID token (it lacks id-token: write), so it can't ask Jive");
            }
            const idToken = yield* requestIdToken(input.maybeIdTokenRequest.value);
            yield* mask(idToken);
            const signedIn = yield* callAction({
              serverUrl: input.serverUrl,
              path: "pipelineSessions:signIn",
              args: {},
              maybeBearer: e.Option.some(idToken),
              answer: SignInAnswer,
            });
            if (signedIn.status === "refused") return yield* e.Effect.fail(`Jive refused to sign the job in: ${signedIn.reason}`);
            yield* mask(signedIn.sessionToken);
            return yield* callAction({
              serverUrl: input.serverUrl,
              path: "connectorCredentials:issue",
              args: { sessionToken: signedIn.sessionToken, variables },
              maybeBearer: e.Option.none(),
              answer: IssueAnswer,
            });
          }),
          e.Effect.catch((reason: string) => e.Effect.succeed<JiveAnswer>({ issued: {}, refused: variables.map((variable) => ({ variable, reason })) })),
          e.Effect.provideService(HttpClient.HttpClient, client),
        );
      return {
        *variablesFor(variables) {
          return yield* ask(variables);
        },
      };
    }),
  );

/** What the action resolved: each required secret's source, and the ones it could not set with why. */
export interface ResolvedSecrets {
  readonly variables: Readonly<Record<string, string>>;
  readonly fromRepository: ReadonlyArray<string>;
  readonly fromJive: ReadonlyArray<string>;
  readonly unset: ReadonlyArray<{ readonly variable: string; readonly reason: string }>;
}

/** Each required secret from the repository, then, in the deploy job, the rest from Jive. Masks each value from Jive as it arrives. */
export function* resolveSecrets(input: {
  readonly phase: Phase;
  readonly required: ReadonlyArray<string>;
  readonly secrets: Readonly<Record<string, string>>;
}): e.Effect.fn.Return<ResolvedSecrets, never, Jive> {
  const { fromRepository, missing } = splitRequiredSecrets(input);
  if (missing.length === 0) return { variables: fromRepository, fromRepository: Object.keys(fromRepository), fromJive: [], unset: [] };
  if (input.phase === "build") {
    const reason = "the repository doesn't set it; the deploy job asks Jive for it";
    return { variables: fromRepository, fromRepository: Object.keys(fromRepository), fromJive: [], unset: missing.map((variable) => ({ variable, reason })) };
  }
  const jive = yield* Jive;
  const answer = yield* jive.variablesFor(missing);
  const fromJive = e.Array.getSomes(missing.map((variable) => e.Option.map(e.Record.get(answer.issued, variable), (value) => [variable, value] as const)));
  for (const [, value] of fromJive) yield* mask(value);
  const unset = missing
    .filter((variable) => !e.Record.has(answer.issued, variable))
    .map((variable) => {
      const maybeRefusal = e.Array.findFirst(answer.refused, (candidate) => candidate.variable === variable);
      return { variable, reason: e.Option.match(maybeRefusal, { onNone: () => "Jive answered nothing for it", onSome: ({ reason }) => reason }) };
    });
  return {
    variables: { ...fromRepository, ...Object.fromEntries(fromJive) },
    fromRepository: Object.keys(fromRepository),
    fromJive: fromJive.map(([variable]) => variable),
    unset,
  };
}

const RequiredSecretsInput = e.Schema.fromJsonString(e.Schema.Array(e.Schema.NonEmptyString));

/** Decodes an explicit `REQUIRED_SECRETS` JSON array passed for a plan task. */
export function decodeRequiredSecrets(raw: string): e.Effect.Effect<ReadonlyArray<string>, string> {
  return e.pipe(
    e.Schema.decodeUnknownEffect(RequiredSecretsInput)(raw.trim()),
    e.Effect.mapError((error) => `setup-secrets was given an invalid required-secrets list: ${formatSchemaError(error.issue)}`),
  );
}

const ActionInputs = e.Schema.Struct({
  SECRETS_JSON: e.Schema.String,
  PHASE: e.Schema.Literals(["build", "deploy"]),
  GITHUB_ENV: e.Schema.NonEmptyString,
  REQUIRED_SECRETS: e.Schema.OptionFromOptionalKey(e.Schema.String),
  ACTIONS_ID_TOKEN_REQUEST_URL: e.Schema.OptionFromOptionalKey(e.Schema.String),
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: e.Schema.OptionFromOptionalKey(e.Schema.String),
});
const Secrets = e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.OptionFromNullOr(e.Schema.String)));
const PackageJson = e.Schema.fromJsonString(
  e.Schema.Struct({
    jive: e.Schema.Struct({ cicd: e.Schema.Struct({ requiredSecrets: e.Schema.Array(e.Schema.String) }) }),
  }),
);

function* loadRequiredSecrets(
  maybeRequiredSecrets: e.Option.Option<string>,
): e.Effect.fn.Return<{ readonly source: "task" | "manifest"; readonly required: ReadonlyArray<string> }, string> {
  const maybeProvided = e.Option.filter(maybeRequiredSecrets, (raw) => raw.trim() !== "");
  if (e.Option.isSome(maybeProvided)) {
    const required = yield* decodeRequiredSecrets(maybeProvided.value);
    return { source: "task", required };
  }
  const manifest = yield* e.pipe(
    e.Effect.try({ try: () => readFileSync("package.json", "utf8"), catch: () => "setup-secrets found no package.json in the job's working directory" }),
    e.Effect.flatMap((text) =>
      e.pipe(
        e.Schema.decodeUnknownEffect(PackageJson)(text),
        e.Effect.mapError((error) => `package.json has no jive.cicd.requiredSecrets list: ${formatSchemaError(error.issue)}`),
      ),
    ),
  );
  return { source: "manifest", required: manifest.jive.cicd.requiredSecrets };
}

function* main(): e.Effect.fn.Return<void, string> {
  const inputs = yield* e.pipe(
    e.Schema.decodeUnknownEffect(ActionInputs)(process.env),
    e.Effect.mapError((error) => `setup-secrets was given invalid inputs: ${formatSchemaError(error.issue)}`),
  );
  const rawSecrets = yield* e.pipe(
    e.Schema.decodeUnknownEffect(Secrets)(inputs.SECRETS_JSON === "" ? "{}" : inputs.SECRETS_JSON),
    e.Effect.mapError(() => "setup-secrets was given secrets that are not a JSON object of strings"),
  );
  // Mask each value, never the JSON blob itself: GitHub masks every line of a multi-line value separately, so
  // masking the blob made a lone "{" a secret and silently dropped any job output containing one.
  const secrets = e.Record.filter(e.Record.getSomes(rawSecrets), (value) => value !== "");
  for (const value of Object.values(secrets)) yield* mask(value);

  const { source, required } = yield* loadRequiredSecrets(inputs.REQUIRED_SECRETS);
  const label = source === "task" ? "task requiredSecrets" : "package.json's jive.cicd.requiredSecrets";
  yield* e.Effect.log(`${label}: ${required.length > 0 ? required.join(", ") : "none"}; this is the ${inputs.PHASE} job`);

  const maybeIdTokenRequest = e.Option.all({ url: inputs.ACTIONS_ID_TOKEN_REQUEST_URL, token: inputs.ACTIONS_ID_TOKEN_REQUEST_TOKEN });
  const resolved = yield* e.pipe(
    e.Effect.gen(() => resolveSecrets({ phase: inputs.PHASE, required, secrets })),
    e.Effect.provide(e.pipe(jiveLayer({ serverUrl: JIVE_API, maybeIdTokenRequest }), e.Layer.provide(FetchHttpClient.layer))),
  );
  const delimiter = `JIVE_SECRET_${crypto.randomUUID().replaceAll("-", "")}`;
  for (const [name, value] of Object.entries(resolved.variables)) {
    const entry = yield* githubEnvEntry({ name, value, delimiter });
    yield* e.Effect.try({ try: () => appendFileSync(inputs.GITHUB_ENV, entry), catch: (error) => `could not write ${name} to GITHUB_ENV: ${String(error)}` });
  }
  if (resolved.fromRepository.length > 0) yield* e.Effect.log(`From the repository's secrets: ${resolved.fromRepository.join(", ")}`);
  if (resolved.fromJive.length > 0) yield* e.Effect.log(`From Jive (${JIVE_API}): ${resolved.fromJive.join(", ")}`);
  for (const { variable, reason } of resolved.unset) yield* e.Effect.log(`${variable} is not set: ${reason}`);
  if (inputs.PHASE === "deploy" && resolved.unset.length > 0) {
    const sourceDescription = source === "task" ? "the task's requiredSecrets" : "package.json's jive.cicd.requiredSecrets";
    return yield* e.Effect.fail(`the deploy job is missing ${resolved.unset.map(({ variable }) => variable).join(", ")}, which ${sourceDescription} lists`);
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
