import { BunServices } from "@effect/platform-bun";
import { convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import type { EffectGen } from "effective-modules";
import { OSPlatformImpl } from "jive-abstract-library";
import { generateKeyPairSync, sign } from "node:crypto";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import type { ISession } from "@/modules/session/interface";
import { TerminalSignInPromptImpl } from "@/modules/session/sign-in-prompt";
import { ThroughDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { DirectAgent } from "@/modules/signing-agent/direct-agent";
import { authorizeInvocation, readAgentKey, type AgentDependencies } from "@/modules/signing-agent/organization-authority";
import { authentication, signedFile, validSignature } from "@/modules/signing-agent/organization-wire";
import { failure, identitiesAnswer, signResponse, sshString } from "@/modules/signing-agent/protocol";
import { JiveServerImpl } from "./impl";
import { OrganizationKeyDirectoryLayer } from "./organization-ssh";

const field = (text: string) => sshString(Buffer.from(text));
const blob = (bytes: Uint8Array) => e.Bytes.concat([field("ssh-ed25519"), sshString(bytes)]);
function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyBlob = blob(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
  return {
    keyBlob, line: "ssh-ed25519 " + Buffer.from(keyBlob).toString("base64"),
    signature: (bytes: Uint8Array) => blob(sign(null, bytes, privateKey)),
  };
}
const acme = { name: "acme", id: "stable-1", url: "https://first-org.convex.cloud", key: keyPair() };
const studio = { name: "studio", id: "stable-2", url: "https://second-org.convex.cloud", key: keyPair() };
const host = keyPair();
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const success = (value: unknown) => Response.json({ status: "success", value });
const challenge = e.Schema.is(e.Schema.String.check(e.Schema.isUUID(4)));
const decode = e.Schema.decodeUnknownSync(e.Schema.Struct({
  path: e.Schema.String, args: e.Schema.JsonObject, format: e.Schema.Literal("convex_encoded_json"),
}));
const decodeSign = e.Schema.decodeUnknownSync(e.Schema.Struct({
  data: e.Schema.Struct({ $bytes: e.Schema.String }), publicKey: e.Schema.String,
  use: e.Schema.Union([
    e.Schema.Struct({ operation: e.Schema.Literal("file"), namespace: e.Schema.String }),
    e.Schema.Struct({ operation: e.Schema.Literal("ssh"), user: e.Schema.String }),
  ]),
}), { onExcessProperty: "error" });

/** Exercise the real socket, claim, membership client and key cache with isolated HTTP, machine and host keys. */
class Issuer {
  installed = true;
  live = true;
  account = "account-1";
  session = "fixture-personal-session-one";
  role = "owner";
  readonly membersOnly = new Set<string>();
  members = [acme, studio];
  fault = "";
  readonly calls: string[] = [];
  readonly uses: Array<ReturnType<typeof decodeSign>["use"]> = [];
  readonly violations: string[] = [];
  private readonly nonces = new Set<string>();
  private readonly issued = new Map<string, object>();
  private readonly withdrawn = new Set<string>();
  private readonly tokens = new Map<string, string>();
  private readonly expiresAt = Date.now() + 3_600_000;

  replaceMembership() {
    for (const check of this.issued.keys()) this.withdrawn.add(check);
  }

  readonly fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const authorization = request.headers.get("authorization");
    if (request.redirect !== "error") this.violations.push("redirect");
    if (request.url === convexSiteUrl + "/sign-in-requests") {
      if (authorization) this.violations.push("login bearer");
      return Response.json({ status: "opened", request: {
        requestId: "fixture-request", claimSecret: "fixture-claim", expiresAt: this.expiresAt,
        loginUrl: "https://fixture.invalid/login", approvalDevices: 0,
      } });
    }
    const { path: name, args } = decode(await request.json());
    this.calls.push(name);
    const tenant = this.members.find(member => request.url === member.url + "/api/action");
    if (tenant) {
      if (!authorization || this.tokens.get(authorization) !== tenant.url ||
          JSON.stringify(args).includes(this.session)) this.violations.push("wrong credentials");
      if (name === "ssh:publicKey") {
        if (Object.keys(args).length) this.violations.push("unexpected public key arguments");
        if (tenant === studio && this.fault === "missing") return success(null);
        if (tenant === studio && this.fault === "partial") {
          return Response.json({ status: "error", errorMessage: "private server diagnostic " + authorization });
        }
        return success({
          organization: this.fault === "wrong name" ? "other" : tenant.name,
          organizationId: this.fault === "wrong id" ? "other-id" : tenant.id,
          publicKey: tenant.key.line + " jive.sh",
        });
      }
      if (name === "ssh:sign") {
        const body = decodeSign(args);
        if (body.publicKey !== tenant.key.line + " jive.sh") this.violations.push("wrong key");
        this.uses.push(body.use);
        if (this.fault === "revoke after sign") this.live = false;
        const key = this.fault === "wrong signer" ? studio.key : tenant.key;
        return success({ signature: { $bytes: Buffer.from(key.signature(Buffer.from(body.data.$bytes, "base64"))).toString("base64") } });
      }
    }
    const kind = name === "organizations:currentMember" ? "mutation" :
      name === "organizations:accessToken" || name === "signInRequests:claim" ? "action" : "query";
    if (authorization || request.url !== convexUrl + "/api/" + kind) this.violations.push("incorrect core dispatch");
    if (name === "signInRequests:claim") {
      if (this.fault === "pending") return success({ status: "pending" });
      return success({ status: "approved", sessionToken: this.session, expiresAt: this.expiresAt });
    }
    if (name === "organizations:currentMember") {
      const { membershipCheck, nonce, ...member } = args;
      if (typeof membershipCheck !== "string" || !e.Equal.equals(this.issued.get(membershipCheck), member) ||
          !challenge(nonce) || this.nonces.has(nonce)) {
        this.violations.push("invalid challenge");
        return success(null);
      }
      this.nonces.add(nonce);
      if (!this.live || this.withdrawn.has(membershipCheck) || this.fault === "revoked") return success(null);
      return success({
        ...member, nonce: this.fault === "replayed" ? crypto.randomUUID() : nonce,
        account: this.fault === "wrong account" ? "other" : member["account"],
        ...(this.fault === "unexpected field" ? { membershipCheck } : {}),
      });
    }
    if (args["sessionToken"] !== this.session) this.violations.push("wrong session");
    if (name === "accounts:me") return success(this.live ? { username: "no-id-in-handle", sessionExpiresAt: this.expiresAt } : null);
    if (name === "organizations:list") return success(this.members.map(member => ({
      name: member.name, codeRepositories: [],
      convexServer: {
        hosting: this.fault === "self-hosted" ? "selfHosted" : "managed",
        url: this.fault === "shared deployment" ? acme.url : member.url,
      },
    })));
    if (name === "organizations:accessToken") {
      if (Object.keys(args).sort().join(",") !== "organization,sessionToken") this.violations.push("unexpected token arguments");
      const selected = this.members.find(member => member.name === args["organization"])!;
      const role = this.membersOnly.has(selected.name) ? "member" : this.role;
      const iat = Math.floor(Date.now() / 1000);
      const exp = this.fault === "expired" ? iat - 1 : iat + 600;
      const header = encode({ alg: "ES256", typ: "jive-organization-access+jwt", kid: "fixture" });
      const membershipCheck = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      this.issued.set(membershipCheck, {
        account: this.account, organization: selected.name, organizationId: selected.id,
        deployment: selected.url, role, expiresAt: exp * 1000,
      });
      const payload = encode({
        iss: convexUrl, aud: "jive-organization-access:" + selected.name, sub: this.account, role, iat, exp,
        organization: selected.name, organizationId: selected.id,
        deployment: this.fault === "retargeted" ? "https://unrelated.convex.cloud" : selected.url,
        membershipCheck: this.fault === "legacy" ? undefined : membershipCheck,
        membershipExpiresAt: exp * 1000, ...(this.fault === "worker" ? { device: "machine" } : {}),
      });
      const token = [header, payload, "A".repeat(86)].join(".");
      this.tokens.set("Bearer " + token, selected.url);
      return success({ token, expiresAt: exp * 1000 });
    }
    this.violations.push("unexpected operation");
    return Response.json({ status: "error", errorMessage: "Unexpected operation" });
  }, { preconnect: globalThis.fetch.preconnect });
}

