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
import { authorizeInvocation, readAgentKey, type AgentDependencies } from "@/modules/signing-agent/organization-authority";
import { signedFile } from "@/modules/signing-agent/organization-wire";
import { sshString } from "@/modules/signing-agent/protocol";
import { platformWithHome } from "@/test-platform";
import { acme, runDeclaredGit, site, studio } from "./declared-git-fixture";
import { JiveServerImpl } from "./impl";
import { JIVE_API_AUDIENCE } from "./interface";
import { OrganizationKeyDirectoryLayer } from "./organization-ssh";

const managed = ({ name, url }: { readonly name: string; readonly url: string }) =>
  ({ name, convexServer: { hosting: "managed", url } });
const ineligible = [
  { name: "offline", convexServer: { hosting: "selfHosted", url: "https://private.invalid" } },
  { name: "undeployed" }, managed({ name: "account", url: "https://reserved.convex.cloud" }),
  managed({ name: "Legacy team", url: "https://seeded.convex.cloud" }),
  managed({ name: "../escape", url: "https://escape.convex.cloud" }),
  managed({ name: "older", url: "https://older.invalid" }),
];
const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(Buffer.from("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const acmeTenant = { ...acme, publicKey: publicKey(1) };
const studioTenant = { ...studio, publicKey: publicKey(2) };
const newStudio = { ...studioTenant, id: "org-3", url: "https://tenant-three.convex.cloud" };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const success = (value: unknown) => Response.json({ status: "success", value });
const refused = () => Response.json({ status: "error", errorMessage: "private membership diagnostic" });
const decode = e.Schema.decodeUnknownSync(e.Schema.Struct({
  path: e.Schema.String, args: e.Schema.JsonObject, format: e.Schema.Literal("convex_encoded_json"),
}));

/** Core lists names and deployments. Stable IDs come from bound credentials and the tenant's key response. */
class Directory {
  readonly session = { sessionToken: "fixture-person", expiresAt: Date.now() + 3_600_000 };
  readonly unbound = new Set<string>();
  readonly issuedFor: string[] = [];
  readonly keyReads: string[] = [];
  readonly signRequests: string[] = [];
  readonly violations: string[] = [];
  private readonly bearers = new Map<string, typeof acmeTenant>();
  private readonly pending = new Map<string, typeof acmeTenant>();
  tenants = [studioTenant, acmeTenant];
  otherMembers = [...ineligible];
  fault = "";

  readonly fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const { path: operation, args } = decode(await request.json());
    if (operation === "ssh:sign") this.signRequests.push(request.url);
    const bearer = request.headers.get("authorization");
    const tenant = this.tenants.find(entry => request.url === entry.url + "/api/action");
    if (tenant) {
      if (operation !== "ssh:publicKey" || !bearer || this.bearers.get(bearer) !== tenant || Object.keys(args).length) {
        this.violations.push("unexpected tenant credential or operation");
        return refused();
      }
      this.keyReads.push(tenant.name);
      if (tenant.id === studio.id && this.fault === "outage") return refused();
      if (tenant.id === studio.id && this.fault === "unprovisioned") return success(null);
      return success({ organization: tenant.name, organizationId: tenant.id, publicKey: tenant.publicKey + " jive.sh" });
    }
    if (bearer || !request.url.startsWith(convexUrl + "/api/")) this.violations.push("unexpected core destination");
    if (operation === "organizations:currentMember") {
      const { membershipCheck, ...member } = args;
      const issued = typeof membershipCheck === "string" && this.pending.get(membershipCheck);
      if (!issued || issued.name !== member["organization"] || issued.id !== member["organizationId"] ||
          issued.url !== member["deployment"]) {
        this.violations.push("unbound membership challenge");
        return refused();
      }
      const current = this.tenants.some(entry => entry.id === issued.id && entry.name === issued.name && entry.url === issued.url);
      return success(this.fault === "revoked" || !current ? null : member);
    }
    if (args["sessionToken"] !== this.session.sessionToken) this.violations.push("wrong session");
    if (operation === "accounts:me" || operation === "sessions:renew") {
      return success({ username: "fixture", sessionExpiresAt: this.session.expiresAt });
    }
    if (operation === "organizations:list") {
      if (this.fault === "unreachable") return refused();
      const rows = this.fault === "removed during lookup" && this.keyReads.length
        ? [] : [...this.otherMembers, ...this.tenants.map(managed)];
      return success(rows.map(entry => ({ ...entry, codeRepositories: [] })));
    }
    const selected = this.tenants.find(entry => entry.name === args["organization"]);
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
      sub: this.fault === "mixed accounts" && selected.id === studio.id ? "other-person" : "person", role: "owner", iat, exp,
      ...(bound ? { organizationId: selected.id, deployment: selected.url, membershipExpiresAt: exp * 1000, membershipCheck } : {}),
    });
    const token = [header, payload, "A".repeat(86)].join(".");
    if (bound) {
      this.pending.set(membershipCheck, selected);
      this.bearers.set("Bearer " + token, selected);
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
    expect(who._tag === "Confirmed" && who.organizations).toEqual([...ineligible, studio, acme].map(row => row.name).sort());
    const key = yield* readAgentKey({ ...agent, organization: acme.name });
    expect(key.organizationId).toBe(acme.id);
    for (const organization of [studio.name, "account", "offline", "undeployed", "Legacy team", "../escape", "older"]) {
      expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation: session.generation, organization }))).toBe(true);
    }
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => agent.ssh.currentMember({
      session, organization: studio.name, organizationId: studio.id, *isCurrent() { return true; },
    }))))).toBe(true);
    expect(new Set(directory.keyReads)).toEqual(new Set([acme.name]));
    expect(yield* fs.readFileString(legacyFile)).toBe("personal fixture");
    yield* sessions.forget();
    expect(yield* fs.readDirectory(ssh)).toEqual([]);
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
    directory.tenants = [studioTenant];
    yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(yield* fs.readDirectory(ssh)).toEqual(["studio.pub"]);
    directory.tenants = [studioTenant, acmeTenant];
    directory.unbound.clear();
    yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(e.Option.isNone(yield* select(acme.name))).toBe(true);
    expect(e.Option.isSome(yield* select(studio.name))).toBe(true);
    directory.fault = "unprovisioned";
    expect(e.Option.isNone(yield* select(studio.name))).toBe(true);
    expect(yield* fs.readDirectory(ssh)).toEqual([]);
    expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
  }));

