import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import { expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import type { ISession } from "@/modules/session/interface";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { readAgentKey, type AgentDependencies } from "@/modules/signing-agent/organization-authority";
import { sshString } from "@/modules/signing-agent/protocol";
import { platformWithHome } from "@/test-platform";
import { acme, runDeclaredGit, site, studio } from "./declared-git-fixture";
import { JiveServerImpl } from "./impl";
import { JIVE_API_AUDIENCE } from "./interface";
import { OrganizationKeyDirectoryLayer } from "./organization-ssh";

const managed = ({ name, url }: { readonly name: string; readonly url: string }) =>
  ({ name, convexServer: { hosting: "managed", url } });
const mixed = [
  { name: "offline", convexServer: { hosting: "selfHosted", url: "https://private.invalid" } },
  { name: "undeployed" }, managed({ name: "account", url: "https://reserved.convex.cloud" }),
  managed({ name: "Legacy team", url: "https://seeded.convex.cloud" }),
  managed({ name: "../escape", url: "https://escape.convex.cloud" }),
  managed({ name: "older", url: "https://older.invalid" }),
  managed(studio), managed(acme),
];
const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(Buffer.from("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const success = (value: unknown) => Response.json({ status: "success", value });
const refused = () => Response.json({ status: "error", errorMessage: "private membership diagnostic" });
const decode = e.Schema.decodeUnknownSync(e.Schema.Struct({
  path: e.Schema.String, args: e.Schema.JsonObject, format: e.Schema.Literal("convex_encoded_json"),
}));

/** Core knows all memberships. Only the two managed tenants can ever receive their own bound credentials. */
class Directory {
  readonly session = { sessionToken: "fixture-person", expiresAt: Date.now() + 3_600_000 };
  readonly unbound = new Set<string>();
  readonly issuedFor: string[] = [];
  readonly keyReads: string[] = [];
  readonly violations: string[] = [];
  private readonly bearers = new Map<string, string>();
  private readonly pending = new Set<string>();
  members = mixed;
  fault = "";

  readonly fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const { path: operation, args } = decode(await request.json());
    const bearer = request.headers.get("authorization");
    const tenant = [acme, studio].find(entry => request.url === entry.url + "/api/action");
    if (tenant) {
      if (operation !== "ssh:publicKey" || !bearer || this.bearers.get(bearer) !== tenant.name || Object.keys(args).length) {
        this.violations.push("unexpected tenant credential or operation");
        return refused();
      }
      this.keyReads.push(tenant.name);
      if (tenant === studio && this.fault === "outage") return refused();
      if (tenant === studio && this.fault === "unprovisioned") return success(null);
      return success({ organization: tenant.name, organizationId: tenant.id, publicKey: publicKey(tenant === acme ? 1 : 2) + " jive.sh" });
    }
    if (bearer || !request.url.startsWith(convexUrl + "/api/")) this.violations.push("unexpected core destination");
    if (operation === "organizations:currentMember") {
      const { membershipCheck, ...member } = args;
      if (typeof membershipCheck !== "string" || !this.pending.has(membershipCheck)) {
        this.violations.push("unbound membership challenge");
        return refused();
      }
      return success(this.fault === "revoked" ? null : member);
    }
    if (args["sessionToken"] !== this.session.sessionToken) this.violations.push("wrong session");
    if (operation === "accounts:me" || operation === "sessions:renew") {
      return success({ username: "fixture", sessionExpiresAt: this.session.expiresAt });
    }
    if (operation === "organizations:list") {
      if (this.fault === "unreachable") return refused();
      const rows = this.fault === "removed during lookup" && this.keyReads.length ? [] : this.members;
      return success(rows.map(entry => ({ ...entry, codeRepositories: [] })));
    }
    const selected = [acme, studio].find(entry => entry.name === args["organization"]);
    if (!selected || operation !== "organizations:accessToken") {
      this.violations.push("credential requested for ineligible member");
      return refused();
    }
    this.issuedFor.push(selected.name);
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 600;
    const membershipCheck = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const bound = !this.unbound.has(selected.name);
    const header = encode({ alg: "ES256", typ: "jive-organization-access+jwt", kid: "fixture" });
    const payload = encode({
      iss: JIVE_API_AUDIENCE, aud: "jive-organization-access:" + selected.name, organization: selected.name,
      sub: this.fault === "mixed accounts" && selected === studio ? "other-person" : "person", role: "owner", iat, exp,
      ...(bound ? { organizationId: selected.id, deployment: selected.url, membershipExpiresAt: exp * 1000, membershipCheck } : {}),
    });
    const token = [header, payload, "A".repeat(86)].join(".");
    if (bound) {
      this.pending.add(membershipCheck);
      this.bearers.set("Bearer " + token, selected.name);
    } else if (this.fault === "upgrade during read") this.unbound.delete(selected.name);
    return success({ token, expiresAt: exp * 1000 });
  }, { preconnect: globalThis.fetch.preconnect });
}

interface Fixture {
  readonly directory: Directory;
  readonly sessions: ISession;
  readonly agent: AgentDependencies;
  readonly fs: e.FileSystem.FileSystem;
  readonly ssh: string;
}

function run(body: (fixture: Fixture) => EffectGen<void, unknown, e.FileSystem.FileSystem>) {
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const directory = new Directory();
    const fs = yield* e.FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".membership-" });
    const layer = e.pipe(
      SessionImpl.Layer,
      e.Layer.provideMerge(InsideDaemonSignInRouteImpl.mockLayer({})),
      e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(JiveServerImpl.Layer),
      e.Layer.provideMerge(FetchHttpClient.layer),
      e.Layer.provideMerge(platformWithHome(homeDirectory)),
    );
    yield* e.pipe(e.Effect.gen(function* () {
      const sessions = yield* modules.session;
      const server = yield* modules.jiveServer;
      if (!server.organizationSsh) return yield* e.Effect.die("Missing organization SSH adapter");
      const agent = { sessions, server, homeDirectory, ssh: server.organizationSsh, active: () => true };
      yield* body({ directory, sessions, agent, fs, ssh: jiveHomePaths(homeDirectory).sshDirectory });
      expect(directory.violations).toEqual([]);
    }), e.Effect.provide(OrganizationKeyDirectoryLayer), e.Effect.provide(layer),
    e.Effect.provideService(FetchHttpClient.Fetch, directory.fetch));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer), e.Effect.provide(e.Logger.layer([]))));
}

