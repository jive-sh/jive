import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { organizationPublicKeyFile } from "@/jive-home";
import { repositoryChoices, resolveRepositoryOrganizations } from "@/modules/organizations/resolve-repositories";
import { sshInvocation, sshKeygenInvocation } from "@/modules/ssh-wrappers/command-line";
import { signingRoute, transportRoute } from "@/modules/ssh-wrappers/organization-invocation";
import { OrganizationGitProvider, type OrganizationCheckoutInput } from "./organization-provider";
import { checkoutHost, type GitSetupMatch, type GitTarget, type IOrganizationGitSession } from "./organization-provider-contract";

const accountId = "person-1";
const root = { owner: "Team", name: "Root" };
const child = { owner: "team", name: "child" };
const leaf = { owner: "team", name: "leaf" };
const absent = { owner: "team", name: "absent" };
const author = { name: "Ada Author", email: "ada@acme.example" };
const maintainer = { name: "Mo Maintainer", email: "mo@acme.example" };
const key = (byte: number) => "ssh-ed25519 " + Buffer.concat([
  Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, byte),
]).toString("base64");
const publicKey = key(1);
const directory = ["acme", "studio"].map(name => ({ name, codeRepositories: [] }));
const input: OrganizationCheckoutInput = { repositories: [root], fetches: [], directory, maxDepth: 16 };
const primary: GitSetupMatch = {
  host: checkoutHost, id: "team/root", immutableId: "100", ownerImmutableId: "51",
  organization: "acme", organizationId: "org-1", accountId, connectionId: "forge:a",
  observationId: "a".repeat(64), url: "git@github.com:team/root.git",
};
const secondary = { ...primary, connectionId: "forge:b", observationId: "b".repeat(64) };
const nested = { ...primary, id: "team/child", immutableId: "101", observationId: "c".repeat(64), url: "git@github.com:team/child.git" };
const other = { ...nested, organization: "studio", organizationId: "org-2", observationId: "d".repeat(64) };
const deep = { ...primary, id: "team/leaf", immutableId: "102", observationId: "e".repeat(64), url: "git@github.com:team/leaf.git" };
const head = "1".repeat(40);
const pin = "2".repeat(40);
const secondPin = "3".repeat(40);
const link = (match: GitSetupMatch, commit: string) => ({ id: match.id, host: match.host, commit });
type TreeRequest = Parameters<IOrganizationGitSession["checkoutTree"]>[0];
type AuthorRequest = Parameters<IOrganizationGitSession["commitIdentity"]>[0];
const allowed = (match: GitSetupMatch) => ({
  status: "authorized", match, publicKey: match.organization === "acme" ? publicKey : key(2), signing: true, transport: true,
});

class Session implements IOrganizationGitSession {
  accountId = accountId;
  current = true;
  outage: "directory" | "tree" | "recheck" | undefined;
  matches = [primary];
  readonly batches: Array<ReadonlyArray<GitTarget>> = [];
  readonly authors: AuthorRequest[] = [];
  readonly checks: GitSetupMatch[] = [];
  readonly trees: TreeRequest[] = [];
  answer: (target: GitTarget) => unknown = target => {
    const matches = this.matches.filter(match => match.id === target.id);
    return matches.length ? { ...target, complete: true, status: "matched", matches }
      : { ...target, complete: true, status: "noMatch", accountId: this.accountId };
  };
  identity: (match: GitSetupMatch) => unknown = match => ({
    status: "found", gitIdentity: match.connectionId === "forge:a" ? author : maintainer,
  });
  authorize: (match: GitSetupMatch) => unknown = allowed;
  tree: (request: TreeRequest) => unknown = ({ match, maybeCommit }) => ({
    status: "complete", match, commit: e.Option.getOrElse(maybeCommit, () => head), gitlinks: [],
  });

  *isCurrent() { return this.current; }
  *gitSetupMatches(targets: ReadonlyArray<GitTarget>): ReturnType<IOrganizationGitSession["gitSetupMatches"]> {
    this.batches.push(targets);
    if (this.outage === "directory") return yield* e.Effect.fail("unavailable" as const);
    return targets.map(this.answer);
  }
  *commitIdentity(request: AuthorRequest) {
    this.authors.push(request);
    return this.identity(request.match);
  }
  *recheckGitSetupMatch(match: GitSetupMatch): ReturnType<IOrganizationGitSession["recheckGitSetupMatch"]> {
    this.checks.push(match);
    if (this.outage === "recheck") return yield* e.Effect.fail("unavailable" as const);
    return this.authorize(match);
  }
  *checkoutTree(request: TreeRequest): ReturnType<IOrganizationGitSession["checkoutTree"]> {
    this.trees.push(request);
    if (this.outage === "tree") return yield* e.Effect.fail("unavailable" as const);
    return this.tree(request);
  }

