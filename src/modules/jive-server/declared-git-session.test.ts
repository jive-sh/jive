import { expect, test } from "bun:test";
import * as e from "effect";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { relayDecision } from "@/modules/extension-daemon/native-messaging/relay";
import { PROTOCOL_VERSION } from "@/modules/extension-daemon/protocol";
import { repositoryChoices, resolveRepositoryOrganizations } from "@/modules/organizations/resolve-repositories";
import { DeclaredGit } from "./declared-git-client";
import { acme, author, head, person, pin, runDeclaredGit, site, studio } from "./declared-git-fixture";
import type { DeclaredGitRead } from "./declared-git-protocol";
import { observeDeclaredGit } from "./declared-git-signing";

function* opened(client: IDaemonClient) {
  const result = yield* client.readDeclaredGit({ _tag: "Open" });
  if (result._tag !== "Open") return yield* e.Effect.die("Missing personal membership directory");
  expect(result.accountId).toBe(person);
  expect(result.memberNames).toEqual([acme.name, studio.name]);
  return result;
}

function* select(client: IDaemonClient) {
  const { binding } = yield* opened(client);
  const id = site.id;
  const result = yield* client.readDeclaredGit({ _tag: "Matches", binding, ids: [id] });
  if (result._tag !== "Matches") return yield* e.Effect.die("Missing declaration inventory");
  const matches = result.rows[0]!.connections;
  expect(matches.map(entry => entry.organization)).toEqual([acme.name, studio.name]);
  return { id, binding, observationId: matches[0]!.observationId };
}

function* refused(client: IDaemonClient, read: DeclaredGitRead) {
  const result = yield* e.Effect.result(e.Effect.gen(() => client.readDeclaredGit(read)));
  expect(result).toEqual(e.Result.fail("refused"));
}

// These scenarios make several authenticated round trips over the real daemon socket.
const multiRequestTimeoutMs = 15_000;

test("the installed session resolves shared declarations, current authors and pinned gitlinks before one prompt", () =>
  runDeclaredGit(function* ({ client, directory }) {
    const maybe = yield* new DeclaredGit("/fixture/jive").open(client);
    if (e.Option.isNone(maybe)) return yield* e.Effect.die("Missing fixture checkout");
    const repository = { owner: "team", name: "site" };
    const child = { owner: "team", name: "child" };
    const checkout = yield* maybe.value.provider.prepare({
      directory: maybe.value.directory, maxDepth: 4,
      repositories: [repository, { owner: "team", name: "deploy-only" }],
      fetches: [{ repository, maybeCommit: e.Option.none() }],
    });
    expect(checkout.accountId).toBe(person);
    expect(checkout.includes({ repository, commit: head, kind: "clone" })).toBe(true);
    expect(checkout.includes({ repository: child, commit: pin, kind: "gitlink" })).toBe(true);
    const rows = yield* e.Effect.fromResult(repositoryChoices(checkout.repositories, checkout.inventory));
    expect(rows.map(row => row.options.length)).toEqual([2, 0, 1]);
    const selected = yield* resolveRepositoryOrganizations({ rows, prompt: {
      *ask(question) { directory.questions.push(question); return "2"; },
    } });
    expect(directory.questions).toHaveLength(1);
    expect(directory.questions[0]).toContain(author.email);
    expect(directory.questions[0]).toContain("mo@studio.example");
    expect(selected.get(site.id)?.connectionId).toBe(studio.connectionId);
    expect(selected.get("team/child")?.connectionId).toBe(acme.connectionId);
    expect(selected.has("team/deploy-only")).toBe(false);
    const choice = selected.get(site.id)!;
    const authorization = yield* e.Effect.result(e.Effect.gen(() => checkout.authorize(choice)));
    expect(e.Result.isFailure(authorization)).toBe(true);
    expect(directory.calls).toContain("gitSetup:access");
    expect(directory.calls).not.toContain("ssh:sign");
    expect(directory.checkedConnections).toEqual([studio.connectionId]);
    expect(directory.calls).not.toContain("connectors:call");
    expect(directory.calls).not.toContain("organizations:registeredRepositoryOwners");
  }), multiRequestTimeoutMs);