test("a selected rotation retries publication after a conflict and requires another live read before use", () =>
  run(function* ({ directory, sessions, fs, ssh }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const select = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: studio.name }));
    const file = path.join(ssh, "studio.pub");
    const conflict = file + ".pending";
    yield* fs.writeFileString(conflict, "unmanaged");
    directory.tenants = [acmeTenant, { ...studioTenant, publicKey: publicKey(3) }];
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(e.Result.isFailure(yield* e.Effect.result(select()))).toBe(true);
    expect(directory.keyReads).toEqual([studio.name]);
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "studio.pub.pending"]);
    expect(yield* fs.readFileString(conflict)).toBe("unmanaged");

    yield* fs.remove(conflict);
    const latest = { ...studioTenant, publicKey: publicKey(4) };
    directory.tenants = [acmeTenant, latest];
    expect(yield* select()).toEqual(e.Option.none());
    expect(directory.keyReads).toEqual([studio.name, studio.name]);
    expect(yield* fs.readFileString(file)).toBe(latest.publicKey + "\n");
    expect(yield* select()).toEqual(e.Option.some({
      organization: studio.name, organizationId: studio.id, publicKey: latest.publicKey,
    }));
    expect(directory.keyReads).toEqual([studio.name, studio.name, studio.name]);
    expect(directory.issuedFor).toEqual(directory.keyReads);
  }));

