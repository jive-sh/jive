import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { BadPreconditionsError } from "@/errors";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import { PROTOCOL_VERSION } from "@/modules/extension-daemon/protocol";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { organizationJive } from "@/program";
import { JiveServerImpl } from "./impl";
import { OperatorFixture } from "./operator-fixture";
import { OperatorRequest } from "./operator-protocol";

const workflow = "release";
const fields = { version: "1.2.0", reviewers: ["one", "two"] };
const task = ["workflow", workflow, "task"];
const create = [...task, "create", "--fields", JSON.stringify(fields), "--event", "submitted"];
const move = [...task, "task-1", "move-to", "review"];
const install = ["connector", "install", "github"];
const uninstall = ["connector", "uninstall", "forge"];
const get = ["resource", "git-host.site", "get"];
const write = { _tag: "Create", workflow, fields, event: "submitted" };
const change = { _tag: "Install", name: "acme", revision: "revision-1", package: "jive-connector-github",
  requested: [{ provider: "git-host", resourceType: "repository" }] };
const createTask = { _tag: "WriteTask", name: "acme", request: write };
const sink = (lines: string[]) => e.Sink.forEach((chunk: string | Uint8Array) =>
  e.Effect.sync(() => { lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)); }));

/** Use the registered candidate, installed-peer socket, daemon, client and server. Only HTTP and host services are fixtures. */
function run(input: {
  readonly words: ReadonlyArray<string>;
  readonly fault?: string;
  readonly complete?: boolean;
  readonly taskReply?: e.Schema.JsonObject;
}) {
  const fixture = new OperatorFixture();
  fixture.fault = input.fault ?? "";
  if (input.taskReply !== undefined) fixture.taskReply = input.taskReply;
  fixture.installed = input.fault !== "uninstalled";
  if (input.fault === "member") fixture.role = "member";
  const stdout: string[] = [];
  const stderr: string[] = [];
  const args = [...(input.complete ? ["--compgen"] : []), "org", "acme", ...input.words];
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".op-" });
    const paths = jiveHomePaths(home);
    yield* fs.makeDirectory(paths.jiveHome, { mode: 0o700 });
    const platform = OSPlatformImpl.mockLayer({
      *getHomeDirectory() { return home; },
      *getExecutablePath() { return "/fixture/jive"; },
    });
    const layer = e.pipe(
      ExtensionDaemonImpl.Layer,
      e.Layer.provideMerge(DaemonClientImpl.Layer),
      e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
      e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.mockLayer({})),
      e.Layer.provideMerge(MachineSignInImpl.mockLayer({})),
      e.Layer.provideMerge(MachineIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(SessionImpl.mockLayer({
        *readCurrent() {
          fixture.sessionReads++;
          if (fixture.fault === "signed out") return e.Option.none();
          if (fixture.fault === "pipeline") return e.Option.some({ ...fixture.session, pipeline: {} });
          return e.Option.some(fixture.session);
        },
        *isCurrent(session) { return e.Equal.equals(session, fixture.session); },
      })),
      e.Layer.provideMerge(JiveServerImpl.Layer),
      e.Layer.provideMerge(FetchHttpClient.layer),
      e.Layer.provideMerge(platform),
    );
    return yield* e.pipe(e.Effect.gen(function* () {
      yield* serveExtensionDaemon(paths.daemonSocket, () => fixture.installed);
      const client = yield* modules.daemonClient;
      const daemon = yield* modules.extensionDaemon;
      if (fixture.fault === "uninstalled") {
        for (const extra of [{ isInstalledNativeHost: true }, { isInstalledSkillSync: true }, {}]) {
          const response = yield* daemon.answerLine({
            isInstalledJive: true, ...extra, caller: { programs: ["jive"] },
            line: JSON.stringify({ requestId: "fixture", protocolVersion: PROTOCOL_VERSION, request: {
              _tag: "OrganizationOperation", operation: Object.keys(extra).length ? createTask : { ...createTask, url: "https://other.invalid" },
            } }),
          });
          expect(response.response).toEqual({ _tag: "OperatorReply", answer: { _tag: "Failure", reason: "refused" } });
        }
      }
      const cli = yield* organizationJive;
      const result = yield* e.pipe(
        Cli.run(cli, { version: "0.0.0-test" }),
        e.Effect.provideService(modules.daemonClient, client),
        e.Effect.provide(TerminalPromptImpl.mockLayer({ *ask(question) { return fixture.choose(question); } })),
        e.Effect.provide(ModulesLayer),
        e.Effect.provide(platform),
        e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(args), stdout: () => sink(stdout), stderr: () => sink(stderr) })),
        e.Effect.result,
      );
      expect(fixture.violations).toEqual([]);
      const output = [stdout.join(""), stderr.join(""), JSON.stringify(result), ...fixture.prompts].join("\n");
      expect(output).not.toContain(fixture.session.sessionToken);
      expect(output).not.toContain("private diagnostic");
      expect(output).not.toContain("membershipCheck");
      return { result, fixture, stdout: stdout.join(""), stderr: stderr.join("") };
    }), e.Effect.provide(layer), e.Effect.provideService(FetchHttpClient.Fetch, fixture.fetch));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer), e.Effect.provide(e.Logger.layer([]))));
}