interface Fixture {
  readonly issuer: Issuer;
  readonly sessions: ISession;
  readonly client: IDaemonClient;
  readonly agent: AgentDependencies;
  readonly acmeFile: string;
  readonly studioFile: string;
  readonly fs: e.FileSystem.FileSystem;
}

function run(body: (fixture: Fixture) => EffectGen<void, unknown, e.FileSystem.FileSystem>) {
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const issuer = new Issuer();
    const fs = yield* e.FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".js-" });
    const paths = jiveHomePaths(homeDirectory);
    yield* fs.makeDirectory(paths.jiveHome, { mode: 0o700 });
    const layer = e.pipe(
      ExtensionDaemonImpl.Layer,
      e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
      e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.Layer),
      e.Layer.provideMerge(MachineSignInImpl.Layer),
      e.Layer.provideMerge(MachineIdentityImpl.mockLayer({
        *describe() { return { publicKey: "fixture-machine", osName: "fixture", keyStorage: "file" as const }; },
        *sign() { return "fixture-machine-signature"; },
      })),
      e.Layer.provideMerge(SessionImpl.Layer),
      e.Layer.provideMerge(ThroughDaemonSignInRouteImpl.Layer),
      e.Layer.provideMerge(TerminalSignInPromptImpl.mockLayer({ *show() {} })),
      e.Layer.provideMerge(DaemonClientImpl.Layer),
      e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(JiveServerImpl.Layer),
      e.Layer.provideMerge(FetchHttpClient.layer),
      e.Layer.provideMerge(OSPlatformImpl.mockLayer({
        *getHomeDirectory() { return homeDirectory; },
        *spawnProcess(input) {
          expect(input.command).toBe("/usr/bin/ssh-keygen");
          expect(input.args).toEqual(["-F", "[host.invalid]:2222", "-f", path.join(homeDirectory, ".ssh", "known_hosts")]);
          const entry = "[host.invalid]:2222 " + host.line + "\n";
          return { exitCode: 0, stderr: "", stdout: issuer.fault === "ambiguous host" ? entry + "host " + acme.key.line : entry };
        },
      })),
    );
    yield* e.pipe(e.Effect.gen(function* () {
      yield* serveExtensionDaemon(paths.daemonSocket, () => issuer.installed);
      const sessions = yield* modules.session;
      const server = yield* modules.jiveServer;
      const client = yield* modules.daemonClient;
      const ssh = server.organizationSsh;
      if (!ssh) return yield* e.Effect.die("Missing organization SSH service");
      yield* body({
        issuer, sessions, client, fs, acmeFile: path.join(paths.sshDirectory, "acme.pub"),
        studioFile: path.join(paths.sshDirectory, "studio.pub"),
        agent: { server, sessions, ssh, homeDirectory, active: () => true },
      });
      expect(issuer.violations).toEqual([]);
      expect(yield* fs.exists(paths.accountPublicKeyFile)).toBe(false);
    }), e.Effect.provide(OrganizationKeyDirectoryLayer), e.Effect.provide(layer),
    e.Effect.provideService(FetchHttpClient.Fetch, issuer.fetch));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer), e.Effect.provide(e.Logger.layer([]))));
}