test("a damaged cached file blocks only its own organization during selected refresh", () =>
  run(function* ({ directory, sessions, fs, agent, ssh }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const damaged = path.join(ssh, "studio.pub");
    yield* fs.writeFileString(damaged, "damaged\n");
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(yield* readAgentKey({ ...agent, organization: acme.name })).toEqual({
      _tag: "OrganizationAgentKey", generation, organization: acme.name, organizationId: acme.id,
      accountId: "person", publicKey: acmeTenant.publicKey,
    });
    expect(new Set(directory.issuedFor)).toEqual(new Set([acme.name]));
    expect(directory.keyReads).toEqual([acme.name]);
    expect(yield* sessions.currentOrganizationKey({ generation, organization: studio.name })).toEqual(e.Option.none());
    expect(directory.keyReads).toEqual([acme.name, studio.name]);
    expect(yield* fs.readFileString(damaged)).toBe("damaged\n");
  }));

test.each([
  { change: "key rotation", next: { ...acmeTenant, publicKey: publicKey(3) } },
  { change: "rename", next: { ...acmeTenant, name: "atelier" } },
  { change: "rename and key rotation", next: { ...acmeTenant, name: "atelier", publicKey: publicKey(3) } },
])("user whoami refreshes the same organization after a verified $change and rejects the old signing request", ({ next }) =>
  run(function* ({ directory, sessions, fs, agent, ssh }) {
    directory.otherMembers = [];
    yield* sessions.adopt(directory.session);
    const unrelated = path.join(ssh, "unmanaged.pub");
    yield* fs.writeFileString(unrelated, "unrelated key\n");
    const original = path.join(ssh, "acme.pub");
    const { generation, organization, organizationId, accountId } = yield* readAgentKey({ ...agent, organization: acme.name });
    const use = {
      _tag: "SignFile", organization, organizationId, accountId, publicKeyFile: original,
      namespace: "file", digest: "02".repeat(64),
    } as const;
    const signer = yield* authorizeInvocation({ ...agent, generation, use });

    // The first key reply alone cannot replace any file if the second tenant fails.
    directory.tenants = [next, studioTenant];
    directory.fault = "outage";
    directory.keyReads.length = 0;
    const refresh = { renew: true, includeOrganizations: true };
    expect((yield* sessions.whoIsSignedIn(refresh))._tag).toBe("Confirmed");
    expect(directory.keyReads).toEqual([next.name, studio.name]);
    expect(yield* fs.readFileString(original)).toBe(acmeTenant.publicKey + "\n");
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "studio.pub", "unmanaged.pub"]);

    directory.fault = "";
    directory.unbound.add(studio.name);
    const who = yield* sessions.whoIsSignedIn(refresh);
    expect(who._tag === "Confirmed" && who.organizations).toEqual([next.name, studio.name]);
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual([next.name + ".pub", "studio.pub", "unmanaged.pub"]);
    expect(yield* fs.readFileString(path.join(ssh, next.name + ".pub"))).toBe(next.publicKey + "\n");
    expect(yield* fs.readFileString(path.join(ssh, "studio.pub"))).toBe(studioTenant.publicKey + "\n");
    expect(yield* fs.readFileString(unrelated)).toBe("unrelated key\n");
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: studio.name }))).toBe(true);

    const stale = yield* e.Effect.result(e.Effect.gen(() => signer.sign({
      data: signedFile(use), sessionBinding: e.Option.none(),
    })));
    expect(e.Result.isFailure(stale)).toBe(true);
    expect(directory.signRequests).toEqual([]);
    expect(yield* readAgentKey({ ...agent, organization: next.name })).toEqual({
      _tag: "OrganizationAgentKey", generation, organization: next.name, organizationId: acme.id, accountId, publicKey: next.publicKey,
    });
    directory.unbound.clear();
    expect((yield* readAgentKey({ ...agent, organization: studio.name })).publicKey).toBe(studioTenant.publicKey);
  }));