function rejected(answer: Awaited<ReturnType<typeof run>>) {
  expect(answer.stdout).toBe("");
  const { result } = answer;
  if (!e.Result.isFailure(result) || !(result.failure instanceof BadPreconditionsError)) throw new Error("Expected a command refusal");
  return result.failure.cause;
}

test("the daemon wire round-trips only typed commands and rejects caller and routing overrides", () => {
  const wire = e.Schema.fromJsonString(OperatorRequest);
  const decode = e.Schema.decodeUnknownOption(wire, { onExcessProperty: "error" });
  const valid = e.Schema.decodeUnknownSync(OperatorRequest)(createTask);
  expect(decode(e.Schema.encodeSync(wire)(valid))).toEqual(e.Option.some(valid));
  for (const value of [
    { ...createTask, bearer: "fixture" }, { ...createTask, account: "other" },
    { ...createTask, request: { ...write, path: "arbitrary:action" } },
    { _tag: "ChangeConnector", request: change }, { _tag: "ResourceIndex", name: "../other", deployment: "elsewhere" },
    { _tag: "ObserveRepository", name: "acme", binding: "a".repeat(64), request: { _tag: "GetRepository", provider: "git-host", name: "site", connection: "other" } },
  ]) expect(decode(JSON.stringify(value))).toEqual(e.Option.none());
});

for (const entry of [
  { name: "create", words: create, request: write, output: "task-1\n" },
  { name: "move", words: move, request: { _tag: "MoveTo", workflow, task: "task-1", step: "review" }, output: "" },
]) {
  test("a current owner can request a task " + entry.name + " only through its exact action and support probe", async () => {
    const answer = await run({ words: entry.words });
    expect(e.Result.isSuccess(answer.result)).toBe(true);
    expect(answer.stdout).toBe(entry.output);
    expect(answer.fixture.calls).toEqual([
      { path: "workflows:writeTask", request: { _tag: "Support", operation: entry.request._tag } },
      { path: "workflows:writeTask", request: entry.request },
    ]);
    expect(answer.fixture.history).toEqual([
      "organizations:list", "organizations:accessToken",
      "organizations:currentMember", "workflows:writeTask", "organizations:currentMember",
      "organizations:currentMember", "workflows:writeTask", "organizations:currentMember",
    ]);
  });

  test("the draft refuses a non-owner's task " + entry.name + " before any probe or write", async () => {
    const answer = await run({ words: entry.words, fault: "member" });
    expect(rejected(answer)).toContain("refused");
    expect(answer.fixture.calls).toEqual([]);
  });
}

for (const fault of ["uninstalled", "signed out", "pipeline", "self hosted", "duplicate", "retargeted", "expired", "unbound",
  "worker", "wrong nonce", "wrong account", "extra claim"]) {
  test("no organization action for " + fault, async () => {
    const answer = await run({ words: create, fault });
    rejected(answer);
    expect(answer.fixture.calls).toEqual([]);
    if (fault === "uninstalled") expect(answer.fixture.sessionReads).toBe(0);
  });
}

for (const fault of ["missing", "wrong version", "wrong operation", "extra probe field", "wrong envelope", "unsupported",
  "denied probe", "revoke after probe"]) {
  test("the CLI stops before sending task fields on " + fault, async () => {
    const answer = await run({ words: create, fault });
    const cause = rejected(answer);
    expect(answer.fixture.commands).toEqual([]);
    expect(answer.fixture.calls).toHaveLength(1);
    if (fault === "denied probe") expect(cause).toContain("refused");
    else if (fault !== "revoke after probe") expect(cause).toContain("does not support");
  });
}