test.each([
  { name: "init", args: ["init"], inventory: "Init" },
  { name: "pkg load", args: ["pkg", "load", "team", "site"], inventory: "Load" },
])("the mounted $name candidate selects acme despite JIVE_SSH_ORG=studio and refuses read-only setup", ({ args, inventory }) =>
  runDeclaredGit(function* ({ directory, command }) {
    const result = yield* command([...args]);
    expect(e.Result.isFailure(result)).toBe(true);
    expect(directory.inventory).toEqual([inventory]);
    expect(directory.checkedConnections).toEqual([acme.connectionId]);
    expect(directory.questions).toHaveLength(1);
    expect(directory.questions[0]).toContain("acme / forge:a");
    expect(directory.calls).toContain("gitSetup:access");
    expect(directory.calls).not.toContain("ssh:sign");
    expect(JSON.stringify(result)).not.toContain(directory.session.sessionToken);
  }), multiRequestTimeoutMs);

test.each([{ name: "no matching declarations" }, { name: "no memberships" }])(
  "pkg load warns once and never clones with $name", ({ name }) =>
    runDeclaredGit(function* ({ directory, command }) {
      if (name === "no memberships") directory.members = [];
      else directory.fault = "undeclared";
      expect(e.Result.isSuccess(yield* command(["pkg", "load", "team", "site"]))).toBe(true);
      expect(directory.logs.filter(line => line.includes("Skipping Git setup and fetch for team/site"))).toHaveLength(1);
      expect(directory.questions).toEqual([]);
      expect(directory.calls).not.toContain("gitSetup:access");
    }));

test("only the installed CLI can send closed requests and no peer can direct the daemon to a credential or URL", () =>
  runDeclaredGit(function* ({ directory, client, daemon }) {
    directory.installed = false;
    yield* refused(client, { _tag: "Open" });
    for (const extra of [
      { destination: "https://other.convex.cloud" }, { sessionToken: "arbitrary" },
      { organizationId: "other" }, { connectionId: "forge:other" }, { fn: "ssh:sign" }, { role: "owner" },
    ]) {
      const line = JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "1",
        request: { _tag: "ReadDeclaredGit", read: { _tag: "Open", ...extra } } });
      expect(relayDecision(line)._tag).toBe("Refuse");
      const result = yield* daemon.answerLine({ line, caller: { programs: ["jive"] }, isInstalledJive: true });
      expect(result.response._tag).toBe("Refused");
    }
    expect(directory.calls).toEqual([]);
  }));

test("a valid observation cannot be replayed for a different repo, login, stable organization or provider connection", () =>
  runDeclaredGit(function* ({ directory, client }) {
    const selected = yield* select(client);
    const read = { _tag: "Identity", ...selected } as const;
    const identity = yield* client.readDeclaredGit(read);
    expect(identity).toEqual({ ...read, gitIdentity: author });
    const access = yield* client.readDeclaredGit({ ...selected, _tag: "Recheck" });
    expect(access).toEqual({ ...selected, _tag: "Recheck", status: "readOnly", gitIdentity: author });
    for (const value of [identity, access]) {
      for (const secret of ["Bearer ", "convex.cloud", "membershipCheck", directory.session.sessionToken]) {
        expect(JSON.stringify(value)).not.toContain(secret);
      }
    }
    directory.calls.length = 0;
    yield* refused(client, { ...read, id: "team/child" });
    yield* refused(client, { ...read, observationId: "0".repeat(64) });
    const original = directory.session;
    directory.session = { ...original, generation: original.generation + 1 };
    yield* refused(client, read);
    directory.session = { ...original, sessionToken: "new-fixture-session" };
    yield* refused(client, read);
    directory.session = original;
    directory.account = "another-account";
    yield* refused(client, read);
    directory.account = person;
    for (const changed of [{ id: "other" }, { url: "https://new.convex.cloud" }, { connectionId: "forge:replacement" }]) {
      directory.members = [{ ...acme, ...changed }, studio];
      yield* refused(client, read);
    }
    expect(directory.calls).not.toContain("gitSetup:identity");
  }), multiRequestTimeoutMs);