test("a selected refresh cannot retire an unread organization or move its key to a new name", () =>
  run(function* ({ directory, sessions, fs, ssh }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const renamed = { ...acmeTenant, name: "atelier" };
    directory.tenants = [renamed, studioTenant];
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(e.Option.isSome(yield* sessions.currentOrganizationKey({ generation, organization: studio.name }))).toBe(true);
    expect(directory.issuedFor).toEqual([studio.name]);
    expect(directory.keyReads).toEqual([studio.name]);
    directory.unbound.add(studio.name);
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(yield* sessions.currentOrganizationKey({ generation, organization: studio.name })).toEqual(e.Option.none());
    expect(directory.issuedFor).toEqual([studio.name]);
    expect(directory.keyReads).toEqual([]);
    directory.unbound.clear();
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "studio.pub"]);
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: renamed.name }))).toBe(true);
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "studio.pub"]);
    expect(yield* fs.readFileString(path.join(ssh, "acme.pub"))).toBe(acmeTenant.publicKey + "\n");
    yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["atelier.pub", "studio.pub"]);
    expect(yield* sessions.currentOrganizationKey({ generation, organization: renamed.name })).toEqual(e.Option.some({
      organization: renamed.name, organizationId: acme.id, publicKey: acmeTenant.publicKey,
    }));
  }));

function* studioSigner({ directory, sessions, agent, ssh }: Fixture) {
  yield* sessions.adopt(directory.session);
  const { generation, organization, organizationId, accountId } = yield* readAgentKey({ ...agent, organization: studio.name });
  const use = {
    _tag: "SignFile", organization, organizationId, accountId, publicKeyFile: path.join(ssh, "studio.pub"),
    namespace: "file", digest: "02".repeat(64),
  } as const;
  const signer = yield* authorizeInvocation({ ...agent, generation, use });
  const sign = () => e.Effect.gen(() => signer.sign({ data: signedFile(use), sessionBinding: e.Option.none() }));
  return { generation, use, sign };
}

test.each([
  { change: "vacant old name", holders: [], key: publicKey(3) },
  { change: "reused old name", holders: [{ ...newStudio, publicKey: publicKey(3) }], key: studioTenant.publicKey },
  { change: "reused old name and rotated key", holders: [newStudio], key: publicKey(3) },
])("selecting the old name before user whoami refuses the stale signer and preserves a verified rename ($change)", ({ holders, key }) =>
  run(function* (fixture) {
    const { directory, sessions, fs, agent, ssh } = fixture;
    const { generation, use, sign } = yield* studioSigner(fixture);
    const { organization, organizationId, accountId } = use;
    const renamed = { ...studioTenant, name: "atelier", publicKey: key };
    directory.tenants = [acmeTenant, renamed, ...holders];
    const selectOld = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization }));
    directory.keyReads.length = 0;
    directory.fault = "outage";
    expect(e.Result.isFailure(yield* e.Effect.result(selectOld()))).toBe(true);
    expect(directory.keyReads).toEqual([renamed.name]);
    expect(yield* fs.readFileString(use.publicKeyFile)).toBe(studioTenant.publicKey + "\n");

    directory.fault = "";
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(yield* selectOld()).toEqual(e.Option.none());
    expect(directory.issuedFor).toEqual([...holders.map(holder => holder.name), renamed.name]);
    expect(directory.keyReads).toEqual([renamed.name]);
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "atelier.pub"]);
    expect(yield* fs.readFileString(path.join(ssh, "atelier.pub"))).toBe(renamed.publicKey + "\n");
    expect(e.Result.isFailure(yield* e.Effect.result(sign()))).toBe(true);
    expect(directory.signRequests).toEqual([]);
    expect(directory.keyReads).toEqual([renamed.name]);

    const who = yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(who._tag).toBe("Confirmed");
    expect((yield* fs.readDirectory(ssh)).sort()).toEqual(["acme.pub", "atelier.pub"]);
    expect(yield* fs.readFileString(path.join(ssh, "atelier.pub"))).toBe(renamed.publicKey + "\n");
    expect(yield* readAgentKey({ ...agent, organization: renamed.name })).toEqual({
      _tag: "OrganizationAgentKey", generation, organization: renamed.name, organizationId, accountId, publicKey: renamed.publicKey,
    });
    expect(yield* selectOld()).toEqual(e.Option.none());
  }));

