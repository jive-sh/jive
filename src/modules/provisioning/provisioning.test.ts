import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatformImpl } from "jive-abstract-library";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonNotRunning } from "@/modules/daemon-client/interface";
import { JiveServerRefused, ProvisionAnswer, type NamedPipeline, type Session } from "@/modules/jive-server/interface";
import { SessionImpl } from "@/modules/session/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { StandardOutputImpl } from "@/modules/standard-output/impl";
import { ProvisioningImpl } from "./impl";

/** `provision` against a fake server and a fake daemon answering a scripted sequence, and a fake stored session. */

const session: Session = { sessionToken: "jive_pipeline_session", expiresAt: Date.now() + 3_600_000 };

/** A person's stored session, which provisioning must leave to the daemon. */
const personSession: Session = { sessionToken: "jive_persons_session", expiresAt: Date.now() + 3_600_000 };

function run(
  answers: ReadonlyArray<ProvisionAnswer>,
  maybeStored: e.Option.Option<Session> = e.Option.some(session),
  maybePipeline: e.Option.Option<NamedPipeline> = e.Option.none(),
  person = { stdoutIsPipe: true, daemonRuns: true },
  kind = "convex-deployment",
) {
  /** The answer to call number `count`, the last one from then on. */
  const answerTo = (count: number) => e.Option.getOrThrow(e.Array.get(answers, Math.min(count, answers.length) - 1));
  const calls: Array<{ sessionToken: string; kind: string; instance: unknown }> = [];
  const daemonCalls: Array<{ kind: string; instance: unknown; pipeline: NamedPipeline }> = [];
  const orgCalls: Array<{ packageName: string; token: string }> = [];
  const layer = e.pipe(
    ProvisioningImpl.Layer,
    e.Layer.provideMerge(
      SessionImpl.mockLayer({
        *currentPipeline() {
          return maybeStored;
        },
        *current() {
          return e.Option.orElseSome(maybeStored, () => personSession);
        },
      }),
    ),
    e.Layer.provideMerge(
      JiveServerImpl.mockLayer({
        *provision({ session: given, kind, instance }: { session: Session; kind: string; instance: unknown }) {
          calls.push({ sessionToken: given.sessionToken, kind, instance });
          return answerTo(calls.length);
        },
        *provisionOrganizationNpm({ packageName, idToken }) {
          const token = yield* e.pipe(
            e.Effect.gen(() => idToken("jive-organization:acme")),
            e.Effect.mapError((reason) => new JiveServerRefused({ call: "idToken", reason })),
          );
          orgCalls.push({ packageName, token });
          return answerTo(orgCalls.length);
        },
      }),
    ),
    e.Layer.provideMerge(
      DaemonClientImpl.mockLayer({
        *provision(input: { kind: string; instance: unknown; pipeline: NamedPipeline }) {
          if (!person.daemonRuns) return yield* new DaemonNotRunning({ socketPath: "/jive-daemon.sock" });
          daemonCalls.push(input);
          return answerTo(daemonCalls.length);
        },
      }),
    ),
    e.Layer.provideMerge(
      StandardOutputImpl.mockLayer({
        *isPipe() {
          return person.stdoutIsPipe;
        },
      }),
    ),
    e.Layer.provideMerge(
      GitHubActionsIdentityImpl.mockLayer({
        *idToken(audience) {
          return `test-token:${audience}`;
        },
      }),
    ),
    e.Layer.provideMerge(
      OSPlatformImpl.mockLayer({
        *readEnv() {
          return e.Option.none();
        },
      }),
    ),
  );
  const outcome = e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.provisioning).ensure({
          kind,
          instance: kind === "connector-package-registry" ? { packageName: "@acme/widget" } : { name: "acme" },
          maybePipeline,
        });
      }),
      e.Effect.result,
      e.Effect.provide(layer),
    ),
  );
  return { outcome, calls, daemonCalls, orgCalls };
}

test("sends the session, the kind and the instance, and answers the instance id when it is ready", async () => {
  const { outcome, calls } = run([ProvisionAnswer.Ready({ instanceId: "npm:@acme/widget", outputs: {} })]);
  const result = await outcome;
  expect(e.Result.isSuccess(result) && result.success).toEqual({ instanceId: "npm:@acme/widget", outputs: {} });
  expect(calls).toEqual([{ sessionToken: "jive_pipeline_session", kind: "convex-deployment", instance: { name: "acme" } }]);
});

test("asks again while another deploy provisions the instance", async () => {
  const { outcome, calls } = run([
    ProvisionAnswer.InProgress({ retryAfterSeconds: 0 }),
    ProvisionAnswer.InProgress({ retryAfterSeconds: 0 }),
    ProvisionAnswer.Ready({ instanceId: "npm:@acme/widget", outputs: {} }),
  ]);
  expect(e.Result.isSuccess(await outcome)).toBe(true);
  expect(calls.length).toBe(3);
});

test("gives up rather than wait past 10 minutes", async () => {
  const { outcome, calls } = run([ProvisionAnswer.InProgress({ retryAfterSeconds: 601 })]);
  const result = await outcome;
  expect(e.Result.isFailure(result) && result.failure.reason).toContain("after 10 minutes");
  expect(calls.length).toBe(1);
});

test("a refusal fails with the server's reason", async () => {
  const reason = "the organization jive-sh has no implementation configured for convex-deployment";
  const result = await run([ProvisionAnswer.Refused({ reason })]).outcome;
  expect(e.Result.isFailure(result) && result.failure.reason).toContain(reason);
});

