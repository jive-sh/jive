import { expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import type { TwoFactorChallengeSummary } from "jive-abstract-organization/app/two-factor/tables.js";
import { modules } from "@/modules";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { deriveOrgSessionToken } from "./org-session-token";
import { approvalReviewUrl, type OrganizationChallengeState, type PendingOrganizationChallenge } from "./organization-two-factor";

const deployment = "https://acme-org.convex.cloud";
const session = { sessionToken: "person-session-secret", expiresAt: 2_000_000_000_000 };
const pending = {
  challengeId: "tfa_9a0481df-a63a-4d10-b670-9d4cf4207506",
  actor: "human",
  requestedBy: "account:alice",
  actionLabel: "Commit source",
  resourceTypeLabel: "Repository",
  targetLabel: "acme/site",
  changeSummary: "Update README.md",
  status: "pending",
  createdAt: 1_800_000_000_000,
  serverNow: 1_800_000_001_000,
  expiresAt: 1_800_000_060_000,
} satisfies PendingOrganizationChallenge;

const summary = {
  ...pending,
  challengeNonce: "private-nonce",
  webAuthnChallenge: "private-challenge",
  argsHash: "private-digest",
  provider: "git-host",
  resourceType: "repository",
  module: "repositories",
  connectorMount: "github",
  instance: "acme/site",
  permission: "write",
  functionName: "commitSource",
  deviceId: "private-device",
} satisfies TwoFactorChallengeSummary;

async function listPending(response: Response) {
  const { requests, layer } = fakeServers((request) => {
    if (request.url === convexUrl + "/api/query") {
      return convexSuccess([{ name: "acme", convexServer: { hosting: "managed", url: deployment } }]);
    }
    if (request.url === deployment + "/api/query") return response;
    throw new Error("Unexpected route while listing pending challenges");
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).listPendingOrganizationChallenges({ session, organization: "acme" });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  return { result, requests };
}

test("queries as the member with only an organization session and returns only list fields in server order", async () => {
  const agent = {
    ...pending,
    actor: "agent",
    requestedBy: "workflow:build",
    challengeId: "tfa_bee45b2f-d28b-4516-bd74-2cb27fa4ed50",
  } satisfies PendingOrganizationChallenge;
  const { requests, result } = await listPending(convexSuccess([{ ...summary, ...agent, workflow: "build" }, summary]));
  expect(result).toEqual(e.Result.succeed([agent, pending]));
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, "acme");
  expect(requests.map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    { path: "twoFactor:listPending", args: { sessionToken } },
  ]);
  expect(requests.map(({ url, maybeAuthorization }) => ({ url, maybeAuthorization }))).toEqual([
    { url: convexUrl + "/api/query", maybeAuthorization: e.Option.none() },
    { url: deployment + "/api/query", maybeAuthorization: e.Option.none() },
  ]);
});

test("a valid empty list is distinct from a refusal", async () => {
  expect((await listPending(convexSuccess([]))).result).toEqual(e.Result.succeed([]));
  const { result, requests } = await listPending(Response.json({ status: "error", errorMessage: "Membership required" }));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:listPending" })));
  expect(requests).toHaveLength(2);
});

test.each([
  { name: "non-array", value: summary },
  { name: "unknown actor", value: [{ ...summary, actor: "pipeline" }] },
  { name: "missing server clock", value: [e.Record.remove(summary, "serverNow")] },
  { name: "expired at server time", value: [{ ...summary, expiresAt: summary.serverNow }] },
  { name: "invalid creation time", value: [{ ...summary, createdAt: summary.serverNow + 1 }] },
  { name: "invalid timestamp", value: [{ ...summary, expiresAt: Number.MAX_SAFE_INTEGER }] },
  { name: "decided challenge in a mixed list", value: [summary, { ...summary, status: "approved" }] },
  { name: "malformed identifier", value: [{ ...summary, challengeId: "tfa_" }] },
  { name: "blank target", value: [{ ...summary, targetLabel: "   " }] },
  { name: "terminal escape", value: [{ ...summary, changeSummary: "\u001b[2J" }] },
  { name: "bidirectional override", value: [{ ...summary, requestedBy: "account:\u202ealice" }] },
])("rejects the entire reply for $name without quoting it", async ({ value }) => {
  const { result } = await listPending(convexSuccess(value));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:listPending" })));
  expect(JSON.stringify(result)).not.toContain(summary.challengeNonce);
});

test("refuses an echoed organization credential before returning a display field", async () => {
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, "acme");
  const { result } = await listPending(convexSuccess([{ ...summary, changeSummary: sessionToken }]));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:listPending" })));
  expect(JSON.stringify(result)).not.toContain(sessionToken);
});

async function deny(response: Response) {
  const { requests, layer } = fakeServers((request) => {
    if (request.url === convexUrl + "/api/query") {
      return convexSuccess([{ name: "acme", convexServer: { hosting: "managed", url: deployment } }]);
    }
    if (request.url === deployment + "/api/query") return convexSuccess([summary]);
    if (request.url === deployment + "/api/mutation") return response;
    throw new Error("Unexpected denial route");
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        // A warm URL cache must never trigger a second decision after an ambiguous response.
        yield* server.listPendingOrganizationChallenges({ session, organization: "acme" });
        yield* server.denyOrganizationChallenge({ session, organization: "acme", challengeId: pending.challengeId });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  return { result, requests };
}

test("denies exactly the selected challenge with the derived member session and discards the returned secrets", async () => {
  const { result, requests } = await deny(convexSuccess({ ...summary, status: "denied" }));
  expect(e.Result.getOrThrow(result)).toBeUndefined();
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, "acme");
  expect(requests.map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    { path: "twoFactor:listPending", args: { sessionToken } },
    { path: "twoFactor:deny", args: { sessionToken, challengeId: pending.challengeId } },
  ]);
  const denial = e.Option.getOrThrow(e.Array.last(requests));
  expect(denial).toMatchObject({ url: deployment + "/api/mutation", redirect: "error", maybeAuthorization: e.Option.none() });
});