  prepare(options = input) {
    return new OrganizationGitProvider({ session: this, sshProgram: "/opt/jive-ssh" }).prepare(options);
  }
}

const run = (body: () => EffectGen<void, unknown, e.Scope.Scope | e.FileSystem.FileSystem>) =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(body), e.Effect.scoped, e.Effect.provide(BunServices.layer)));

test("one prompt covers all ambiguous roots and descendants before any key request", () => run(function* () {
  const session = new Session();
  session.matches = [secondary, primary, nested, other, deep];
  session.tree = ({ match, maybeCommit }) => ({
    status: "complete", match, commit: e.Option.getOrElse(maybeCommit, () => head),
    gitlinks: match.id === primary.id ? [link(nested, pin), link(nested, secondPin), link(nested, pin)]
      : match.id === nested.id ? [link(deep, pin)] : [],
  });
  const plan = yield* session.prepare({
    ...input, repositories: [root, absent, { owner: "team", name: "root" }],
    fetches: [{ repository: root, maybeCommit: e.Option.none() }],
  });
  expect(session.batches.map(batch => batch.map(target => target.id))).toEqual([["team/root", "team/absent"], ["team/child"], ["team/leaf"]]);
  expect(session.trees.filter(read => read.match.id === nested.id).map(read => read.maybeCommit))
    .toEqual([e.Option.some(pin), e.Option.some(pin), e.Option.some(secondPin), e.Option.some(secondPin)]);
  expect(session.trees.filter(read => read.match.id === deep.id)).toHaveLength(1);
  expect(plan.includes({ repository: root, commit: head, kind: "clone" })).toBe(true);
  expect(plan.includes({ repository: root, commit: pin, kind: "clone" })).toBe(false);
  expect(plan.includes({ repository: child, commit: pin, kind: "gitlink" })).toBe(true);
  expect(plan.includes({ repository: child, commit: head, kind: "gitlink" })).toBe(false);
  expect(plan.includes({ repository: leaf, commit: pin, kind: "clone" })).toBe(false);
  const rows = yield* e.Effect.fromResult(repositoryChoices(plan.repositories, plan.inventory));
  const asked: string[] = [];
  const selected = yield* resolveRepositoryOrganizations({ rows, prompt: {
    *ask(question) { asked.push(question); return "2 1"; },
  } });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("Mo Maintainer <mo@acme.example>");
  expect(asked[0]).toContain("studio / forge:a");
  expect(selected.has("team/absent")).toBe(false);
  expect(session.checks).toEqual([]);
  const first = yield* plan.authorize(selected.get(primary.id)!);
  const second = yield* plan.authorize(selected.get(nested.id)!);
  expect(session.checks).toEqual([secondary, nested]);
  expect(first.gitIdentity).toEqual(maintainer);
  expect(second.gitIdentity).toEqual(author);
  expect(first.publicKey).toBe(second.publicKey);
  expect(session.authors.at(-2)).toEqual({
    match: secondary, id: primary.id, pin: { repositoryImmutableId: "100", ownerImmutableId: "51" },
  });
}));

test("only an explicit complete negative permits a zero-match warning", () => run(function* () {
  const session = new Session();
  session.matches = [];
  const plan = yield* session.prepare();
  expect(plan.inventory).toEqual({ owners: [], connections: [] });
  expect(session.authors).toEqual([]);
  for (const answer of [
    { status: "noMatch", accountId }, { complete: true, status: "noMatch", accountId: "other" },
    { complete: true, status: "matched", matches: [] }, { status: "unavailable" },
    { status: "found", resource: { ...primary } }, { status: "refused", reason: "private diagnostics" },
  ]) {
    session.answer = target => ({ ...target, ...answer });
    const result = yield* e.Effect.result(e.Effect.gen(() => session.prepare()));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private diagnostics");
  }
  const source = new OrganizationGitProvider({ sshProgram: "/opt/jive-ssh", session: {
    accountId, *isCurrent() { return true; }, *gitSetupMatches() { return []; },
    *commitIdentity() {}, *checkoutTree() {}, *recheckGitSetupMatch() {},
  } });
  expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => source.prepare(input))))).toBe(true);
}));

test("an outage or sign-in change cannot authorize cleanup or turn a partial result into absence", () => run(function* () {
  const session = new Session();
  for (const outage of ["directory", "tree"] as const) {
    session.outage = outage;
    const result = yield* e.Effect.result(e.Effect.gen(() => session.prepare({
      ...input, fetches: [{ repository: root, maybeCommit: e.Option.none() }],
    })));
    expect(e.Result.isFailure(result)).toBe(true);
  }
  expect(session.checks).toEqual([]);
  session.outage = "recheck";
  const plan = yield* session.prepare();
  const check = yield* e.Effect.result(e.Effect.gen(() => plan.authorize(plan.inventory.connections[0]!)));
  expect(check).toEqual(e.Result.fail(expect.objectContaining({ _tag: "BadPreconditionsError" })));
  session.outage = undefined;
  session.answer = target => {
    session.accountId = "another-account";
    return { ...target, status: "noMatch", complete: true, accountId };
  };
  expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => session.prepare())))).toBe(true);
}));