test.each(["offline", "partial", "revoked while waiting", "misdirected"].map(name => ({ name })))(
  "a failed or changing directory cannot become a partial prompt or a no-match warning ($name)", ({ name }) =>
    runDeclaredGit(function* ({ command, directory }) {
      directory.fault = name;
      expect(e.Result.isFailure(yield* command(["pkg", "load", "team", "site"]))).toBe(true);
      expect(directory.inventory).toEqual(["Load"]);
      expect(directory.questions).toHaveLength(0);
      expect(directory.logs.join(" ")).not.toContain("Skipping Git setup");
      if (name === "misdirected") expect(directory.calls).not.toContain("gitSetup:repositories");
    }));

test.each([
  "revoked", "repinned", "wrong account", "wrong organization", "wrong connection", "wrong owner",
  "expired", "logout", "replace login", "replace deployment", "membership removed", "echo",
].map(name => ({ name })))("withhold a stale or invalid author ($name)", ({ name }) =>
  runDeclaredGit(function* ({ directory, client }) {
    const read = yield* select(client);
    directory.fault = name;
    yield* refused(client, { ...read, _tag: "Identity" });
  }));

test("rejoining the same organization cannot restore a previous prompt or authorize another command", () =>
  runDeclaredGit(function* ({ client, directory }) {
    const first = yield* select(client);
    for (const original of directory.issued) directory.invalidated.add(original);
    const second = yield* select(client);
    expect(first.binding).not.toBe(second.binding);
    expect(first.observationId).not.toBe(second.observationId);
    yield* refused(client, { ...first, _tag: "Identity" });
    yield* refused(client, { ...second, _tag: "Identity", observationId: first.observationId });
    expect(directory.calls).not.toContain("gitSetup:identity");
    expect((yield* client.readDeclaredGit({ ...second, _tag: "Identity" }))._tag).toBe("Identity");
  }));

test("a missing provider, a foreign gitlink and a substituted commit all stop discovery", () =>
  runDeclaredGit(function* ({ directory, client }) {
    const read = yield* select(client);
    for (const fault of ["tree outage", "foreign host"]) {
      directory.fault = fault;
      yield* refused(client, { ...read, _tag: "Tree" });
    }
    const { binding } = read;
    const id = "team/child";
    const result = yield* client.readDeclaredGit({ _tag: "Matches", binding, ids: [id] });
    if (result._tag !== "Matches") return yield* e.Effect.die("Missing child");
    directory.fault = "moved pin";
    yield* refused(client, { _tag: "Tree", id, binding, observationId: result.rows[0]!.connections[0]!.observationId, commit: pin });
  }));

test("the signer checks the declared connection again and cannot switch to another readable organization", () =>
  runDeclaredGit(function* ({ directory, server }) {
    const session = directory.session;
    const login = { session, server, *isCurrent() { return directory.signedIn && directory.session === session; } };
    const target = {
      _tag: "GitSign", digest: "ab".repeat(64), organization: acme.name, organizationId: acme.id,
      connectionId: acme.connectionId, accountId: person, url: "git@github.com:team/site.git", gitIdentity: author,
      immutableId: site.immutableId, ownerImmutableId: site.ownerImmutableId,
    } as const;
    const observed = yield* observeDeclaredGit({ ...login, target });
    yield* observed.recheck();
    expect(directory.checkedConnections).toEqual([acme.connectionId, acme.connectionId]);
    directory.fault = "revoked";
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(observed.recheck)))).toBe(true);
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => observeDeclaredGit({ ...login, target }))))).toBe(true);
    expect(directory.checkedConnections).not.toContain(studio.connectionId);
    expect(directory.calls).not.toContain("organizations:registeredRepositoryOwners");
    expect(directory.calls).not.toContain("ssh:sign");
  }));

test("a revoked grant or a forged signing approval cannot turn a declaration into Git authority", () =>
  runDeclaredGit(function* ({ directory, client }) {
    const selected = yield* select(client);
    for (const fault of ["denied", "approval", "revoked"]) {
      directory.fault = fault;
      yield* refused(client, { ...selected, _tag: "Recheck" });
    }
    expect(directory.calls).not.toContain("ssh:sign");
  }));