test.each([
  { name: "another challenge", reply: () => convexSuccess({ ...summary, status: "denied", challengeId: "tfa_b1742aa1-5f58-476a-807a-80ac9aee74ab" }) },
  { name: "approved", reply: () => convexSuccess({ ...summary, status: "approved" }) },
  { name: "pending", reply: () => convexSuccess(summary) },
  { name: "malformed", reply: () => convexSuccess({ status: "denied" }) },
  { name: "refused", reply: () => Response.json({ status: "error", errorMessage: "The request has expired" }) },
])("a $name response never confirms or replays the denial", async ({ reply }) => {
  const { result, requests } = await deny(reply());
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:deny" })));
  expect(requests.map((request) => convexCall(request).path)).toEqual(["organizations:list", "twoFactor:listPending", "twoFactor:deny"]);
  expect(JSON.stringify(result)).not.toContain(summary.webAuthnChallenge);
});

async function lookupChallenge(challengeId: string, response: Response) {
  const { requests, layer } = fakeServers((request) => {
    if (request.url === convexUrl + "/api/query") {
      return convexSuccess([{ name: "acme", convexServer: { hosting: "managed", url: deployment } }]);
    }
    if (request.url === deployment + "/api/query") return response;
    throw new Error("Unexpected route while reading challenge status");
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).getOrganizationChallenge({ session, organization: "acme", challengeId });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(layer))),
    ),
  );
  return { result, requests };
}

test("reads a challenge status with the derived member session and strips private cryptographic fields", async () => {
  const approvedSummary = {
    ...summary,
    status: "approved" as const,
    serverNow: summary.expiresAt - 5_000,
    decidedBy: "account:alice",
    decidedAt: summary.serverNow,
    verificationMethod: "passkey" as const,
    verificationCredentialId: "private-cred",
  } satisfies TwoFactorChallengeSummary;
  const { result, requests } = await lookupChallenge(pending.challengeId, convexSuccess({ status: "found", challenge: approvedSummary }));
  expect(result).toEqual(
    e.Result.succeed({
      status: "found",
      challenge: {
        ...pending,
        status: "approved",
        serverNow: approvedSummary.serverNow,
      } satisfies OrganizationChallengeState,
    }),
  );
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, "acme");
  expect(requests.map(convexCall)).toEqual([
    { path: "organizations:list", args: { sessionToken: session.sessionToken } },
    { path: "twoFactor:getChallenge", args: { sessionToken, challengeId: pending.challengeId } },
  ]);
  expect(JSON.stringify(result)).not.toContain("private-");
});

test("decodes missing and server-clock-expired challenge lookups cleanly", async () => {
  const missing = await lookupChallenge(pending.challengeId, convexSuccess({ status: "missing" }));
  expect(missing.result).toEqual(e.Result.succeed({ status: "missing" }));

  const expiredPending = { ...summary, status: "pending" as const, serverNow: summary.expiresAt + 1_000 } satisfies TwoFactorChallengeSummary;
  const expired = await lookupChallenge(pending.challengeId, convexSuccess({ status: "found", challenge: expiredPending }));
  expect(expired.result).toEqual(
    e.Result.succeed({
      status: "found",
      challenge: {
        ...pending,
        status: "pending",
        serverNow: expiredPending.serverNow,
      } satisfies OrganizationChallengeState,
    }),
  );
});

test("rejects malformed challenge IDs before contacting any server", async () => {
  const { result, requests } = await lookupChallenge("not-a-challenge-id", convexSuccess({ status: "missing" }));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:getChallenge" })));
  expect(requests).toEqual([]);
});

test.each([
  { name: "mismatched challenge ID", value: { status: "found", challenge: { ...summary, challengeId: "tfa_b1742aa1-5f58-476a-807a-80ac9aee74ab" } } },
  { name: "unknown status", value: { status: "found", challenge: { ...summary, status: "cancelled" } } },
  { name: "invalid creation clock", value: { status: "found", challenge: { ...summary, createdAt: summary.serverNow + 1 } } },
  { name: "non-positive TTL", value: { status: "found", challenge: { ...summary, expiresAt: summary.createdAt } } },
  { name: "control character in display field", value: { status: "found", challenge: { ...summary, actionLabel: "Deploy\u001b[31m" } } },
  { name: "unexpected shape", value: summary },
])("rejects invalid getChallenge reply for $name without leaking secrets", async ({ value }) => {
  const { result } = await lookupChallenge(pending.challengeId, convexSuccess(value));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:getChallenge" })));
  expect(JSON.stringify(result)).not.toContain(summary.challengeNonce);
  expect(JSON.stringify(result)).not.toContain(summary.webAuthnChallenge);
});

test("refuses an echoed organization credential in getChallenge", async () => {
  const sessionToken = await deriveOrgSessionToken(session.sessionToken, "acme");
  const { result } = await lookupChallenge(pending.challengeId, convexSuccess({ status: "found", challenge: { ...summary, targetLabel: sessionToken } }));
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", call: "twoFactor:getChallenge" })));
  expect(JSON.stringify(result)).not.toContain(sessionToken);
});

test("builds the Jive App approvals review URL with encoded organization and request parameters", () => {
  expect(approvalReviewUrl({ organization: "jive-sh", challengeId: pending.challengeId })).toBe(
    `https://jive.sh/approvals?organization=jive-sh&request=${pending.challengeId}`,
  );
});
