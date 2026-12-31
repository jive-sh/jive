import { describe, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, type IJiveServer, type JiveServerError } from "@/modules/jive-server/interface";
import type { PendingOrganizationChallenge } from "@/modules/jive-server/organization-two-factor";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { jive } from "@/program";

const session = { sessionToken: "private-session", expiresAt: 2_100_000_000_000 };
const pending = {
  challengeId: "tfa_9a0481df-a63a-4d10-b670-9d4cf4207506",
  status: "pending",
  actor: "human",
  requestedBy: "account:alice",
  actionLabel: "Deploy",
  resourceTypeLabel: "Service",
  targetLabel: "Checkout",
  changeSummary: "Deploy Checkout to production",
  createdAt: 1_699_999_990_000,
  serverNow: 1_700_000_000_000,
  expiresAt: 1_700_000_042_001,
} satisfies PendingOrganizationChallenge;

type Mode = "user" | "pipeline" | "signedOut";
type Reply = e.Result.Result<ReadonlyArray<PendingOrganizationChallenge>, JiveServerError>;

const runList = (mode: Mode, reply: Reply, ...extra: ReadonlyArray<string>) => runCommand(mode, reply, ["list", ...extra]);

async function runCommand(mode: Mode, reply: Reply, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) {
  const calls: Array<Parameters<IJiveServer["listPendingOrganizationChallenges"]>[0]> = [];
  const decisions: Array<Parameters<IJiveServer["denyOrganizationChallenge"]>[0]> = [];
  let personalReads = 0;
  const lines: Array<string> = [];
  const output = () =>
    e.Sink.forEach((chunk: string | Uint8Array) =>
      e.Effect.sync(() => {
        lines.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      }),
    );
  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.catchTags({
        NotLoggedInError: (error) => error.report(),
        BadPreconditionsError: (error) => error.report(),
        UsageError: (error) => error.report(),
      }),
      e.Effect.provide(
        SessionImpl.mockLayer({
          *currentUser() {
            personalReads += 1;
            return mode === "user" ? e.Option.some(session) : e.Option.none();
          },
          *currentPipeline() {
            return mode === "pipeline" ? e.Option.some(session) : e.Option.none();
          },
        }),
      ),
      e.Effect.provide(
        JiveServerImpl.mockLayer({
          *denyOrganizationChallenge(input) {
            decisions.push(input);
            if (e.Result.isFailure(reply)) return yield* reply.failure;
          },
          *listPendingOrganizationChallenges(input) {
            calls.push(input);
            if (e.Result.isFailure(reply)) return yield* reply.failure;
            return reply.success;
          },
        }),
      ),
      e.Effect.provide(
        OSPlatformImpl.mockLayer({
          *readEnv(name) {
            return e.Record.get(env, name);
          },
        }),
      ),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(OSPlatformImpl.Layer),
      e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(["org", "acme", "two-factor", ...args]), stdout: output, stderr: output })),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            lines.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );
  const text = lines.join("\n");
  expect(text).not.toContain(session.sessionToken);
  return { exit, text, calls, decisions, personalReads };
}