test("a stale signer retires a reused name without reading the new holder's identical key when the original ID is gone", () =>
  run(function* (fixture) {
    const { directory, sessions, fs, ssh } = fixture;
    const { generation, use: { organization }, sign } = yield* studioSigner(fixture);
    directory.tenants = [acmeTenant, newStudio];
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(e.Result.isFailure(yield* e.Effect.result(sign()))).toBe(true);
    expect(directory.signRequests).toEqual([]);
    expect(directory.issuedFor).toEqual([studio.name]);
    expect(directory.keyReads).toEqual([]);
    expect(yield* fs.readDirectory(ssh)).toEqual(["acme.pub"]);
    expect(yield* sessions.currentOrganizationKey({ generation, organization })).toEqual(e.Option.none());

    directory.tenants = [acmeTenant, studioTenant];
    yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(yield* sessions.currentOrganizationKey({ generation, organization })).toEqual(e.Option.none());
    expect(yield* fs.readDirectory(ssh)).toEqual(["acme.pub"]);
  }));

test("a removed name stays retired when a new managed destination has the same key but a different ID", () =>
  run(function* ({ directory, sessions, fs, ssh }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const unrelated = { ...acmeTenant, name: "atelier", id: "org-3" };
    directory.tenants = [studioTenant, unrelated];
    directory.issuedFor.length = 0;
    directory.keyReads.length = 0;
    expect(yield* sessions.currentOrganizationKey({ generation, organization: acme.name })).toEqual(e.Option.none());
    expect(directory.issuedFor).toEqual([unrelated.name]);
    expect(directory.keyReads).toEqual([]);
    expect(yield* fs.readDirectory(ssh)).toEqual(["studio.pub"]);
    directory.tenants = [studioTenant, acmeTenant];
    yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true });
    expect(yield* sessions.currentOrganizationKey({ generation, organization: acme.name })).toEqual(e.Option.none());
    expect(yield* fs.readDirectory(ssh)).toEqual(["studio.pub"]);
  }));

test("user whoami cannot transfer a cached key to a new ID or restore the original membership", () =>
  run(function* ({ directory, sessions, fs, ssh }) {
    directory.otherMembers = [];
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(directory.session);
    const replacement = { ...acmeTenant, id: "org-3", url: "https://tenant-three.convex.cloud" };
    directory.tenants = [replacement, studioTenant];
    const refresh = { renew: true, includeOrganizations: true };
    yield* sessions.whoIsSignedIn(refresh);
    expect(yield* fs.readDirectory(ssh)).toEqual(["studio.pub"]);
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: acme.name }))).toBe(true);

    const added = { ...replacement, name: "third", publicKey: publicKey(3) };
    directory.tenants = [acmeTenant, added, studioTenant];
    directory.keyReads.length = 0;
    const who = yield* sessions.whoIsSignedIn(refresh);
    expect(who._tag === "Confirmed" && who.organizations).toEqual([acme.name, studio.name, added.name]);
    expect(directory.keyReads.sort()).toEqual([acme.name, studio.name, added.name]);
    expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([
      { organization: studio.name, organizationId: studio.id, publicKey: studioTenant.publicKey },
    ]));
    for (const organization of [acme.name, added.name]) {
      expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization }))).toBe(true);
    }
    expect(yield* fs.readDirectory(ssh)).toEqual(["studio.pub"]);
  }));

test.each(["case collision", "repeated name", "shared destination", "mixed accounts", "removed during lookup"].map(fault => ({ fault })))(
  "an ambiguous or changing roster cannot publish a login ($fault)", ({ fault }) =>
    run(function* ({ directory, sessions }) {
      directory.fault = fault;
      directory.unbound.add(studio.name);
      if (fault === "case collision") directory.otherMembers.push({ name: "Acme" });
      if (fault === "repeated name") directory.otherMembers.push({ name: acme.name });
      if (fault === "shared destination") directory.otherMembers.push(managed({ name: "alias", url: acme.url }));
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
