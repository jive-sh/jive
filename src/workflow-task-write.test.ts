import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { OSPlatformImpl } from "jive-abstract-library";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { workflowClient } from "@/workflow-client.test";
import { OrgConnectorsImpl } from "@/modules/org-connectors/impl";
import { SessionImpl } from "@/modules/session/impl";
import { runWorkflowWrite } from "@/program";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { parseWorkflowCommand } from "@/workflow-task-words";

const organization = "acme";
const deployment = "https://acme-org.convex.cloud";
const session = { sessionToken: "person-session-secret", expiresAt: 2_100_000_000_000 };
const fields = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.JsonObject))(
  '{"event":"data only","workflow":"other","sessionToken":"nested data","values":[true,0,null,{"text":"A=B"}]}',
);
const create = ["create", "--fields", JSON.stringify(fields)];
const move = ["abc", "move-to", "review"];
const operations = [
  { args: create, path: "workflowView:createTask" },
  { args: move, path: "workflowView:moveTaskTo" },
];

interface WriteCase {
  readonly args: ReadonlyArray<string>;
  readonly reply: () => Response | Promise<Response>;
  readonly mode: "user" | "signedOut" | "pipeline" | "job" | "actions" | "oidcUrl" | "oidc" | "expired";
  readonly warm: boolean;
}

const signedIn = { mode: "user", warm: false } as const;

async function write({ args, reply, mode, warm }: WriteCase) {
  let directoryReads = 0;
  let personalReads = 0;
  let checks = 0;
  const logs: Array<string> = [];
  const { layer, requests } = fakeServers((request) => {
    if (request.url === convexUrl + "/api/query" && convexCall(request).path === "organizationMemberships:list") return convexSuccess({ role: "owner" });
    if (request.url === convexUrl + "/api/query") {
      directoryReads += 1;
      const url = directoryReads === 1 ? deployment : "https://replacement.convex.cloud";
      return convexSuccess([{ name: organization, convexServer: { hosting: "managed", url } }]);
    }
    if (request.url === deployment + "/api/query" && convexCall(request).path === "workflowView:list") return convexSuccess([]);
    return reply();
  });
  const sessions = SessionImpl.mockLayer({
    *currentCiJob() {
      return mode === "job" ? e.Option.some({ organization, url: deployment, sessionToken: "job-secret", expiresAt: session.expiresAt }) : e.Option.none();
    },
    *currentPipeline() {
      return mode === "pipeline" ? e.Option.some(session) : e.Option.none();
    },
    *currentUser() {
      personalReads += 1;
      return mode === "signedOut" ? e.Option.none() : e.Option.some(session);
    },
    *checkWithServer(current, options) {
      checks += 1;
      expect(current).toEqual(session);
      expect(options).toEqual({ renew: false });
      return mode === "expired" ? e.Option.none() : e.Option.some({ username: "alice", session });
    },
  });
  const host = OSPlatformImpl.mockLayer({
    *readEnv(name) {
      if (mode === "actions" && name === "GITHUB_ACTIONS") return e.Option.some("true");
      if (mode === "oidcUrl" && name === "ACTIONS_ID_TOKEN_REQUEST_URL") return e.Option.some("https://token.actions.example");
      if (mode === "oidc" && name === "ACTIONS_ID_TOKEN_REQUEST_TOKEN") return e.Option.some("oidc-secret");
      return e.Option.none();
    },
  });
  const exit = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const parsed = parseWorkflowCommand({ spelling: "workflow", args: ["release", "task", ...args] });
        if (e.Result.isFailure(parsed)) return yield* new BadArgumentError({ argument: "arguments", reason: parsed.failure });
        const request = parsed.success;
        if (request._tag !== "CreateTask" && request._tag !== "MoveTask") {
          return yield* new BadArgumentError({ argument: "arguments", reason: "Expected a write" });
        }
        if (warm) yield* (yield* modules.jiveServer).listOrganizationWorkflows({ organization, session });
        return yield* runWorkflowWrite({ organization, request });
      }),
      e.Effect.provide(
        e.pipe(
          OrgConnectorsImpl.Layer,
          e.Layer.provideMerge(workflowClient(layer)),
          e.Layer.provideMerge(sessions),
          e.Layer.provideMerge(host),
          e.Layer.provideMerge(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
        ),
      ),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.exit,
    ),
  );
  const errors = e.Option.toArray(e.Exit.findErrorOption(exit));
  const diagnostics = errors.map((error) => (error._tag === "BadPreconditionsError" ? { cause: error.cause, fix: error.fix } : error));
  const output = JSON.stringify({ logs, diagnostics });
  for (const secret of [session.sessionToken, await deriveOrgSessionToken(session.sessionToken, organization), "job-secret", "oidc-secret", "nested data"]) {
    expect(output).not.toContain(secret);
  }
  return { exit, errors, logs, requests, personalReads, checks, output };
}