test("an outside system needing a person fails with its page, without asking again", async () => {
  const { outcome, calls } = run([ProvisionAnswer.PersonNeeded({ reason: "npm wants a second factor", url: "https://www.npmjs.com/auth/x" })]);
  const result = await outcome;
  expect(e.Result.isFailure(result) && result.failure.reason).toContain("https://www.npmjs.com/auth/x");
  expect(calls.length).toBe(1);
});

test("a passkey approval fails naming the organization's passkey, without asking again", async () => {
  const unregistered = await run([
    ProvisionAnswer.PasskeyApproval({ reason: "npm asks", url: "https://www.npmjs.com/auth/x", rpId: "www.npmjs.com", maybePasskeyId: e.Option.none() }),
  ]).outcome;
  const approved = await run([
    ProvisionAnswer.PasskeyApproval({
      reason: "npm asks",
      url: "https://www.npmjs.com/auth/x",
      rpId: "www.npmjs.com",
      maybePasskeyId: e.Option.some("org-passkey"),
    }),
  ]).outcome;
  expect(e.Result.isFailure(unregistered) && unregistered.failure.reason).toContain("register the organization's passkey for www.npmjs.com");
  expect(e.Result.isFailure(approved) && approved.failure.reason).toContain("approve with the organization's passkey org-passkey");
});

test("with no session it calls nothing and says to sign the job in", async () => {
  const { outcome, calls } = run([ProvisionAnswer.Ready({ instanceId: "x", outputs: {} })], e.Option.none());
  const result = await outcome;
  expect(e.Result.isFailure(result) && result.failure.reason).toContain("jive user login --cicd");
  expect(calls.length).toBe(0);
});

/** Why it failed, or what it answered when it should have failed. */
const reasonOf = (result: e.Result.Result<unknown, { readonly reason: string }>): string =>
  e.Result.isFailure(result) ? result.failure.reason : `succeeded with ${JSON.stringify(result.success)}`;
const pipeline: NamedPipeline = { repository: { owner: "acme", name: "widget" }, maybeEnvironment: e.Option.some("latest") };
const ready = ProvisionAnswer.Ready({ instanceId: "npm:@acme/widget", outputs: { deployKey: "key" } });

test("outside a deploy job it asks the daemon for the pipeline named, and never the server itself", async () => {
  const { outcome, calls, daemonCalls } = run([ProvisionAnswer.InProgress({ retryAfterSeconds: 0 }), ready], e.Option.none(), e.Option.some(pipeline));
  const result = await outcome;
  expect(e.Result.isSuccess(result) && result.success).toEqual({ instanceId: "npm:@acme/widget", outputs: { deployKey: "key" } });
  const asked = { kind: "convex-deployment", instance: { name: "acme" }, pipeline };
  expect(daemonCalls).toEqual([asked, asked]);
  expect(calls).toEqual([]);
});

test("for a person, nothing is asked unless standard output is a pipe", async () => {
  const { outcome, daemonCalls } = run([ready], e.Option.none(), e.Option.some(pipeline), { stdoutIsPipe: false, daemonRuns: true });
  const result = await outcome;
  expect(reasonOf(result)).toContain("goes only to a pipe");
  expect(daemonCalls).toEqual([]);
});

test("a deploy job prints to whatever it is given, and asks the server, not the daemon", async () => {
  const { outcome, calls, daemonCalls } = run([ready], e.Option.some(session), e.Option.none(), { stdoutIsPipe: false, daemonRuns: true });
  expect(e.Result.isSuccess(await outcome)).toBe(true);
  expect(calls.length).toBe(1);
  expect(daemonCalls).toEqual([]);
});

test("a deploy job naming a pipeline is refused before anything is asked", async () => {
  const { outcome, calls, daemonCalls } = run([ready], e.Option.some(session), e.Option.some(pipeline));
  const result = await outcome;
  expect(reasonOf(result)).toContain("provisions for its own pipeline");
  expect([...calls, ...daemonCalls]).toEqual([]);
});

test("with no daemon running it says so", async () => {
  const result = await run([ready], e.Option.none(), e.Option.some(pipeline), { stdoutIsPipe: true, daemonRuns: false }).outcome;
  expect(reasonOf(result)).toContain("jive-daemon, which holds your session, is not running");
});

test("npm goes directly to the organization's CI gate without a pipeline session", async () => {
  const { outcome, calls, daemonCalls, orgCalls } = run(
    [ready],
    e.Option.none(),
    e.Option.none(),
    { stdoutIsPipe: false, daemonRuns: false },
    "connector-package-registry",
  );
  expect(e.Result.isSuccess(await outcome)).toBe(true);
  expect([...calls, ...daemonCalls]).toEqual([]);
  expect(orgCalls).toEqual([{ packageName: "@acme/widget", token: "test-token:jive-organization:acme" }]);
});

test("npm does not send a person's named pipeline to the main server", async () => {
  const { outcome, calls, daemonCalls, orgCalls } = run(
    [ready],
    e.Option.none(),
    e.Option.some(pipeline),
    { stdoutIsPipe: true, daemonRuns: true },
    "connector-package-registry",
  );
  expect(reasonOf(await outcome)).toContain("runs in the publishing job");
  expect([...calls, ...daemonCalls, ...orgCalls]).toEqual([]);
});
