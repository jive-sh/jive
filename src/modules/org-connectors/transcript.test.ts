import { afterAll, beforeAll, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { jive } from "@/program";
import { convexCall, convexSuccess, fakeServers, type FakeRequest } from "@/test-servers";
import { OrgConnectorsImpl } from "./impl";

/**
 * What `jive org acme …` prints, exits with and sends, one snapshot per command line. The CLI, its parsing and its server
 * client are the real ones. The servers are fakes answering over HTTP with test user and job sessions.
 */

const deployment = "https://acme-org.convex.cloud";
const jobToken = "the-job-session";
const catalog = readFileSync(path.join(import.meta.dir, "transcript.catalog.json"), "utf8");

const cachedCatalog = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(DiscoveredCatalog))(catalog);

const scratch = mkdtempSync(path.join(tmpdir(), "jive-org-transcript-"));
beforeAll(() => {
  writeFileSync(path.join(scratch, "spec.json"), '{ "name": "from a file", "size": 2 }');
  writeFileSync(path.join(scratch, "tags.json"), '["a", "b"]');
  writeFileSync(path.join(scratch, "note.txt"), "true\n");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Caller = "user" | "user whose session ended" | "user of another organization" | "job" | "job not signed in" | "nobody";
/** Personal sessions that receive a different response. */
const SESSION_TOKENS: Readonly<Record<string, string>> = {
  "user whose session ended": "an-ended-session",
  "user of another organization": "another-session",
};
interface Run {
  readonly as: Caller;
  readonly stdin: string;
  readonly args: ReadonlyArray<string>;
}

/** Each connector name connects its own way. */
const waiting = (rest: string) =>
  `{ "status": "waiting", "connector": "device", "mount": "device", "id": "default", "ref": "device.default", "requestId": "r1", "step": { "kind": "device-code", "verificationUrl": "https://device.example", "userCode": "ABCD", ${rest} } }`;
const CONNECT_ANSWERS: Readonly<Record<string, string>> = {
  installing:
    '{ "status": "installing", "connector": "installing", "package": "jive-connector-installing", "version": "1.0.0", "commit": "abc", "repository": "acme/org", "alreadyPending": false }',
  pending:
    '{ "status": "installing", "connector": "pending", "package": "jive-connector-pending", "version": "1.0.0", "commit": "abc", "repository": "acme/org", "alreadyPending": true }',
  device: waiting('"expiresAt": 9000000000000, "pollAfterMs": 1'),
  complete: waiting('"verificationUrlComplete": "https://device.example?code=ABCD", "expiresAt": 9000000000000, "pollAfterMs": 1'),
  expired: waiting('"expiresAt": 1, "pollAfterMs": 1'),
  "no-host": '{ "status": "needsGitHost", "reason": "Connect a git host first" }',
  refusing: '{ "status": "refused", "reason": "No such connector" }',
};
const CONNECTED =
  '{ "status": "connected", "connector": "demo", "mount": "demoMount", "id": "default", "ref": "demo.default", "connectionId": "demoMount:c3", "account": { "id": "a3", "name": "Acme" } }';

const FAR = "9000000000000";
const ANOTHER_ORG_TOKEN = await deriveOrgSessionToken("another-session", "acme");

const success = (value: string) => new Response(`{ "status": "success", "value": ${value} }`);

function answerOf(request: FakeRequest): Response {
  const { url } = request;
  if (!url.startsWith(`${convexUrl}/api/`) && !url.startsWith(`${deployment}/api/`)) throw new Error(`Unexpected request: ${url}`);
  const { path: name, args } = convexCall(request);
  switch (name) {
    case "organizations:list":
      if (args["sessionToken"] === "an-ended-session")
        return new Response('{ "status": "error", "errorMessage": "Uncaught ConvexError", "errorData": "The session token opens no live session." }');
      return success(`[{ "name": "acme", "convexServer": { "hosting": "managed", "url": "${deployment}" } }, { "name": "unhosted" }]`);
    case "connectors:discover":
      return success(args["sessionToken"] === ANOTHER_ORG_TOKEN ? '{ "status": "refused", "reason": "Only members see its connectors" }' : catalog);
    case "connectors:connect":
      return success(e.Option.getOrElse(e.Record.get(CONNECT_ANSWERS, String(args["connector"])), () => CONNECTED));
    case "connectors:pollConnect":
      return success(CONNECTED);
    case "connectors:disconnect":
      if (args["connection"] === "demo.gone") return success('{ "status": "refused", "reason": "No such connection" }');
      return success(
        args["connection"] === "demo.prod"
          ? '{ "status": "disconnected", "connectionId": "demoMount:c1", "ref": "demo.prod" }'
          : '{ "status": "disconnected", "connectionId": "demoMount:c2" }',
      );
    case "connectors:on":
      if (args["sessionToken"] === jobToken) {
        return args["action"] === "poke"
          ? success('{ "status": "refused", "reason": "This repository may not poke" }')
          : success(
              '{ "status": "answered", "connection": { "ref": "demo.prod", "connector": "demo", "id": "prod", "mount": "demoMount", "connectionId": "demoMount:c1", "source": "binding" }, "result": null }',
            );
      }
      if (args["action"] === "remove") return success('{ "status": "refused", "reason": "It is still in use" }');
      return success(
        `{ "status": "answered", "connection": { "ref": "demo.prod", "connector": "demo", "id": "prod", "mount": "demoMount", "connectionId": "demoMount:c1", "source": "default" }, "result": { "id": "t1", "parent": null, "tags": [], "size": 1.5 } }`,
      );
    default:
      throw new Error(`Unexpected call: ${name}`);
  }
}

async function transcript({ as, stdin, args }: Run, answer: (request: FakeRequest) => Response = answerOf): Promise<string> {
  const lines: Array<string> = [];
  let requests = 0;
  const servers = fakeServers((request) => {
    requests += 1;
    const { method, url, maybeAuthorization, text } = request;
    // A job must use its session's deployment directly. Include every request it makes.
    if (as.startsWith("job") || !text.includes('"path":"organizations:')) {
      lines.push(`sent ${method} ${url} as ${e.Option.getOrElse(maybeAuthorization, () => "nobody")}: ${text}`);
    }
    return answer(request);
  });

  const session = {
    sessionToken: e.Option.getOrElse(e.Record.get(SESSION_TOKENS, as), () => "the-session"),
    expiresAt: Number(FAR),
  };
  const host = e.Layer.effect(
    OSPlatform,
    e.Effect.map(
      e.Effect.gen(function* () {
        return yield* OSPlatform;
      }),
      (real) =>
        new Proxy(real, {
          get: (target, name) =>
            name === "readEnv"
              ? function* (variable: string) {
                  return as.startsWith("job") && variable === "GITHUB_ACTIONS" ? e.Option.some("true") : e.Option.none();
                }
              : Reflect.get(target, name, target),
        }),
    ),
  );
  const printed = (kind: string) => () =>
    e.Sink.forEach((chunk: string | Uint8Array) =>
      e.Effect.sync(() => {
        lines.push(`${kind} ${typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)}`);
      }),
    );
  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      // As the entrypoint reports them.
      e.Effect.catchTags({
        BadArgumentError: (error) => error.report(),
        BadPreconditionsError: (error) => error.report(),
        NotLoggedInError: (error) => error.report(),
      }),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message, logLevel }) => {
            lines.push(`${logLevel} ${(Array.isArray(message) ? message : [message]).map(String).join(" ")}`);
          }),
        ]),
      ),
      e.Effect.provide(
        e.pipe(
          OrgConnectorsImpl.Layer,
          e.Layer.provideMerge(
            SessionImpl.mockLayer({
              *currentUser() {
                return as.startsWith("user") ? e.Option.some(session) : e.Option.none();
              },
              *currentCiJob(organization) {
                return as === "job" && organization === "acme"
                  ? e.Option.some({ organization, url: deployment, sessionToken: jobToken, expiresAt: Number(FAR) })
                  : e.Option.none();
              },
              *currentPipeline() {
                return e.Option.none();
              },
              *checkWithServer(checked) {
                return as === "user whose session ended" ? e.Option.none() : e.Option.some({ username: "someone", session: checked });
              },
            }),
          ),
          e.Layer.provideMerge(JiveServerImpl.Layer),
          e.Layer.provideMerge(servers.layer),
          e.Layer.provideMerge(
            TerminalPromptImpl.mockLayer({
              *isInteractive() {
                return false;
              },
              *ask() {
                return yield* new NoTerminalToAsk();
              },
              *askSecret() {
                return yield* new NoTerminalToAsk();
              },
              *choose() {
                return yield* new NoTerminalToAsk();
              },
            }),
          ),
        ),
      ),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *completions(request) {
            const snapshot: CompletionSnapshot = { index: { format: 1, packages: [] }, organizations: as === "user" ? ["acme", "unhosted"] : [] };
            return as === "user" && e.Option.contains(e.Option.fromUndefinedOr(request.organization), "acme")
              ? { ...snapshot, catalog: cachedCatalog }
              : snapshot;
          },
        }),
      ),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(e.pipe(host, e.Layer.provide(OSPlatformImpl.Layer))),
      e.Effect.provide(
        e.Stdio.layerTest({
          args: e.Effect.succeed(args.map((word) => word.replace("$scratch", scratch))),
          stdin: e.Stream.make(new TextEncoder().encode(stdin)),
          stdout: printed("stdout"),
          stderr: printed("stderr"),
        }),
      ),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );
  if (e.Option.contains(e.Array.head(args), "--compgen")) expect(requests).toBe(0);
  const outcome = e.Exit.match(exit, {
    onSuccess: () => "exit 0",
    onFailure: (cause) =>
      e.Option.match(e.Cause.findErrorOption(cause), {
        onNone: () => `died: ${e.Cause.pretty(cause)}`,
        onSome: (error) => (error instanceof Cli.CliError ? `exit ${error.exitCode}` : `failed: ${String(error)}`),
      }),
  });
  return [...lines, outcome].join("\n").replaceAll(scratch, "$scratch");
}