test.each([
  { name: "implicit event", args: create, path: "workflowView:createTask", input: { fields }, answer: { task: "abc" }, line: "Created task abc" },
  {
    name: "explicit event",
    args: [...create, "--event=arrived"],
    path: "workflowView:createTask",
    input: { fields, event: "arrived" },
    answer: { task: "abc" },
    line: "Created task abc",
  },
  {
    name: "atomic move to a named step",
    args: move,
    path: "workflowView:moveTaskTo",
    input: { task: "abc", step: "review" },
    answer: { status: "moved", step: "review" },
    line: "Moved task abc to review",
  },
])("$name sends one scoped mutation with no worker or queue arguments", async ({ args, path, input, answer, line }) => {
  const result = await write({ ...signedIn, args, reply: () => convexSuccess(answer) });
  expect(result.exit).toEqual(e.Exit.void);
  expect(result.logs).toEqual([line]);
  expect(result.personalReads).toBe(3);
  expect(result.checks).toBe(0);
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, organization);
  expect(result.requests.map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    { path: "organizationMemberships:list", args: { name: organization, sessionToken: session.sessionToken } },
    { path, args: { workflow: "release", ...input, sessionToken } },
  ]);
  expect(result.requests.map(({ url, redirect, maybeAuthorization }) => ({ url, redirect, maybeAuthorization }))).toEqual([
    { url: convexUrl + "/api/query", redirect: "error", maybeAuthorization: e.Option.none() },
    { url: convexUrl + "/api/query", redirect: "error", maybeAuthorization: e.Option.none() },
    { url: deployment + "/api/mutation", redirect: "error", maybeAuthorization: e.Option.none() },
  ]);
});