const organizationLogin = { requireOrganizationKeys: true };
const digest = "02".repeat(64);
function* selection({ sessions, agent, acmeFile }: Fixture) {
  yield* sessions.signIn(organizationLogin);
  const { organization, organizationId, accountId, generation } = yield* readAgentKey({ ...agent, organization: "acme" });
  const identity = { organization, organizationId, accountId, publicKeyFile: acmeFile };
  const file = { ...identity, _tag: "SignFile", namespace: "file", digest } as const;
  const ssh = { ...identity, _tag: "Ssh", user: "dev", host: "host.invalid", port: 2222 } as const;
  return { file, ssh, generation };
}

function* boundClient({ sessions, agent, fs }: Fixture) {
  const known = path.join(agent.homeDirectory, ".ssh", "known_hosts");
  yield* fs.makeDirectory(path.dirname(known), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(known, "[host.invalid]:2222 " + host.line + "\n", { mode: 0o600 });
  const { session } = yield* sessions.signingLogin();
  const connection = new DirectAgent({ ...agent, sessions, session });
  const sessionId = crypto.getRandomValues(new Uint8Array(32));
  const bind = e.Bytes.concat([
    Uint8Array.of(27), field("session-bind@openssh.com"), sshString(host.keyBlob),
    sshString(sessionId), sshString(host.signature(sessionId)), Uint8Array.of(0),
  ]);
  expect(yield* connection.answer(bind)).toEqual(Uint8Array.of(6));
  const list = () => connection.answer(Uint8Array.of(11));
  const request = (input: { readonly key: typeof host; readonly hostKey?: Uint8Array }) => {
    const { key, hostKey } = input;
    const data = authentication({ sessionId, user: "dev", keyBlob: key.keyBlob, ...(hostKey ? { hostKey } : {}) });
    const message = e.Bytes.concat([Uint8Array.of(13), sshString(key.keyBlob), sshString(data), new Uint8Array(4)]);
    return { data, send: () => connection.answer(message) };
  };
  return { list, request, known, rebind: () => connection.answer(bind) };
}

test("the shared agent advertises only owners and signs only the exact listed key on that transport", () =>
  run(function* (fixture) {
    const { issuer, sessions } = fixture;
    issuer.membersOnly.add(acme.name);
    yield* sessions.signIn(organizationLogin);
    const owned = identitiesAnswer([{ keyBlob: studio.key.keyBlob, comment: studio.name }]);
    for (const maybeHostKey of [e.Option.none<Uint8Array>(), e.Option.some(host.keyBlob)]) {
      const client = yield* boundClient(fixture);
      expect(yield* client.list()).toEqual(owned);
      const selected = client.request({ key: studio.key, ...(e.Option.isSome(maybeHostKey) ? { hostKey: maybeHostKey.value } : {}) });
      expect(yield* selected.send()).toEqual(signResponse(studio.key.signature(selected.data)));
      expect(yield* selected.send()).toEqual(failure());
    }
    for (const request of [{ key: acme.key }, { key: host }, { key: studio.key, hostKey: acme.key.keyBlob }]) {
      const client = yield* boundClient(fixture);
      expect(yield* client.list()).toEqual(owned);
      expect(yield* client.request(request).send()).toEqual(failure());
      expect(yield* client.request({ key: studio.key }).send()).toEqual(failure());
    }
    const rebound = yield* boundClient(fixture);
    expect(yield* rebound.rebind()).toEqual(failure());
    expect(yield* rebound.list()).toEqual(failure());
    const unlisted = yield* boundClient(fixture);
    expect(yield* unlisted.request({ key: studio.key }).send()).toEqual(failure());
    issuer.role = "member";
    const empty = yield* boundClient(fixture);
    expect(yield* empty.list()).toEqual(identitiesAnswer([]));
    expect(yield* empty.request({ key: studio.key }).send()).toEqual(failure());
    expect(issuer.uses).toEqual(Array(2).fill({ operation: "ssh", user: "dev" }));
  }), 30_000);

test.each([
  "replacement owner", "role lost", "replacement login", "reused name", "revoked", "ambiguous host",
  "changed pin", "linked pin", "key substitution", "wrong signer", "revoke after sign",
].map(change => ({ change })))("the shared agent withholds a signature after $change", ({ change }) =>
  run(function* (fixture) {
    const { issuer, sessions, fs, acmeFile } = fixture;
    issuer.members = [acme];
    yield* sessions.signIn(organizationLogin);
    const client = yield* boundClient(fixture);
    expect(yield* client.list()).toEqual(identitiesAnswer([{ keyBlob: acme.key.keyBlob, comment: acme.name }]));
    switch (change) {
      case "replacement owner": issuer.replaceMembership(); break;
      case "role lost": issuer.role = "member"; break;
      case "replacement login":
        issuer.account = "account-2";
        issuer.session = "replacement-session-fixture";
        yield* sessions.signIn(organizationLogin);
        break;
      case "reused name": issuer.members = [{ ...acme, id: "new-org" }]; break;
      case "changed pin": yield* fs.writeFileString(client.known, "[other.invalid]:2222 " + host.line + "\n"); break;
      case "linked pin": yield* fs.link(client.known, client.known + ".other"); break;
      case "key substitution":
        yield* fs.rename(acmeFile, acmeFile + ".old");
        yield* fs.writeFileString(acmeFile, acme.key.line + "\n");
        break;
      default: issuer.fault = change;
    }
    const selected = client.request({ key: acme.key, hostKey: host.keyBlob });
    expect(yield* selected.send()).toEqual(failure());
    expect(yield* selected.send()).toEqual(failure());
    expect(issuer.uses).toHaveLength(change === "wrong signer" || change === "revoke after sign" ? 1 : 0);
  }));

test("an installed login publishes the complete directory, prunes a revoked key and never revives it without re-login", () =>
  run(function* (fixture) {
    const { issuer, sessions, agent, client, fs, acmeFile, studioFile } = fixture;
    const { file, generation } = yield* selection(fixture);
    expect(file.accountId).toBe(issuer.account);
    expect(file.organizationId).toBe(acme.id);
    expect(yield* fs.readFileString(acmeFile)).toBe(acme.key.line + "\n");
    expect(yield* fs.readFileString(studioFile)).toBe(studio.key.line + "\n");
    issuer.members = [studio];
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() =>
      readAgentKey({ ...agent, organization: "acme" }))))).toBe(true);
    expect(yield* fs.exists(acmeFile)).toBe(false);
    expect(yield* fs.exists(studioFile)).toBe(true);
    issuer.members = [acme];
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: "acme" }))).toBe(true);
    issuer.account = "account-2";
    issuer.session = "fixture-personal-session-two";
    const next = yield* selection(fixture);
    expect(next.file.accountId).toBe(issuer.account);
    expect(next.generation).not.toBe(generation);
    expect(yield* fs.exists(studioFile)).toBe(false);
    for (const stale of [
      { use: next.file, generation },
      { use: file, generation: next.generation },
      { use: { ...next.file, organizationId: studio.id }, generation: next.generation },
    ]) {
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => authorizeInvocation({ ...agent, ...stale }))))).toBe(true);
    }
    expect(issuer.uses).toEqual([]);
    yield* client.signOut();
    expect(yield* fs.exists(acmeFile)).toBe(false);
    expect(e.Option.isNone(yield* sessions.current())).toBe(true);
  }));