const on = (...args: ReadonlyArray<string>) => ["org", "acme", "on", ...args];
const create = (...args: ReadonlyArray<string>) => on("things.thing", "create", "--name", "n", ...args);
const tab = (...args: ReadonlyArray<string>) => ["--compgen", "org", "acme", ...args];

/** Each field of the made-up resource type, with values that fit it and values that don't. */
const FIELD_VALUES: Readonly<Record<string, ReadonlyArray<string>>> = {
  owner: ["o1", ""],
  size: ["1.5", " 2 ", "-3", "", "1e400", "abc"],
  count: ["12", "-7", "1.5", "99999999999999999999", ""],
  stamp: ["5", "x"],
  live: ["true", "FALSE", "1", "no", "maybe"],
  nothing: ["null", " null ", "nil"],
  kind: ["gear", "Gear"],
  level: ["3", "3.0", "4", "x"],
  exact: ["true", "yes", "false", "x"],
  void: ["null", "nil"],
  blob: ["AAEC"],
  tags: ['["a","b"]', "a", "[1]", "@$scratch/tags.json"],
  place: ['{"x":1}', '{"x":1,"note":null}', '{"x":1,"note":"n"}', '{"x":"1"}', '{"note":"n"}', '{"x":1,"y":2}', '{"x":null}', "[]", "{", "null"],
  labels: ['{"a":1,"b":2}', '{"a":"1"}', "{}", "[1]"],
  limit: ["5", "five", "null", "true"],
  severity: ["warn", "critical", "true", "info"],
  extra: ["5", "true", "null", '{"a":[null]}', "[1", '"text"', "plain", "-1.5e3", "007"],
  hook: ["function://x"],
  lists: ["null", "[1,2]", "7", "x"],
  unknown: ["anything"],
};