describe("jive org <organization> two-factor list", () => {
  test("lists only display fields in server order and uses the server clock", async () => {
    const request = { ...pending, challengeNonce: "private-nonce", webAuthnChallenge: "private-proof", argsHash: "private-hash" };
    const agent = {
      ...pending,
      actor: "agent",
      requestedBy: "workflow:build",
      challengeId: "tfa_b1742aa1-5f58-476a-807a-80ac9aee74ab",
      expiresAt: pending.serverNow + 1,
    } satisfies PendingOrganizationChallenge;
    const { exit, text, calls } = await runList("user", e.Result.succeed([request, agent]));
    expect(e.Exit.isSuccess(exit)).toBe(true);
    expect(calls).toEqual([{ session, organization: "acme" }]);
    expect(text).toBe(`Request  ${pending.challengeId}
From     Person
Action   Deploy
Resource Service
Target   Checkout
Change   Deploy Checkout to production
Expires  in 43s

Request  ${agent.challengeId}
From     Agent
Action   Deploy
Resource Service
Target   Checkout
Change   Deploy Checkout to production
Expires  in 1s`);
  });

  test("reports an empty list only after a successful read", async () => {
    const { exit, text, calls } = await runList("user", e.Result.succeed([]));
    expect(e.Exit.isSuccess(exit)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(text).toBe("No pending two-factor requests");
  });

  test("requires a signed-in person before contacting the organization", async () => {
    const signedOut = await runList("signedOut", e.Result.succeed([]));
    expect(e.Exit.isFailure(signedOut.exit)).toBe(true);
    expect(signedOut.calls).toEqual([]);
    expect(signedOut.text).toContain("jive user login");
    const pipeline = await runList("pipeline", e.Result.succeed([]));
    expect(e.Exit.isFailure(pipeline.exit)).toBe(true);
    expect(pipeline.calls).toEqual([]);
    expect(pipeline.text).toContain("CI jobs cannot list two-factor requests");
  });

  test("rejects extra words before requesting a list", async () => {
    const { exit, calls, text } = await runList("user", e.Result.succeed([]), "approve");
    expect(e.Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
    expect(text).toContain("list takes no arguments");
  });

  test.each([
    {
      name: "refusal",
      failure: new JiveServerRefused({ call: "twoFactor:listPending", reason: "private-reason" }),
      expected: "Check your organization access",
    },
    {
      name: "network failure",
      failure: new JiveServerUnreachable({ call: "twoFactor:listPending", url: "https://private-host", transportFailure: "private-detail" }),
      expected: "Check your connection",
    },
  ])("reports a $name without leaking server details or retrying", async ({ failure, expected }) => {
    const { exit, calls, text } = await runList("user", e.Result.fail(failure));
    expect(e.Exit.isFailure(exit)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(text).toContain(expected);
    expect(text).not.toContain("private-");
    expect(text).not.toContain("No pending");
  });
});

describe("jive org <organization> two-factor deny <challenge-id>", () => {
  test("only denies the selected request and prints its ID", async () => {
    const result = await runCommand("user", e.Result.succeed([]), ["deny", pending.challengeId]);
    expect(e.Exit.isSuccess(result.exit)).toBe(true);
    expect(result.calls).toEqual([]);
    expect(result.decisions).toEqual([{ session, organization: "acme", challengeId: pending.challengeId }]);
    expect(result.text).toBe(`Denied request ${pending.challengeId}`);
  });

  test("requires exactly one well-formed identifier before reading any session", async () => {
    for (const args of [[], ["bad-id"], [pending.challengeId, "extra"]]) {
      const result = await runCommand("user", e.Result.succeed([]), ["deny", ...args]);
      expect(e.Exit.isFailure(result.exit)).toBe(true);
      expect(result.personalReads).toBe(0);
      expect(result.decisions).toEqual([]);
      expect(result.text).toContain("Give exactly one challenge ID");
    }
  });

  test("a signed-out user or legacy pipeline cannot deny", async () => {
    for (const mode of ["signedOut", "pipeline"] as const) {
      const result = await runCommand(mode, e.Result.succeed([]), ["deny", pending.challengeId]);
      expect(e.Exit.isFailure(result.exit)).toBe(true);
      expect(result.decisions).toEqual([]);
    }
  });

  test.each([
    { name: "Actions job", key: "GITHUB_ACTIONS", value: "true" },
    { name: "OIDC request URL", key: "ACTIONS_ID_TOKEN_REQUEST_URL", value: "https://example.invalid" },
    { name: "OIDC request token", key: "ACTIONS_ID_TOKEN_REQUEST_TOKEN", value: "private-request-token" },
  ])("$name excludes saved personal credentials from both commands", async ({ key, value }) => {
    for (const args of [["list"], ["deny", pending.challengeId]]) {
      const result = await runCommand("user", e.Result.succeed([]), args, { [key]: value });
      expect(e.Exit.isFailure(result.exit)).toBe(true);
      expect(result.personalReads).toBe(0);
      expect(result.calls).toEqual([]);
      expect(result.decisions).toEqual([]);
      expect(result.text).toContain("CI jobs cannot");
      expect(result.text).not.toContain("private-");
    }
  });

  test("an uncertain result advises a fresh list without disclosing server details or deciding again", async () => {
    const error = new JiveServerUnreachable({ call: "twoFactor:deny", url: "https://private-host", transportFailure: "private-detail" });
    const result = await runCommand("user", e.Result.fail(error), ["deny", pending.challengeId]);
    expect(e.Exit.isFailure(result.exit)).toBe(true);
    expect(result.decisions).toHaveLength(1);
    expect(result.text).toContain("jive org acme two-factor list");
    expect(result.text).not.toContain("private-");
    expect(result.text).not.toContain("Denied request");
  });
});