test.each([
  { answer: { status: "running", step: "Build / sign" }, cause: "Cannot move task abc while Build / sign is running." },
  { answer: { status: "notFound" }, cause: "No such task in this workflow." },
  { answer: { status: "refused", reason: "The task was withdrawn." }, cause: "The task was withdrawn." },
])("move $answer fails without reporting success, requesting a retry or scheduling anything", async ({ answer, cause }) => {
  const result = await write({ ...signedIn, args: move, reply: () => convexSuccess(answer) });
  expect(result.errors).toMatchObject([{ _tag: "BadPreconditionsError", cause }]);
  expect(result.logs).toEqual([]);
  expect(result.checks).toBe(0);
  expect(result.requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", "organizationMemberships:list", "workflowView:moveTaskTo"]);
});

test.each(operations)("$path rejects CI and signed-out callers before any network request", async ({ args }) => {
  for (const mode of ["job", "actions", "oidcUrl", "oidc", "pipeline", "signedOut"] as const) {
    const result = await write({ ...signedIn, args, mode, reply: () => convexSuccess({}) });
    expect(result.errors).toEqual([expect.any(mode === "signedOut" ? NotLoggedInError : BadPreconditionsError)]);
    expect(result.personalReads).toBe(mode === "signedOut" ? 1 : 0);
    expect(result.requests).toEqual([]);
    expect(result.logs).toEqual([]);
  }
});

const denied = "Only an owner of this organization may change its workflows.";
test.each([
  { args: create, message: denied },
  { args: move, message: denied },
  { args: create, message: "Choose a task event from incoming, returned." },
  { args: create, message: "The title field is required." },
  { args: move, message: "Unknown step. Choose build or publish." },
])("preserves the organization's diagnostic $message", async ({ args, message }) => {
  const reply = () => Response.json({ status: "error", errorMessage: "refused", errorData: { message } }, { status: 560 });
  const result = await write({ ...signedIn, args, reply });
  expect(result.errors).toMatchObject([{ _tag: "BadPreconditionsError", cause: message }]);
  expect(result.checks).toBe(1);
  expect(result.logs).toEqual([]);
  expect(result.requests).toHaveLength(3);
});

test.each(operations)("$path never replays a write after a refused, lost or malformed reply on a cached deployment", async ({ args, path }) => {
  const token = await deriveOrgSessionToken(session.sessionToken, organization);
  for (const reply of [
    () => Promise.reject(new Error("dropped connection")),
    () => Response.json({ status: "error", errorMessage: denied }),
    () => Response.json({ status: "error", errorMessage: token }),
    () => Response.json({ status: "error", errorMessage: "refused", errorData: { message: "Rejected " + session.sessionToken } }),
    () => new Response("not JSON"),
    () => convexSuccess({ task: "", status: "running" }),
    () => convexSuccess({ status: "moved", step: " " }),
    () => convexSuccess({ status: "refused" }),
    () => convexSuccess({ status: "scheduled" }),
    () => convexSuccess({ task: token, status: "moved", step: token }),
    () => convexSuccess({ task: session.sessionToken, status: "running", step: session.sessionToken }),
    () => convexSuccess({ task: "abc", status: "refused", reason: "Owner " + session.sessionToken }),
  ]) {
    const result = await write({ ...signedIn, args, reply, warm: true });
    expect(result.errors).toEqual([expect.any(BadPreconditionsError)]);
    expect(result.logs).toEqual([]);
    expect(result.requests.map(convexCall).map(({ path }) => path)).toEqual(["organizations:list", "workflowView:list", "organizationMemberships:list", path]);
    expect(result.requests.map(({ url }) => url)).toEqual([
      convexUrl + "/api/query",
      deployment + "/api/query",
      convexUrl + "/api/query",
      deployment + "/api/mutation",
    ]);
  }
});

test.each(operations)("$path does not renew or replay an expired session", async ({ args }) => {
  const reply = () => Response.json({ status: "error", errorMessage: denied });
  const result = await write({ ...signedIn, args, mode: "expired", reply });
  expect(result.errors).toEqual([expect.any(NotLoggedInError)]);
  expect(result.checks).toBe(1);
  expect(result.requests).toHaveLength(3);
});

const invalidFields = [{ json: '{"nested":[{"$reserved":"private"}]}' }, { json: '{"nested":[{"__proto__":"private"}]}' }];
test.each(invalidFields)("rejects an unrepresentable field without sending or quoting it", async ({ json }) => {
  const result = await write({ ...signedIn, args: ["create", "--fields", json], reply: () => convexSuccess({ task: "abc" }) });
  expect(result.errors).toEqual([expect.any(BadPreconditionsError)]);
  expect(result.output).not.toContain("private");
  expect(result.requests.some((request) => request.url.endsWith("/api/mutation"))).toBe(false);
  expect(result.logs).toEqual([]);
});

const controlCharacters = ["\u001b[2J", "\nForged output", "\rhidden", "\u009b31m", "\u202eabc", "\u2028line", "\u2029paragraph"];
const unsafeText = controlCharacters.map((text, index) => ({ text, index }));

test.each(unsafeText)("never prints unsafe task IDs, step names or refusal reasons (case $index)", async ({ text }) => {
  for (const { args, answer } of [
    { args: create, answer: { task: text } },
    { args: move, answer: { status: "running", step: text } },
    { args: move, answer: { status: "moved", step: text } },
    { args: move, answer: { status: "refused", reason: text } },
  ]) {
    const result = await write({ ...signedIn, args, reply: () => convexSuccess(answer) });
    expect(result.errors).toEqual([expect.any(BadPreconditionsError)]);
    expect(result.errors).toMatchObject([{ cause: expect.stringContaining("unexpected shape") }]);
    expect(result.logs).toEqual([]);
    expect(result.requests).toHaveLength(3);
  }
});

test.each(operations)("$path withholds unsafe diagnostics and echoed credentials", async ({ args }) => {
  const token = await deriveOrgSessionToken(session.sessionToken, organization);
  for (const { message, cause } of [
    { message: "Unknown step \u001b[2J", cause: "The organization returned an unreadable workflow error." },
    { message: "Rejected " + token, cause: "The server returned a credential in its reply." },
    { message: "Rejected " + session.sessionToken, cause: "The server returned a credential in its reply." },
  ]) {
    const reply = () => Response.json({ status: "error", errorMessage: "refused", errorData: { message } }, { status: 560 });
    const result = await write({ ...signedIn, args, reply });
    expect(result.errors).toMatchObject([{ _tag: "BadPreconditionsError", cause }]);
    expect(result.logs).toEqual([]);
    expect(result.requests).toHaveLength(3);
  }
});

const unsafeOperands = [...unsafeText, { text: session.sessionToken, index: unsafeText.length }];
test.each(unsafeOperands)("refuses unsafe move operands before sending a mutation (case $index)", async ({ text }) => {
  for (const args of [
    [text, "move-to", "review"],
    ["abc", "move-to", text],
  ]) {
    const result = await write({ ...signedIn, args, reply: () => convexSuccess({ status: "moved", step: "review" }) });
    expect(result.errors).toEqual([expect.any(BadPreconditionsError)]);
    expect(result.requests).toEqual([]);
    expect(result.logs).toEqual([]);
  }
});