test("a failed replacement cannot publish partial keys or retire the previous generation", () =>
  run(function* (fixture) {
    const { issuer, sessions, fs, acmeFile, studioFile } = fixture;
    const { generation } = yield* selection(fixture);
    const previous = e.Option.getOrThrow(yield* sessions.current());
    issuer.session = "fixture-replacement";
    issuer.fault = "partial";
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.signIn(organizationLogin)));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("Bearer");
    expect(yield* sessions.isCurrent(previous)).toBe(true);
    expect(yield* fs.exists(acmeFile)).toBe(true);
    expect(yield* fs.exists(studioFile)).toBe(true);
    issuer.session = previous.sessionToken;
    issuer.fault = "missing";
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: "studio" }))).toBe(true);
    expect(yield* fs.exists(studioFile)).toBe(false);
  }));

test("all self-hosted memberships produce an empty organization login without a personal fallback", () =>
  run(function* ({ issuer, sessions, fs, acmeFile, studioFile }) {
    issuer.fault = "self-hosted";
    yield* sessions.signIn(organizationLogin);
    expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
    expect(issuer.calls).not.toContain("organizations:accessToken");
    expect(issuer.calls).not.toContain("ssh:publicKey");
    expect(yield* fs.exists(acmeFile)).toBe(false);
    expect(yield* fs.exists(studioFile)).toBe(false);
  }));