test("login publishes only eligible keys while whoami retains every live membership", () =>
  run(function* ({ directory, sessions, fs, agent, ssh }) {
    directory.unbound.add(studio.name);
    yield* fs.makeDirectory(ssh, { recursive: true, mode: 0o700 });
    const legacyFile = path.join(ssh, "account.pub");
    yield* fs.writeFileString(legacyFile, "personal fixture");
    const session = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    expect(directory.issuedFor).toEqual([studio.name, acme.name]);
    expect(directory.keyReads).toEqual([acme.name]);
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["account.pub", "acme.pub"]);
    const who = yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(who._tag === "Confirmed" && who.organizations).toEqual(mixed.map(row => row.name).sort());
    const key = yield* readAgentKey({ ...agent, organization: acme.name });
    expect(key.organizationId).toBe(acme.id);
    for (const organization of [studio.name, "account", "offline", "undeployed", "Legacy team", "../escape", "older"]) {
      expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation: session.generation, organization }))).toBe(true);
    }
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => agent.ssh.currentMember({
      session, organization: studio.name, organizationId: studio.id, *isCurrent() { return true; },
    }))))).toBe(true);
    expect(new Set(directory.keyReads)).toEqual(new Set([acme.name]));
    yield* sessions.forget();
    expect(yield* fs.readDirectory(ssh)).toEqual(["account.pub"]);
    expect(yield* fs.readFileString(legacyFile)).toBe("personal fixture");
  }));