for (const fault of ["unmounted", "unsupported command", "revoke after command", "logout after command", "lost reply",
  "probe as result", "extra result field", "wrong result", "session echo", "bearer echo", "reference echo", "ambiguous", "refused"]) {
  test("one task dispatch with no output or retry on " + fault, async () => {
    const answer = await run({ words: create, fault });
    const cause = rejected(answer);
    expect(answer.fixture.commands).toHaveLength(1);
    if (fault === "unsupported command" || fault === "unmounted") expect(cause).toContain("does not support");
    else if (fault === "refused") expect(cause).toContain("refused");
    else expect(cause).toContain("could not confirm");
  });
}

test.each([{ step: "Vérifier la version" }, { step: "-build" }])("a refused move names the running step $step with one dispatch", async ({ step }) => {
  const answer = await run({ words: move, taskReply: { status: "active", step } });
  expect(rejected(answer)).toBe(`The task was not moved. The active run is at step “${step}”.`);
  expect(answer.fixture.commands).toEqual([
    { path: "workflows:writeTask", request: { _tag: "MoveTo", workflow, task: "task-1", step: "review" } },
  ]);
  expect(answer.fixture.history.at(-1)).toBe("organizations:currentMember");
  expect(answer.fixture.prompts).toEqual([]);
});

test("move completion for a non-owner neither probes the action nor reads the graph", async () => {
  const answer = await run({ words: [...task, "task-1", "move-to", ""], complete: true, fault: "member" });
  expect(answer.stdout + answer.stderr).toBe("");
  expect(answer.fixture.calls).toEqual([]);
  expect(answer.fixture.history).toEqual(["organizations:list", "organizations:accessToken"]);
});

test("an active reply to a support probe reveals no step and prevents dispatch", async () => {
  const answer = await run({ words: move, fault: "active probe" });
  expect(rejected(answer)).toContain("could not confirm");
  expect(answer.fixture.commands).toEqual([]);
});

test.each([
  { name: "create", words: create, taskReply: { status: "active", step: "private diagnostic" } },
  { name: "absent step", words: move, taskReply: { status: "active" } },
  { name: "null step", words: move, taskReply: { status: "active", step: null } },
  { name: "wrong type", words: move, taskReply: { status: "active", step: { name: "private diagnostic" } } },
  { name: "empty step", words: move, taskReply: { status: "active", step: "" } },
  { name: "padded step", words: move, taskReply: { status: "active", step: " private diagnostic " } },
  { name: "terminal escape", words: move, taskReply: { status: "active", step: "\u001b[2Jprivate diagnostic" } },
  { name: "extra field", words: move, taskReply: { status: "active", step: "build", detail: "private diagnostic" } },
  { name: "denial with step", words: move, taskReply: { status: "refused", step: "private diagnostic" } },
  { name: "nested result", words: move, taskReply: { status: "ok", value: { status: "active", step: "private diagnostic" } } },
])("a malformed or misplaced active reply ($name) stays unconfirmed without retry", async ({ words, taskReply }) => {
  const answer = await run({ words, taskReply });
  expect(rejected(answer)).toBe("Jive could not confirm the task change.");
  expect(answer.fixture.commands).toHaveLength(1);
});

for (const fault of ["session echo", "bearer echo", "reference echo", "revoke after command", "logout after command", "lost reply"]) {
  test("a move withholds the current step on " + fault, async () => {
    const answer = await run({
      words: move, fault,
      ...(fault === "revoke after command" || fault === "logout after command"
        ? { taskReply: { status: "active", step: "private diagnostic" } } : {}),
    });
    expect(rejected(answer)).toBe("Jive could not confirm the task change.");
    expect(answer.fixture.commands).toHaveLength(1);
  });
}

test("a legacy ambiguous move never prompts for a queue or repeats the write", async () => {
  const answer = await run({ words: move, fault: "ambiguous" });
  expect(rejected(answer)).toContain("could not choose a queue");
  expect(answer.fixture.prompts).toEqual([]);
  expect(answer.fixture.commands).toHaveLength(1);
});

