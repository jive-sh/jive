import { expect, test } from "bun:test";
import * as e from "effect";
import { gitAuthorLookup, sameGitAuthorMember } from "./git-author";

const session = { sessionToken: "member-session-0123456789", expiresAt: 100 };
const connection = { mount: "forge", connectionId: "forge:c1", ref: "github.work", id: "work" };
const request = { session, organization: "acme", repository: "acme/widget", owner: "Acme", connection };
const author = { name: "François D’Arcy", email: "member+git@example.org" };
const resolved = { status: "resolved", author, mount: connection.mount, connectionId: connection.connectionId };
const reason = "private detail\u001b[31m\n" + session.sessionToken;
const unavailable = { status: "unavailable", code: "missing_name", missing: ["name"], reason };

function prepare(selection = request) {
  const result = gitAuthorLookup(selection);
  if (e.Result.isFailure(result)) throw new Error(result.failure);
  return result.success;
}

test("sends only the selected owner and canonical connection and returns only the exact author", () => {
  const lookup = prepare();
  expect(lookup.args).toEqual({ owner: "Acme", connection: "forge:c1" });
  expect(lookup.read({ ...resolved, author: { ...author, secret: reason }, extra: reason })).toEqual(e.Result.succeed(author));
});

test("separate connections on one organization cannot exchange authors", () => {
  const second = { ...connection, connectionId: "forge:c2" };
  const bot = { name: "build[bot]", email: "23+build[bot]@users.noreply.github.com" };
  const answer = { ...resolved, ...second, author: bot };
  const lookup = prepare({ ...request, connection: second });
  expect(lookup.args).toEqual({ owner: "Acme", connection: "forge:c2" });
  expect(lookup.read(answer)).toEqual(e.Result.succeed(bot));
  expect(e.Result.isFailure(lookup.read(resolved))).toBe(true);
  expect(e.Result.isFailure(prepare().read(answer))).toBe(true);
});

test("binds both sides of the lookup to the member token even when the saved expiry changes", () => {
  const refreshed = { ...session, expiresAt: 200 };
  const replacement = { ...session, sessionToken: "replacement-session" };
  expect(sameGitAuthorMember({ session, maybeCurrent: e.Option.some(refreshed) })).toBe(true);
  expect(sameGitAuthorMember({ session, maybeCurrent: e.Option.some(replacement) })).toBe(false);
  expect(sameGitAuthorMember({ session, maybeCurrent: e.Option.none() })).toBe(false);
});

test.each([{ token: "" }, { token: " " }, { token: "a\nb" }, { token: "a\u0000b" }, { token: "jive_org_ci.job.signature" }])(
  "refuses an invalid member credential even if both snapshots agree",
  ({ token }) => {
    const invalid = { ...session, sessionToken: token };
    expect(sameGitAuthorMember({ session: invalid, maybeCurrent: e.Option.some(invalid) })).toBe(false);
    expect(e.Result.isFailure(gitAuthorLookup({ ...request, session: invalid }))).toBe(true);
  },
);

test.each([
  { connectionId: "github.work" },
  { connectionId: "forge:" },
  { connectionId: ":c1" },
  { connectionId: "forge: " },
  { connectionId: "forge:c1\n" },
  { connectionId: "forge:c1\u202e" },
  { connectionId: "forge:c1:c2" },
  { connectionId: "other:c1" },
  { connectionId: "Forge:c1" },
  { connectionId: "forge:" + session.sessionToken },
  { connectionId: "forge:jive_org_private" },
])("rejects a noncanonical, unsafe or off-mount selection", ({ connectionId }) => {
  const result = gitAuthorLookup({ ...request, connection: { ...connection, connectionId } });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(JSON.stringify(result)).not.toContain(session.sessionToken);
});

test.each([
  { owner: "*" },
  { owner: "other" },
  { organization: "" },
  { organization: "secret\u001b[31m" },
  { organization: session.sessionToken },
  { repository: "acme/secret\n" },
  { repository: "acme/" + session.sessionToken },
  { repository: "acme/ghp_secret" },
  { repository: "acme/other/widget" },
])("refuses invalid targets without echoing them", (change) => {
  const result = gitAuthorLookup({ ...request, ...change });
  if (e.Result.isSuccess(result)) throw new Error("Accepted an unsafe target");
  expect(result.failure).not.toContain("secret");
  expect(result.failure).not.toContain(session.sessionToken);
});