test.each([
  "retargeted", "worker", "legacy", "expired", "wrong account", "replayed", "revoked",
  "wrong name", "wrong id", "partial", "unexpected field", "shared deployment",
].map(fault => ({ fault })))("a $fault response cannot publish a session or key", ({ fault }) =>
  run(function* ({ issuer, sessions, fs, acmeFile, studioFile }) {
    issuer.fault = fault;
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.signIn(organizationLogin)));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private server diagnostic");
    expect(e.Option.isNone(yield* sessions.current())).toBe(true);
    expect(yield* fs.exists(acmeFile)).toBe(false);
    expect(yield* fs.exists(studioFile)).toBe(false);
    if (!["wrong name", "wrong id", "partial"].includes(fault)) expect(issuer.calls).not.toContain("ssh:publicKey");
    expect(issuer.calls).not.toContain("ssh:sign");
  }));

test("an unverified caller cannot request organization keys, and legacy sign-in does not depend on new endpoints", () =>
  run(function* ({ issuer, sessions, fs, acmeFile }) {
    issuer.installed = false;
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.signIn(organizationLogin))))).toBe(true);
    expect(issuer.calls).toEqual([]);
    issuer.fault = "legacy";
    yield* sessions.signIn();
    expect(issuer.calls).toEqual(["signInRequests:claim"]);
    expect(yield* fs.exists(acmeFile)).toBe(false);
  }));