const inputJson = (input: string, ...args: ReadonlyArray<string>) => [...on("things.thing", "create", "--input", input), ...args];
const COMMAND_LINES: ReadonlyArray<ReadonlyArray<string>> = [
  ["org", "acme", "connector", "list"],
  ["org", "acme", "connector", "list", "--json"],
  ["org", "nowhere", "connector", "list"],
  ["org", "unhosted", "connector", "list"],

  // ---- connect
  ...[
    [],
    ["demo"],
    ["demo", "prod"],
    ["demo", "prod", "extra"],
    ["demo", "-bad"],
    ["demo", "bad id"],
    [
      "demo",
      "--input",
      "region=us",
      "--input=label=a=b",
      "--resource",
      "things.thing",
      "--resource=things.metric",
      "--reach",
      "a",
      "--reach=b",
      "--blob",
      "secret-blob",
    ],
    ["demo", "--input"],
    ["demo", "--input", "--resource"],
    ["demo", "--input", "region"],
    ["demo", "--input", "=us"],
    ["demo", "--input", "region="],
    ["demo", "--input", "region=us", "--input", "region=eu"],
    ["demo", "--resource"],
    ["demo", "--resource", "things"],
    ["demo", "--resource=Things.thing"],
    ["demo", "--resource", "a.b.c"],
    ["demo", "--resource", "things."],
    ["demo", "--blob", "a", "--blob", "b"],
    ["demo", "--blob"],
    ["demo", "--blob="],
    ["demo", "--reach"],
    ["demo", "--other", "x"],
    ["demo", "--other=x"],
    ["demo", "-x"],
    ["demo", "--"],
    ["installing"],
    ["pending"],
    ["device"],
    ["complete", "main"],
    ["expired"],
    ["expired", "main"],
    ["no-host"],
    ["refusing"],
  ].map((args) => ["org", "acme", "connect", ...args]),

  // ---- disconnect
  ...[
    [],
    ["demo", "prod"],
    ["demo", "prod", "--yes"],
    ["demo", "--yes"],
    ["demo", "--yes", "--yes"],
    ["demo", "--forget-unreadable"],
    ["demo.prod", "--yes"],
    ["demo.prod"],
    ["demo.staging", "--forget-unreadable"],
    ["demo.prod", "--forget-unreadable", "--forget-unreadable"],
    ["demo.prod", "--other"],
    ["demo.prod", "more"],
    ["demo.gone"],
    ["demo"],
    ["other"],
    ["OTHER"],
    ["jive-connector-other"],
    ["idle"],
    ["missing"],
    ["demoMount"],
    ["a.b.c"],
    ["demoMount:c2"],
    ["a:"],
    [" other "],
  ].map((args) => ["org", "acme", "disconnect", ...args]),

  // ---- on: the target, the action and the flags jive keeps for itself
  ...[
    [],
    ["things.thing"],
    ["--name", "x"],
    ["things", "get"],
    ["things.thing", "--id"],
    ["things.thing", "bad-action"],
    ["things.thing", "vanish"],
    ["nothing.here", "get", "--id", "1"],
    ["things.nothing", "get"],
    ["things.thing", "get", "--id", "t1"],
    ["things.thing", "get", "--id=t1"],
    ["things.thing", "get", "--id="],
    ["things.thing", "get", "--id"],
    ["things.thing", "get"],
    ["things.thing", "get", "--id", "a", "--id", "b"],
    ["things.thing", "get", "t1"],
    ["things.thing", "get", "--", "t1"],
    ["things.thing", "get", "--id", "t1", "--connection", "x"],
    ["things.thing", "get", "--id", "t1", "--caller=x"],
    ["things.thing", "get", "--id", "t1", "--other", "x"],
    ["things.thing", "remove", "--id", "t1"],
    ["things.thing", "poke", "--id", "t1"],
    ["things.thing", "poke", "--id", "t1", "--force"],
    ["things.thing", "poke", "--id", "t1", "--no-force", "--target", "t2"],
    ["things.thing", "poke", "--id", "t1", "--no-force=x"],
    ["things.thing", "poke", "--id", "t1", "--force", "false"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo.staging"],
    ["things.thing", "get", "--id", "t1", "--connector=demoMount:c2"],
    ["things.thing", "get", "--id", "t1", "--connector", "DEMO.staging"],
    ["things.thing", "spin", "--id", "t1", "--connector", "other.default"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo.missing"],
    ["sleep.nap", "get", "--id", "1", "--connector", "demo.prod"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo"],
    ["things.thing", "get", "--id", "t1", "--connector"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo.prod", "--connector", "demo.prod"],
    ["things.thing", "get", "--id", "t1", "--workflow", "deploy"],
    ["things.thing", "get", "--id", "t1", "--workflow=deploy", "--workflow", "deploy"],
    ["things.thing", "get", "--id", "t1", "--workflow"],
    ["things.thing", "get", "--input", "{}", "--input", "{}"],
    ["things.thing", "get", "--input"],
    ["sleep.nap", "create", "--minutes", "20"],
    ["ancient.relic", "get", "--id", "1"],
    ["ancient.relic", "get", "--id", "1", "--connector", "old.default"],
  ].map((args) => on(...args)),

  // ---- on: each kind of field
  ...Object.entries(FIELD_VALUES).flatMap(([field, values]) => values.map((value) => create(`--${field}=${value}`))),
  ...Object.entries(FIELD_VALUES).map(([field]) => create(`--${field}`)),
  create("--tags", "a", "--tags", "b"),
  create("--tags", "a", "--tags"),
  create("--lists", "1", "--lists", "2"),
  create("--lists", "1", "--lists", "x"),
  create("--size", "1", "--size", "2"),
  create("--live"),
  create("--no-live"),
  create("--no-live", "true"),
  create("--no-size"),
  create("--no-op"),
  create("--no-no-op"),
  create("--live", "--no-live"),
  create("--name", "again"),
  create("--extra", "@$scratch/note.txt"),
  create("--owner", "@$scratch/note.txt"),
  create("--live", "@$scratch/note.txt"),
  create("--owner", "@$scratch/missing.txt"),
  create("--owner", "@"),
  create("--owner", "@-"),
  create("--owner", "@-", "--extra", "@-"),
  on("things.thing", "create"),
  on("things.thing", "create", "--spec", '{"name":"n"}'),
  on("things.thing", "create", "--spec", '{"name":"n"}', "--name", "m", "--size", "2"),
  on("things.thing", "create", "--spec", "{"),
  on("things.thing", "create", "--spec", "[]"),
  on("things.thing", "create", "--spec"),
  on("things.thing", "create", "--spec", "{}", "--spec", "{}"),
  on("things.thing", "create", "--spec", '{"name":null}'),

  // ---- on: --input
  inputJson('{"name":"n","size":1}'),
  inputJson('{"spec":{"name":"n"}}'),
  inputJson('{"spec":{"name":"n"}}', "--size", "4"),
  inputJson('{"spec":{"name":"n"},"size":1}'),
  inputJson('{"spec":[]}'),
  inputJson("[]"),
  inputJson("null"),
  inputJson("{"),
  inputJson('{"name":"n","connection":"x"}'),
  inputJson('{"name":"n","caller":"x"}'),
  inputJson('{"spec":{"connection":"x"}}'),
  inputJson(
    '{"name":"n","nothing":null,"void":null,"count":2,"stamp":3,"live":true,"level":3,"exact":true,"kind":"gear","blob":"AA","tags":[],"labels":{},"limit":null,"severity":false,"extra":null,"hook":"h","lists":[1],"unknown":1}',
  ),
  ...[
    '"nothing":1',
    '"void":1',
    '"count":1.5',
    '"size":"1"',
    '"live":1',
    '"level":4',
    '"exact":false',
    '"kind":3',
    '"blob":1',
    '"tags":[1]',
    '"tags":{}',
    '"labels":[]',
    '"labels":{"a":"b"}',
    '"limit":true',
    '"hook":1',
    '"place":{"x":1,"y":1}',
    '"place":{}',
    '"other":1',
    '"owner":null',
  ].map((field) => inputJson(`{"name":"n",${field}}`)),
  inputJson("-"),
  inputJson("@-"),
  inputJson("-", "--owner", "@-"),
  inputJson("@$scratch/spec.json"),
  inputJson("@$scratch/spec.json", "--size", "3"),
  inputJson("@$scratch/missing.json"),

  // ---- on: list, update, and what has no object to wrap
  on("things.thing", "list"),
  on("things.thing", "list", "--region", "eu"),
  on("things.thing", "list", "--parent", '{"region":"eu"}'),
  on("things.thing", "list", "--input", '{"parent":{"region":"eu"}}'),
  on("things.metric", "list"),
  on("things.metric", "list", "--parent", "null"),
  on("things.metric", "list", "--parent"),
  on("things.metric", "list", "--parent", "x"),
  on("things.metric", "list", "--other", "x"),
  on("things.metric", "list", "--input", '{"parent":null}'),
  on("things.metric", "list", "--input", '{"parent":1}'),
  on("things.metric", "list", "--input", '{"other":null}'),
  on("things.metric", "list", "--input", "{}"),
  on("things.loose", "list", "--parent", "p"),
  on("things.loose", "list"),
  on("things.metric", "create", "--spec", "s"),
  on("things.metric", "update", "--id", "m", "--changes", "null"),
  on("things.metric", "update", "--id", "m", "--changes", '{"a":1}'),
  on("things.metric", "update", "--id", "m"),
  on("things.thing", "update", "--id", "t1", "--size", "2"),
  on("things.thing", "update", "--size", "2"),
  on("things.thing", "update", "--id", "--size", "2"),
  on("things.thing", "update", "--id", "a", "--id", "b"),
  on("things.thing", "update", "--id=", "--size", "2"),
  on("things.thing", "update", "--id", "t1", "--note", "null"),
  on("things.thing", "update", "--id", "t1"),
  on("things.thing", "update", "--id", "t1", "--changes", '{"size":3}', "--note", "n"),
  on("things.thing", "update", "--input", '{"id":"t1","size":2}'),
  on("things.thing", "update", "--input", '{"id":"t1","changes":{"size":2}}'),
  on("things.thing", "update", "--input", '{"id":"t1","changes":{"size":2}}', "--id", "t2"),
  on("things.thing", "update", "--input", '{"id":null,"changes":{}}'),
  on("things.thing", "update", "--input", '{"id":5,"size":2}'),
  on("things.thing", "update", "--input", '{"size":2}'),
  on("things.loose", "create", "--spec", "s"),
  on("things.loose", "update", "--id", "l"),
  on("things.loose", "update", "--input", '{"id":"l"}'),

  // ---- Tab
  ["--compgen", "org", ""],
  ...[
    ["on", ""],
    ["on", "things.thing", ""],
    ["on", "things", ""],
    ["on", "nothing.here", ""],
    ["on", "ancient.relic", ""],
    ["on", "things.thing", "create", "--"],
    ["on", "things.thing", "create", "--name", "n", "--size=1", "--connector", "demo.prod", "--"],
    ["on", "things.thing", "update", "--"],
    ["on", "things.metric", "list", "--"],
    ["on", "things.thing", "vanish", "--"],
    ["on", "nothing.here", "get", "--"],
    ["on", "things.thing", "create", "--connector", ""],
    ["on", "things.thing", "create", "--workflow", ""],
    ["on", "things.thing", "create", "--input", ""],
    ["on", "things.thing", "create", "--connector", "other.default", "--"],
    ["on", "things.thing", "create", "--connector=other.default", "--"],
    ["on", "things.thing", "create", "--connector=other:c1", "--"],
    ["on", "things.thing", "create", "--connector=missing.x", "--"],
    ["on", "sleep.nap", "create", "--minutes", ""],
    ["on", "nothing.here", "create", "--minutes", ""],
    ["on", "things.metric", "list", "--parent", ""],
    ["on", "things.thing", "update", "--id", ""],
    ["on", "things.thing", "create", "--other", ""],
    ["on", "things.thing", "create", "stray", "--live", "--kind", ""],
    ...Object.keys(FIELD_VALUES).map((field) => ["on", "things.thing", "create", `--${field}`, ""]),
    ["connect", ""],
    ["connect", "demo", ""],
    ["connect", "demo", "--resource", ""],
    ["connect", "demoMount", "--resource", ""],
    ["connect", "other", "--resource", ""],
    ["connect", "missing", "--resource", ""],
    ["connect", "demo", "--input", ""],
    ["connect", "other", "--input", ""],
    ["connect", "missing", "--input", ""],
    ["connect", "idle", "--input", ""],
    ["disconnect", ""],
    ["disconnect", "demo", ""],
    ["disconnect", "demo", "--y"],
    ["disconnect", "demo", "prod", ""],
    ["disconnect", "demo", "--yes", ""],
    ["disconnect", "demo.prod", ""],
    ["disconnect", "demo.prod", "--forget-unreadable", ""],
  ].map((args) => tab(...args)),
];

const show = (args: ReadonlyArray<string>) => args.map((word) => JSON.stringify(word)).join(" ");

test.each(COMMAND_LINES.map((args) => ({ name: show(args), args })))("$name", async ({ args }) => {
  expect(await transcript({ as: "user", stdin: '{"name":"from stdin"}', args })).toMatchSnapshot();
});

test("CI validates against the repository's resource binding without overriding the server's connection choice", async () => {
  // Only other.default offers spin. Both the provider-wide binding and the organization default select demo.prod.
  const scope = { scopeKind: "repository", scopeId: "421", provider: "things" };
  const requests: Array<FakeRequest> = [];
  const result = await transcript({ as: "job", stdin: "", args: on("things.thing", "spin", "--id", "t1") }, (request) => {
    requests.push(request);
    if (convexCall(request).path === "connectors:discover") {
      return convexSuccess({
        ...e.Schema.encodeSync(DiscoveredCatalog)(cachedCatalog),
        canManage: false,
        bindings: [
          { ...scope, ref: "demo.prod", connectionId: "demoMount:c1" },
          { ...scope, resource: "thing", ref: "other.default", connectionId: "other:c1" },
        ],
      });
    }
    return success(
      '{ "status": "answered", "connection": { "ref": "other.default", "connector": "other", "id": "default", "mount": "other", "connectionId": "other:c1", "source": "binding" }, "result": null }',
    );
  });
  expect(result).toMatch(/exit 0$/);
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/query`, `${deployment}/api/action`]);
  expect(requests.map(convexCall)).toEqual([
    { path: "connectors:discover", args: { sessionToken: jobToken } },
    { path: "connectors:on", args: { sessionToken: jobToken, provider: "things", resource: "thing", action: "spin", args: { id: "t1" } } },
  ]);
});

test.each([
  { ref: "demoMount:gone", connectionId: "demoMount:gone", unavailable: true },
  { ref: "other:c1", connectionId: "other:c1", unavailable: true },
  { ref: "other.default", connectionId: "other:gone" },
])("CI rejects the inactive repository binding $connectionId before validating against another account", async (binding) => {
  // The default lacks spin, while the live account that reused other.default offers it. Neither can replace the bound account.
  const requests: Array<FakeRequest> = [];
  const result = await transcript({ as: "job", stdin: "", args: on("things.thing", "spin", "--id", "t1") }, (request) => {
    requests.push(request);
    if (convexCall(request).path !== "connectors:discover") return answerOf(request);
    return convexSuccess({
      ...e.Schema.encodeSync(DiscoveredCatalog)(cachedCatalog),
      canManage: false,
      bindings: [{ scopeKind: "repository", scopeId: "421", provider: "things", resource: "thing", ...binding }],
    });
  });
  expect(result).toContain("is not active");
  expect(result).toMatch(/exit 1$/);
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/query`]);
  expect(requests.map(convexCall)).toEqual([{ path: "connectors:discover", args: { sessionToken: jobToken } }]);
});

const AS_OTHERS: ReadonlyArray<ReadonlyArray<string>> = [
  ["org", "acme", "connector", "list"],
  ["org", "nowhere", "connector", "list"],
  ["org", "acme", "connect", "demo"],
  ["org", "acme", "disconnect", "demo.prod"],
  ["org", "acme", "disconnect", "demo"],
  on("things.thing", "get", "--id", "t1"),
  on("things.thing", "get", "--id", "t1", "--connector", "demo.staging"),
  on("things.thing", "get", "--id", "t1", "--workflow", "deploy"),
  on("things.thing", "poke", "--id", "t1"),
  on("things.metric", "list"),
  ["--compgen", "org", ""],
  tab("on", ""),
  ["org", "acme", "disconnect", "demo", "prod"],
  ["org", "acme", "disconnect", "demo", "--yes"],
];
test.each(["user whose session ended", "user of another organization", "job", "job not signed in", "nobody"] satisfies ReadonlyArray<Caller>)(
  "as %s",
  async (as) => {
    for (const args of AS_OTHERS) expect(`${show(args)}\n${await transcript({ as, stdin: "", args })}`).toMatchSnapshot();
  },
);