test("the Git host provider validates repository IDs before discovery, including nested targets", () => run(function* () {
  const session = new Session();
  const invalid = { ...root, owner: "x".repeat(40) };
  expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() =>
    session.prepare({ ...input, repositories: [invalid] }))))).toBe(true);
  expect(session.batches).toEqual([]);
  session.tree = ({ match }) => ({
    status: "complete", match, commit: head, gitlinks: [{ host: match.host, id: "team/..", commit: pin }],
  });
  const result = yield* e.Effect.result(e.Effect.gen(() => session.prepare({
    ...input, fetches: [{ repository: root, maybeCommit: e.Option.none() }],
  })));
  expect(e.Result.isFailure(result)).toBe(true);
  expect(session.batches).toEqual([[{ host: checkoutHost, id: primary.id }]]);
}));

test("a malformed match, a foreign host or a conflicting immutable identity stops the batch", () => run(function* () {
  const session = new Session();
  for (const change of [
    { host: "other.example" }, { accountId: "other" }, { organization: "../acme" }, { organization: "account" },
    { organization: "Acme" }, { organization: "stale" }, { url: "git@github.com:team/other.git" },
    { url: "git@elsewhere.example:team/root.git" }, { organizationId: "replacement" },
    { ownerImmutableId: "999" }, { immutableId: "999" }, { observationId: primary.observationId },
  ]) {
    session.matches = [primary, { ...secondary, ...change }];
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => session.prepare())))).toBe(true);
  }
  session.matches = [primary];
  const collision = { ...input, directory: [...directory, { name: "ACME", codeRepositories: [] }] };
  expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => session.prepare(collision))))).toBe(true);
  expect(session.checks).toEqual([]);
}));

test("missing or unsafe author data never becomes a login, profile, or anonymous fallback", () => run(function* () {
  const session = new Session();
  for (const answer of [
    { status: "identityUnavailable" }, { status: "authorizationRequired" }, { status: "accountMismatch" },
    { status: "found", gitIdentity: { ...author, email: "" } }, { status: "found", gitIdentity: { ...author, name: "a\nb" } },
    { status: "found", gitIdentity: author, secret: "private diagnostics" },
  ]) {
    session.identity = () => answer;
    const result = yield* e.Effect.result(e.Effect.gen(() => session.prepare()));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private diagnostics");
  }
}));

test("a changed pin, incomplete tree, disagreement or cycle fails before selection", () => run(function* () {
  const session = new Session();
  session.matches = [primary, secondary];
  const indexed = { ...input, maxDepth: 2, fetches: [{ repository: root, maybeCommit: e.Option.some(pin) }] };
  for (const change of [
    { commit: head }, { status: "partial" }, { match: nested }, { gitlinks: [link(primary, pin)] },
    { gitlinks: [link(nested, "not-a-commit")] }, { gitlinks: [{ ...link(nested, pin), host: "other.example" }] },
    { gitlinks: [link(nested, head)] },
  ]) {
    session.tree = ({ match }) => ({
      status: "complete", match, commit: pin, gitlinks: [], ...(match.connectionId === secondary.connectionId ? change : {}),
    });
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => session.prepare(indexed))))).toBe(true);
  }
  session.tree = ({ match }) => ({ status: "complete", match, commit: pin, gitlinks: [link(primary, pin)] });
  expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => session.prepare(indexed))))).toBe(true);
  expect(session.checks).toEqual([]);
}));

test("only an exact confirmed revocation can invalidate a binding", () => run(function* () {
  const session = new Session();
  const plan = yield* session.prepare();
  const candidate = plan.inventory.connections[0]!;
  const attempt = () => e.Effect.result(e.Effect.gen(() => plan.authorize(candidate)));
  for (const answer of [
    { ...allowed(primary), signing: false }, { ...allowed(primary), transport: false },
    { ...allowed(primary), publicKey: "invalid" }, allowed(secondary), { status: "refused" },
    { status: "revoked", match: { ...primary, ownerImmutableId: "999" }, gitIdentity: author },
    { status: "revoked", match: primary, gitIdentity: maintainer },
  ]) {
    session.authorize = () => answer;
    expect(yield* attempt()).toEqual(e.Result.fail(expect.objectContaining({ _tag: "BadPreconditionsError" })));
  }
  session.authorize = match => ({ status: "revoked", match, gitIdentity: author });
  expect(yield* attempt()).toEqual(e.Result.fail(expect.objectContaining({ _tag: "RepositoryAccessRevoked" })));
  session.authorize = allowed;
  session.identity = () => ({ status: "found", gitIdentity: maintainer });
  expect(e.Result.isFailure(yield* attempt())).toBe(true);
  session.current = false;
  const count = session.checks.length;
  expect(e.Result.isFailure(yield* attempt())).toBe(true);
  expect(session.checks).toHaveLength(count);
}));