for (const entry of [
  { name: "install", words: install, request: change },
  { name: "uninstall", words: uninstall, request: { _tag: "Uninstall", name: "acme", revision: "revision-1", mount: "forge" } },
]) {
  test("an owner can request " + entry.name + " only against the current connector index", async () => {
    const { result, fixture, stdout } = await run({ words: entry.words });
    expect(e.Result.isSuccess(result)).toBe(true);
    expect(stdout).toBe("");
    expect(fixture.prompts).toHaveLength(entry.name === "install" ? 1 : 0);
    const query = { path: "dependencies:connectorIndex", request: { _tag: entry.request._tag, name: "acme" } };
    expect(fixture.commands).toEqual([query, query, { path: "dependencies:changeConnector", request: entry.request }]);
    expect(fixture.calls.at(-2)).toEqual({
      path: "dependencies:changeConnector", request: { _tag: "Support", operation: entry.request._tag },
    });
  });
}

for (const fault of ["cancelled", "member", "rejoined", "demoted", "new account", "new login", "new organization",
  "new deployment", "revision changed", "unsupported dependencies:changeConnector"]) {
  test("no connector change for " + fault, async () => {
    const answer = await run({ words: install, fault });
    const reason = rejected(answer);
    expect(answer.fixture.commands.some(({ path }) => path === "dependencies:changeConnector")).toBe(false);
    if (fault === "member") expect(answer.fixture.calls).toEqual([]);
    if (fault.startsWith("unsupported")) {
      expect(reason).toContain("does not support");
      expect(answer.fixture.prompts).toEqual([]);
    }
  });
}

test("the named Git host lookup repeats the exact binding and prints only the verified repository", async () => {
  const { result, fixture, stdout } = await run({ words: get, fault: "member" });
  expect(e.Result.isSuccess(result)).toBe(true);
  expect(stdout).toBe('{"id":"team/web","organization":"Team","name":"Web","immutableId":"42","ownerImmutableId":"17"}\n');
  const call = { path: "namedResources:call", request: { _tag: "GetRepository", provider: "git-host", name: "site" } };
  expect(fixture.commands.filter(({ path }) => path === call.path)).toEqual([call, call]);
});

for (const fault of ["binding moved", "grant lost", "owner moved", "name reused", "different name", "unsupported namedResources:call"]) {
  test("no repository output for " + fault, async () => {
    const answer = await run({ words: get, fault });
    const reason = rejected(answer);
    if (fault.startsWith("unsupported")) expect(reason).toContain("does not support");
  });
}

test.each([
  { name: "create", words: [...task, ""], command: "Create", enabled: ["list", "create", "task-1"], disabled: ["list", "task-1"] },
  { name: "move", words: [...task, "task-1", ""], command: "MoveTo", enabled: ["get", "move-to", "notes"], disabled: ["get", "notes"] },
  { name: "create flags", words: [...task, "create", ""], command: "Create", enabled: ["--fields", "--event"], disabled: [] },
  { name: "connector removal", words: ["connector", ""], command: "Uninstall", enabled: ["install", "list", "uninstall"], disabled: ["install", "list"] },
  { name: "named repository", words: ["resource", "git-host.site", ""], command: "GetRepository", enabled: ["get"], disabled: [] },
])("completion discovers $name independently and never performs the command", async ({ words, command, enabled, disabled }) => {
  for (const entry of [{ fault: "", expected: enabled }, { fault: "unsupported " + command, expected: disabled }]) {
    const answer = await run({ words: [...words], complete: true, fault: entry.fault });
    expect(e.Result.isSuccess(answer.result)).toBe(true);
    const choices = answer.stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t")[0]);
    expect(choices).toEqual([...entry.expected]);
    expect(answer.fixture.prompts).toEqual([]);
    expect(answer.fixture.commands.filter(({ path }) => path !== "namedResources:index")).toEqual([]);
    expect(answer.fixture.calls.some(({ request }) => request["_tag"] === "Support" && request["operation"] === command)).toBe(true);
  }
});

test.each([
  { path: "dependencies:changeConnector", words: install },
  { path: "namedResources:call", words: get },
])("an explicit unsupported reply from $path after a successful probe is shown without retry", async ({ words, path }) => {
  const answer = await run({ words, fault: "unavailable mount " + path });
  expect(rejected(answer)).toContain("does not support");
  expect(answer.fixture.commands.filter((call) => call.path === path)).toHaveLength(1);
});

test("a connector index alone cannot offer an unsupported installation", async () => {
  const answer = await run({ words: ["connector", "install", ""], complete: true, fault: "unsupported dependencies:changeConnector" });
  expect(answer.stdout).toBe("");
  expect(answer.fixture.prompts).toEqual([]);
  expect(answer.fixture.commands).toEqual([]);
});