test.each([{ first: "legacy" }, { first: "organization" }])(
  "a pending $first sign-in refuses a caller requiring the other key policy", ({ first }) =>
    run(function* ({ issuer, client, sessions, fs, acmeFile }) {
      issuer.fault = "pending";
      yield* client.startSignIn({ requireOrganizationKeys: first === "organization" });
      const joined = yield* e.Effect.result(e.Effect.gen(() =>
        client.startSignIn({ requireOrganizationKeys: first === "legacy" })));
      expect(e.Result.isFailure(joined) && joined.failure._tag).toBe("SignInFailed");
      expect(issuer.calls).not.toContain("signInRequests:addCaller");
      yield* client.signOut();
      expect(e.Option.isNone(yield* sessions.current())).toBe(true);
      expect(yield* fs.exists(acmeFile)).toBe(false);
    }),
);

test("only an owner's selected SSHSIG is signed, and a session revoked at core retires the key", () =>
  run(function* (fixture) {
    const { agent, issuer, fs, acmeFile } = fixture;
    const { generation, file } = yield* selection(fixture);
    const open = () => e.Effect.gen(() => authorizeInvocation({ ...agent, generation, use: file }));
    const message = { data: signedFile(file), sessionBinding: e.Option.none<Uint8Array>() };
    const signer = yield* open();
    expect(validSignature(yield* signer.sign(message))).toBe(true);
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => signer.sign(message))))).toBe(true);
    const other = yield* open();
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() =>
      other.sign({ ...message, data: signedFile({ ...file, digest: "03".repeat(64) }) }))))).toBe(true);
    const revoked = yield* open();
    issuer.role = "member";
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => revoked.sign(message))))).toBe(true);
    expect(e.Result.isFailure(yield* e.Effect.result(open()))).toBe(true);
    expect(issuer.uses).toEqual([{ operation: "file", namespace: "file" }]);
    issuer.live = false;
    expect(e.Result.isFailure(yield* e.Effect.result(open()))).toBe(true);
    expect(yield* fs.exists(acmeFile)).toBe(false);
  }));