test("a Git selection overrides JIVE_SSH_ORG for both wrappers and direct use stays separate", () => run(function* () {
  const session = new Session();
  const plan = yield* session.prepare();
  const binding = yield* plan.authorize(plan.inventory.connections[0]!);
  const homeDirectory = path.resolve("fixture-home");
  const publicKeyFile = e.Option.getOrThrow(organizationPublicKeyFile({ homeDirectory, organization: binding.organization }));
  expect(publicKeyFile).toBe(path.join(homeDirectory, ".jive", "ssh", "acme.pub"));
  const shell = { homeDirectory, inherited: { JIVE_SSH_ORG: "studio" } };
  const transport = transportRoute({
    ...shell, ...sshInvocation(["-i", publicKeyFile, "-o", "IdentitiesOnly=yes", "git@github.com", "git-upload-pack 'team/root.git'"]),
  });
  const signing = signingRoute({ ...shell, ...sshKeygenInvocation(["-Y", "sign", "-f", publicKeyFile, "-n", "git", "commit"]) });
  expect(transport).toMatchObject({ _tag: "GitTransport", publicKeyFile, organization: "acme", url: binding.transport.url });
  expect(signing).toMatchObject({ _tag: "GitSign", publicKeyFile, organization: "acme" });
  const directKey = path.join(homeDirectory, ".jive", "ssh", "studio.pub");
  expect(transportRoute({ ...shell, ...sshInvocation(["user@host"]) }))
    .toMatchObject({ _tag: "Ssh", publicKeyFile: directKey, organization: "studio" });
  expect(signingRoute({ ...shell, ...sshKeygenInvocation(["-Y", "sign", "-n", "file", "release.tar"]) }))
    .toMatchObject({ _tag: "SignFile", publicKeyFile: directKey, organization: "studio" });
  expect(signingRoute({ ...shell, ...sshKeygenInvocation(["-Y", "verify", "-f", "allowed"]) })._tag).toBe("Legacy");
  expect(transportRoute({ ...shell, ...sshInvocation(["-G", "user@host"]) })._tag).toBe("Probe");
  expect(transportRoute({ ...shell, ...sshInvocation(["-i", "invalid", "user@host"]) })._tag).toBe("Refused");
  expect(signingRoute({ ...shell, ...sshKeygenInvocation(["-Y", "sign", "-n", "git", "-f", "invalid", "commit"]) })._tag).toBe("Refused");
  expect(session.checks).toEqual([primary]);
}));

test("the flat organization key is only a selector and every use rechecks the account, connection and key", () => run(function* () {
  const fs = yield* e.FileSystem.FileSystem;
  const homeDirectory = yield* fs.makeTempDirectoryScoped({
    directory: path.resolve(import.meta.dir, "../../../node_modules"), prefix: "organization-provider-",
  });
  const ssh = path.join(homeDirectory, ".jive", "ssh");
  yield* fs.makeDirectory(ssh, { recursive: true });
  const publicKeyFile = path.join(ssh, "acme.pub");
  yield* fs.writeFileString(publicKeyFile, publicKey + "\n");
  const session = new Session();
  const plan = yield* session.prepare();
  const { publicKey: selectedKey, ...selected } = yield* plan.authorize(plan.inventory.connections[0]!);
  expect(selectedKey).toBe(publicKey);
  const binding = { ...selected, publicKeyFile };
  const verify = () => e.Effect.result(e.Effect.gen(() => plan.verify({ binding, homeDirectory })));
  expect(e.Result.isSuccess(yield* verify())).toBe(true);
  expect(session.checks).toEqual([primary, primary]);
  session.authorize = match => ({ ...allowed(match), publicKey: key(3) });
  expect(e.Result.isFailure(yield* verify())).toBe(true);
  session.authorize = allowed;
  const alias = path.join(ssh, "alias.pub");
  yield* fs.rename(publicKeyFile, alias);
  yield* fs.symlink(alias, publicKeyFile);
  expect(e.Result.isFailure(yield* verify())).toBe(true);
  yield* fs.remove(publicKeyFile);
  yield* fs.rename(alias, publicKeyFile);
  session.accountId = "another-account";
  expect(e.Result.isFailure(yield* verify())).toBe(true);
}));
