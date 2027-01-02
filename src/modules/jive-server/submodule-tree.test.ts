import { expect, test } from "bun:test";
import * as e from "effect";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { OnResultValue } from "./organization-connectors";
import { submoduleTree, type SubmoduleRead, type SubmoduleReply } from "./submodule-tree";

const session = { sessionToken: "private-member-session", expiresAt: 100 };
const target = { organization: "studio", repo: new RepoIdentifier("acme", "widget") };
const connection = { status: "active", source: "binding", mount: "work", connectionId: "work:c1", ref: "github.team" } as const;
const selected = { target, connection };
const resolved = { source: "explicit", mount: "work", connectionId: "work:c1", connector: "github", id: "team", ref: "github.team" } as const;
const tip = "a".repeat(40);
const revision = "b".repeat(40);
const child = { path: "packages/two words", repository: "Other/child", commit: revision };
const empty = { status: "complete", commit: tip, submodules: [] } as const;
type Answer = Extract<SubmoduleReply, { status: "answered" }>;
const answered = (result: Answer["result"]): Answer => ({ status: "answered", connection: resolved, result });
const read: SubmoduleRead = {
  ...target,
  session,
  maybeCurrent: e.Option.some({ ...session, expiresAt: 200 }),
  maybeSelected: e.Option.some(selected),
  maybeCommit: e.Option.none(),
  reply: answered(empty),
};