test.each(["wrong signer", "revoke after sign"].map(fault => ({ fault })))("withhold a signature on $fault", ({ fault }) =>
  run(function* (fixture) {
    const { generation, file } = yield* selection(fixture);
    const signer = yield* authorizeInvocation({ ...fixture.agent, generation, use: file });
    fixture.issuer.fault = fault;
    const reply = yield* e.Effect.result(e.Effect.gen(() => signer.sign({ data: signedFile(file), sessionBinding: e.Option.none() })));
    expect(e.Result.isFailure(reply)).toBe(true);
    expect(fixture.issuer.uses).toHaveLength(1);
  }));

test("removing and re-adding the same owner cannot revive an open signing grant", () =>
  run(function* (fixture) {
    const { generation, file } = yield* selection(fixture);
    const signer = yield* authorizeInvocation({ ...fixture.agent, generation, use: file });
    fixture.issuer.replaceMembership();
    const result = yield* e.Effect.result(e.Effect.gen(() =>
      signer.sign({ data: signedFile(file), sessionBinding: e.Option.none() })));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(fixture.issuer.uses).toEqual([]);
  }));

test("direct SSH requires the independently pinned host and the exact session binding and cannot stand in for Git", () =>
  run(function* (fixture) {
    const { issuer, agent } = fixture;
    const { generation, ssh, file } = yield* selection(fixture);
    const open = (use: typeof ssh | typeof file | (Omit<typeof ssh, "user"> & { user: string })) =>
      e.Effect.gen(() => authorizeInvocation({ ...agent, generation, use }));
    expect(e.Result.isFailure(yield* e.Effect.result(open({ ...ssh, user: "git" })))).toBe(true);
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() =>
      authorizeInvocation({ ...agent, generation, use: { ...file, namespace: "git" } }))))).toBe(true);
    const sessionId = crypto.getRandomValues(new Uint8Array(32));
    const bind = (server: typeof host) => e.Option.some(e.Bytes.concat([
      Uint8Array.of(27), field("session-bind@openssh.com"), sshString(server.keyBlob),
      sshString(sessionId), sshString(server.signature(sessionId)), Uint8Array.of(0),
    ]));
    const sessionBinding = bind(host);
    const fields = { sessionId, user: ssh.user, keyBlob: acme.key.keyBlob };
    const plain = authentication(fields);
    const bound = authentication({ ...fields, hostKey: host.keyBlob });
    const other = authentication({ ...fields, hostKey: studio.key.keyBlob });
    const forwarded = e.Option.getOrThrow(sessionBinding).slice();
    forwarded[forwarded.length - 1] = 1;
    for (const message of [
      { data: plain, sessionBinding: e.Option.none<Uint8Array>() },
      { data: bound, sessionBinding: e.Option.none<Uint8Array>() },
      { data: bound, sessionBinding: e.Option.some(forwarded) },
      { data: other, sessionBinding }, { data: other, sessionBinding: bind(studio.key) },
      { data: bound.slice(0, -1), sessionBinding },
      { data: e.Bytes.concat([plain, sshString(host.keyBlob)]), sessionBinding },
    ]) {
      const refused = yield* open(ssh);
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => refused.sign(message))))).toBe(true);
    }
    expect(issuer.uses).toEqual([]);
    for (const data of [plain, bound]) {
      const signer = yield* open(ssh);
      expect(validSignature(yield* signer.sign({ data, sessionBinding }))).toBe(true);
    }
    const stale = yield* open(ssh);
    issuer.fault = "ambiguous host";
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => stale.sign({ data: bound, sessionBinding }))))).toBe(true);
    expect(e.Result.isFailure(yield* e.Effect.result(open(ssh)))).toBe(true);
    expect(issuer.uses).toEqual(Array(2).fill({ operation: "ssh", user: ssh.user }));
  }), 30_000);