test.each([
  { code: "missing_name", missing: ["name"], message: "no name" },
  { code: "missing_email", missing: ["email"], message: "no email address" },
  { code: "missing_author", missing: ["name", "email"], message: "no name or email address" },
  { code: "unverified_email", missing: ["email"], message: "no verified email address" },
  { code: "unsupported_connector", missing: [], message: "connector cannot supply" },
  { code: "provider_unavailable", missing: [], message: "Git host could not supply" },
])("explains $code locally without quoting a provider", ({ code, missing, message }) => {
  const lookup = prepare();
  const result = lookup.read({ ...unavailable, code, missing });
  expect(result).toEqual(lookup.read({ ...unavailable, code, missing, reason: "a different explanation" }));
  if (e.Result.isSuccess(result)) throw new Error("Accepted an unavailable author");
  expect(result.failure.kind).toBe("unavailable");
  for (const detail of [request.repository, connection.connectionId, message, "another eligible connection", "retry"]) {
    expect(result.failure.reason).toContain(detail);
  }
  expect(result.failure.reason).not.toContain("private detail");
  expect(result.failure.reason).not.toContain(session.sessionToken);
  expect(result.failure.reason).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
});

test("distinguishes refusal from transport failure and missing data", () => {
  const lookup = prepare();
  const result = lookup.read({ status: "refused", reason });
  if (e.Result.isSuccess(result)) throw new Error("Accepted a refusal");
  expect(result.failure.kind).toBe("refused");
  expect(result.failure.reason).toContain("refused");
  expect(result.failure.reason).toContain(request.repository);
  expect(result.failure.reason).toContain(connection.connectionId);
  expect(result.failure.reason).not.toContain("private detail");
  expect(result.failure.reason).not.toContain(session.sessionToken);
  expect(lookup.failed.kind).toBe("failed");
  expect(lookup.failed.reason).toContain("lookup failed");
});

test.each([
  { problem: "alias", reply: { ...resolved, connectionId: connection.ref } },
  { problem: "different mount", reply: { ...resolved, mount: "other" } },
  { problem: "missing mount", reply: { status: "resolved", author, connectionId: connection.connectionId } },
  { problem: "missing author", reply: { ...resolved, author: {} } },
  { problem: "unknown status", reply: { ...resolved, status: "found" } },
  { problem: "no discriminator", reply: { status: "unavailable", reason } },
  { problem: "unknown code", reply: { ...unavailable, code: "other" } },
  { problem: "non-string reason", reply: { ...unavailable, reason: 1 } },
  { problem: "absent fields", reply: { ...unavailable, missing: [] } },
  { problem: "contradictory fields", reply: { ...unavailable, missing: ["email"] } },
  { problem: "duplicate fields", reply: { ...unavailable, missing: ["name", "name"] } },
  { problem: "unknown field", reply: { ...unavailable, missing: ["password"] } },
])("fails closed on $problem", ({ reply }) => {
  const lookup = prepare();
  expect(lookup.read(reply)).toEqual(e.Result.fail(lookup.failed));
});

test.each([
  { name: "" },
  { name: " " },
  { name: " A" },
  { name: "A <B>" },
  { name: "A\u0000B" },
  { name: "A\u202eB" },
  { name: "A\u2028B" },
  { name: session.sessionToken },
  { name: "jive_org_private" },
  { email: "" },
  { email: "a@" },
  { email: "@example.org" },
  { email: "a@b@c" },
  { email: "a b@example.org" },
  { email: "a@example.org " },
  { email: "a\u001b@example.org" },
  { email: "a\u200b@example.org" },
  { email: session.sessionToken + "@example.org" },
  { email: "ghp_secret@example.org" },
  { email: 42 },
])("refuses malformed, credential-bearing or normalized author fields", (change) => {
  const lookup = prepare();
  expect(lookup.read({ ...resolved, author: { ...author, ...change } })).toEqual(e.Result.fail(lookup.failed));
});