function expectFailure(input: SubmoduleRead, message: string) {
  const result = submoduleTree(input);
  expect(result).toMatchObject({ _tag: "Failure", failure: { cause: expect.stringContaining(message), fix: expect.any(String) } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(JSON.stringify(result)).not.toContain(child.path);
}

test("an empty clone keeps its resolved head when only the personal session expiry changed", () => {
  expect(submoduleTree(read)).toEqual(e.Result.succeed({ ...target, complete: true, commit: tip, gitlinks: [] }));
});

test("an exact read returns only the planner fields and preserves each direct path, identity and commit", () => {
  const sibling = { path: "packages/second", repository: "acme/widget-tools", commit: "c".repeat(40) };
  const reply = answered({ ...empty, submodules: [child, sibling] });
  const result = submoduleTree({ ...read, maybeCommit: e.Option.some(tip), reply });
  expect(result).toEqual(
    e.Result.succeed({
      ...target,
      complete: true,
      commit: tip,
      gitlinks: [
        { path: child.path, repo: new RepoIdentifier("Other", "child"), commit: revision },
        { path: sibling.path, repo: new RepoIdentifier("acme", "widget-tools"), commit: sibling.commit },
      ],
    }),
  );
  expectFailure({ ...read, maybeCommit: e.Option.some(revision), reply }, "inconsistent");
});

const reason = "private provider details\n\u001b[31m" + session.sessionToken;

test("missing and incomplete answers, refusals and challenges are distinct from an empty tree and redact the provider response", () => {
  expectFailure({ ...read, reply: answered({ status: "missing" }) }, "not found");
  expectFailure({ ...read, reply: answered({ status: "incomplete", reason }) }, "incomplete");
  expectFailure({ ...read, reply: { status: "refused", reason, connection: e.Option.none() } }, "refused");
  const reply = e.Schema.decodeUnknownSync(OnResultValue)({
    status: "two_factor_required",
    connection: resolved,
    challengeId: "private-challenge",
    challengeNonce: "private-nonce",
    actor: "human",
    argsHash: "private-hash",
    reason,
    provider: "git-host",
    resourceType: "repository",
    connectorMount: connection.mount,
    instance: "acme/widget",
    permission: "read",
    functionName: "submodules",
    actionLabel: "Read",
    resourceTypeLabel: "Repository",
    targetLabel: "acme/widget",
    changeSummary: "Read tree",
    expiresAt: 300,
  });
  if (reply.status !== "two_factor_required") throw new Error("Expected an approval challenge");
  expectFailure({ ...read, reply }, "requires approval");
});

test("a changed, missing or non-personal session cannot supply a tree", () => {
  expectFailure({ ...read, maybeCurrent: e.Option.none() }, "personal sign-in");
  expectFailure({ ...read, maybeCurrent: e.Option.some({ ...session, sessionToken: "private-replacement" }) }, "personal sign-in");
  for (const sessionToken of ["", " ", "private\n", "jive_org_private"]) {
    const invalid = { ...session, sessionToken };
    expectFailure({ ...read, session: invalid, maybeCurrent: e.Option.some(invalid) }, "personal sign-in");
  }
});

test("the explicit selection belongs to this exact organization and repository", () => {
  expectFailure({ ...read, maybeSelected: e.Option.none() }, "selected connection");
  for (const other of [
    { ...target, organization: "games" },
    { ...target, repo: new RepoIdentifier("acme", "child") },
  ]) {
    expectFailure({ ...read, maybeSelected: e.Option.some({ target: other, connection }) }, "selected connection");
  }
});

test.each([
  { name: "default", change: { source: "default" as const } },
  { name: "binding", change: { source: "binding" as const } },
  { name: "component", change: { connectionId: "work:c2" } },
  { name: "mount", change: { mount: "other" } },
  { name: "alias", change: { ref: "github.personal" } },
  { name: "connector", change: { connector: "other" } },
  { name: "id", change: { id: "personal" } },
])("rejects a changed $name in the resolved connection", ({ change }) => {
  const reply = { ...answered(empty), connection: { ...resolved, ...change } };
  expectFailure({ ...read, reply }, "selected connection");
});

test("matching echoes cannot make a non-GitHub or malformed selection valid", () => {
  for (const change of [
    { ref: "other.team" },
    { connectionId: "github.team" },
    { connectionId: "work:" },
    { connectionId: "work:c1:c2" },
    { connectionId: "personal:c1" },
    { connectionId: "work:c1\n" },
    { ref: "github." },
    { ref: "github.team\n" },
    { ref: "github.ghp_private" },
    { ref: "github." + session.sessionToken },
  ]) {
    const invalid = { ...connection, ...change };
    const reply = { ...answered(empty), connection: { ...resolved, ...change } };
    expectFailure({ ...read, maybeSelected: e.Option.some({ target, connection: invalid }), reply }, "selected connection");
  }
});

test("discovery fields cannot turn a mixed resolver result into an active selection", () => {
  const mixed = { ...connection, id: resolved.id, connector: resolved.connector };
  expectFailure({ ...read, maybeSelected: e.Option.some({ target, connection: mixed }) }, "selected connection");
});

test("only exact nonzero lowercase GitHub commit IDs can enter the plan", () => {
  for (const commit of ["main", "a".repeat(39), "0".repeat(40), "a".repeat(64), tip.toUpperCase(), tip + "\n"]) {
    const reply = answered({ ...empty, commit });
    expectFailure({ ...read, reply }, "inconsistent");
    expectFailure({ ...read, maybeCommit: e.Option.some(commit), reply }, "inconsistent");
    expectFailure({ ...read, reply: answered({ ...empty, submodules: [{ ...child, commit }] }) }, "inconsistent");
  }
});

test.each([
  { path: "" },
  { path: "." },
  { path: ".." },
  { path: "/root" },
  { path: "a//b" },
  { path: "a/" },
  { path: "a/./b" },
  { path: "a/../b" },
  { path: "a/.Git/config" },
  { path: "git~1/config" },
  { path: "a/.git./b" },
  { path: "C:/work" },
  { path: "a\\b" },
  { path: "a\0b" },
  { path: "a\nb" },
  { path: "a\u202eb" },
  { path: "a/nul.txt" },
  { path: "a/COM¹" },
  { path: "a/.. /b" },
  { path: session.sessionToken },
])("rejects an unsafe second path ($path) without exposing the first child", ({ path }) => {
  expectFailure({ ...read, reply: answered({ ...empty, submodules: [child, { ...child, path }] }) }, "inconsistent");
});

test("duplicate, overlapping and equivalent direct paths fail in either order", () => {
  for (const path of [child.path, "Packages", child.path.toUpperCase(), child.path + "/nested"]) {
    const other = { ...child, path };
    for (const submodules of [
      [child, other],
      [other, child],
    ]) {
      expectFailure({ ...read, reply: answered({ ...empty, submodules }) }, "inconsistent");
    }
  }
  const submodules = [
    { ...child, path: "café" },
    { ...child, path: "cafe\u0301" },
  ];
  expectFailure({ ...read, reply: answered({ ...empty, submodules }) }, "inconsistent");
});

test.each([
  { repository: "acme" },
  { repository: "/repo" },
  { repository: "acme/" },
  { repository: "acme/.." },
  { repository: "acme/.git" },
  { repository: "acme/widget.git" },
  { repository: "acme/widget/" },
  { repository: "acme/widget/other" },
  { repository: "acme--labs/repo" },
  { repository: "a@b/repo" },
  { repository: "git@github.com:a/b" },
  { repository: "https://github.com/a/b" },
  { repository: "evil.com/a" },
  { repository: "acme/a%2Fb" },
  { repository: "acme/a?b" },
  { repository: "acme/a#b" },
  { repository: "acme/a\n" },
  { repository: "acme/" + "x".repeat(101) },
  { repository: "acme/" + session.sessionToken },
])("rejects a noncanonical or sensitive child repository ($repository)", ({ repository }) => {
  const reply = answered({ ...empty, submodules: [child, { ...child, path: "second", repository }] });
  expectFailure({ ...read, reply }, "inconsistent");
});

test("unsafe parent identities never reach a diagnostic", () => {
  const invalidRepos = [new RepoIdentifier("acme", "widget/other"), new RepoIdentifier("acme", session.sessionToken), new RepoIdentifier("a--b", "private")];
  for (const repo of invalidRepos) {
    const invalid = { ...target, repo };
    expectFailure({ ...read, ...invalid, maybeSelected: e.Option.some({ target: invalid, connection }) }, "identify the repository");
  }
});