test("a selected key stays live independently, an outage preserves files, and revocation is permanent for this login", () =>
  run(function* ({ directory, sessions, fs, agent, ssh }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const select = (organization: string) => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization }));
    directory.issuedFor.length = 0;
    directory.fault = "outage";
    expect((yield* readAgentKey({ ...agent, organization: acme.name })).organizationId).toBe(acme.id);
    expect(new Set(directory.issuedFor)).toEqual(new Set([acme.name]));
    expect(e.Result.isFailure(yield* e.Effect.result(select(studio.name)))).toBe(true);
    expect((yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true }))._tag).toBe("Confirmed");
    directory.fault = "unreachable";
    expect(e.Result.isFailure(yield* e.Effect.result(select(acme.name)))).toBe(true);
    directory.fault = "revoked";
    expect(e.Result.isFailure(yield* e.Effect.result(select(acme.name)))).toBe(true);
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "studio.pub"]);
    directory.fault = "";
    directory.unbound.add(studio.name);
    expect(e.Option.isNone(yield* select(studio.name))).toBe(true);
    directory.members = [managed(studio)];
    yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(yield* fs.readDirectory(ssh)).toEqual(["studio.pub"]);
    directory.members = mixed;
    directory.unbound.clear();
    expect(e.Option.isNone(yield* select(acme.name))).toBe(true);
    expect(e.Option.isSome(yield* select(studio.name))).toBe(true);
    directory.fault = "unprovisioned";
    expect(e.Option.isNone(yield* select(studio.name))).toBe(true);
    expect(yield* fs.readDirectory(ssh)).toEqual([]);
    expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
  }));

test.each(["case collision", "repeated name", "shared destination", "mixed accounts", "removed during lookup"].map(fault => ({ fault })))(
  "an ambiguous or changing roster cannot publish a login ($fault)", ({ fault }) =>
    run(function* ({ directory, sessions }) {
      directory.fault = fault;
      directory.unbound.add(studio.name);
      if (fault === "case collision") directory.members = [...mixed, { name: "Acme" }];
      if (fault === "repeated name") directory.members = [...mixed, { name: acme.name }];
      if (fault === "shared destination") directory.members = [...mixed, managed({ name: "alias", url: acme.url })];
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(directory.session)));
      expect(e.Result.isFailure(result)).toBe(true);
      expect(e.Option.isNone(yield* sessions.current())).toBe(true);
      expect(JSON.stringify(result)).not.toContain(directory.session.sessionToken);
    }));

test("a legacy credential cannot hide a new Git choice across or during a directory read", () =>
  run(function* ({ directory, sessions, agent }) {
    directory.unbound.add(studio.name);
    const session = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const login = { session, *isCurrent() { return yield* sessions.isCurrent(session); } };
    const open = () => e.Effect.gen(() => agent.server.readDeclaredGit({ ...login, read: { _tag: "Open" } }));
    const opened = yield* open();
    if (opened._tag !== "Open") return yield* e.Effect.die("Missing eligible Git member");
    expect(opened.memberNames).toEqual([acme.name]);
    directory.unbound.clear();
    const stale = yield* e.Effect.result(e.Effect.gen(() => agent.server.readDeclaredGit({
      ...login, read: { _tag: "Current", binding: opened.binding },
    })));
    expect(e.Result.isFailure(stale)).toBe(true);
    directory.unbound.add(studio.name);
    directory.fault = "upgrade during read";
    expect(e.Result.isFailure(yield* e.Effect.result(open()))).toBe(true);
  }));

test("declared Git keeps both eligible choices and refuses stale or incomplete results", () =>
  runDeclaredGit(function* ({ directory, client }) {
    const reserved = { ...studio, name: "account", id: "org-3", url: "https://reserved.convex.cloud" };
    directory.members = [reserved, acme, studio];
    const opened = yield* client.readDeclaredGit({ _tag: "Open" });
    if (opened._tag !== "Open") return yield* e.Effect.die("Missing live memberships");
    expect(opened.memberNames).toEqual([acme.name, studio.name]);
    const read = { _tag: "Matches", binding: opened.binding, ids: [site.id] } as const;
    const answer = yield* client.readDeclaredGit(read);
    if (answer._tag !== "Matches") return yield* e.Effect.die("Missing declarations");
    expect(answer.rows[0]!.connections.map(row => row.organization)).toEqual([acme.name, studio.name]);
    directory.fault = "offline";
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => client.readDeclaredGit(read))))).toBe(true);
    directory.fault = "";
    directory.members = [{ ...reserved, name: "available" }, acme, studio];
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => client.readDeclaredGit(read))))).toBe(true);
  }));
