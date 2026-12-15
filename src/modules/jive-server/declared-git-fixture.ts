import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import { expect } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import type { EffectGen } from "effective-modules";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AccountKeyImpl } from "@/modules/account-key/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import type { IExtensionDaemon } from "@/modules/extension-daemon/interface";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { GitImpl } from "@/modules/git/impl";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { organizationJive } from "@/program";
import { JiveServerImpl } from "./impl";
import { JIVE_API_AUDIENCE, type IJiveServer } from "./interface";

export const site = { host: "github.com", id: "team/site", immutableId: "101", ownerImmutableId: "51" };
const child = { ...site, id: "team/child", immutableId: "102" };
export const head = "1".repeat(40);
export const pin = "2".repeat(40);
export const acme = { name: "acme", id: "org-1", url: "https://tenant-one.convex.cloud", connectionId: "forge:a" };
export const studio = { name: "studio", id: "org-2", url: "https://tenant-two.convex.cloud", connectionId: "forge:b" };
export const author = { name: "Ada Author", email: "ada@acme.example" };
export const person = "account-one";
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const success = (value: unknown) => Response.json({ status: "success", value });
const decode = e.Schema.decodeUnknownSync(e.Schema.Struct({
  path: e.Schema.String, args: e.Schema.JsonObject, format: e.Schema.Literal("convex_encoded_json"),
}));
const selection = e.Schema.decodeUnknownSync(e.Schema.Struct({
  repository: e.Schema.Struct({ host: e.Schema.String, id: e.Schema.String, immutableId: e.Schema.String, ownerImmutableId: e.Schema.String }),
  connectionId: e.Schema.String, commit: e.Schema.optionalKey(e.Schema.String),
}), { onExcessProperty: "error" });

class Directory {
  session = { generation: 7, sessionToken: "fixture-person-secret", expiresAt: Date.now() + 3_600_000 };
  installed = true;
  signedIn = true;
  live = true;
  account = person;
  members = [acme, studio];
  fault = "";
  readonly calls: string[] = [];
  readonly checkedConnections: string[] = [];
  readonly issued = new Set<string>();
  readonly invalidated = new Set<string>();
  readonly violations: string[] = [];
  readonly questions: string[] = [];
  readonly logs: string[] = [];
  readonly inventory: string[] = [];
  private readonly tokens = new Map<string, string>();

  private tenant(input: { tenant: typeof acme; path: string; args: e.Schema.JsonObject; bearer: string }) {
    const { tenant, path, args, bearer } = input;
    const first = tenant.name === acme.name;
    const scope = {
      organization: tenant.name, organizationId: tenant.id, accountId: this.account, expiresAt: Date.now() + 60_000,
    };
    const error = () => Response.json({ status: "error", errorMessage: "private tenant diagnostic " + bearer });
    if (path === "gitSetup:repositories") {
      if (Object.keys(args).length) this.violations.push("caller supplied inventory arguments");
      if (!first && this.fault === "offline") return error();
      const repositories = [site, ...(first ? [child] : [])].map(repo => ({
        ...repo, connections: [tenant.connectionId],
        ...(this.fault === "repinned" && first && repo === site ? { immutableId: "103" } : {}),
      }));
      const removed = this.fault === "undeclared" || (first && this.fault === "revoked");
      if (!first && this.fault === "revoked while waiting") this.fault = "revoked";
      return success({ ...scope, complete: this.fault !== "partial", repositories: removed ? [] : repositories });
    }
    const { connectionId, repository, commit } = selection(args);
    if (connectionId !== tenant.connectionId || (!e.Equal.equals(repository, site) && !(first && e.Equal.equals(repository, child))) ||
        (path !== "gitSetup:tree" && commit !== undefined)) this.violations.push("substituted selection");
    const result = { ...scope, repository, connectionId };
    if (path === "gitSetup:access") {
      this.checkedConnections.push(connectionId);
      if (this.fault === "denied") return error();
      return success(this.fault === "approval" ? { ...result, signing: true, transport: true } : result);
    }
    if (path === "gitSetup:identity") {
      if (this.fault === "logout") this.signedIn = false;
      if (this.fault === "membership removed") this.live = false;
      if (this.fault === "replace login") this.session = { ...this.session, generation: this.session.generation + 1 };
      if (this.fault === "replace deployment") this.members = [{ ...acme, url: "https://replacement.convex.cloud" }, studio];
      const gitIdentity = first ? author : { name: "Mo Author", email: "mo@studio.example" };
      return success({
        ...result, gitIdentity,
        ...(this.fault === "wrong account" ? { accountId: "other" } : {}),
        ...(this.fault === "wrong organization" ? { organizationId: "other" } : {}),
        ...(this.fault === "wrong connection" ? { connectionId: "forge:other" } : {}),
        ...(this.fault === "expired" ? { expiresAt: 1 } : {}),
        ...(this.fault === "wrong owner" ? { repository: { ...repository, ownerImmutableId: "52" } } : {}),
        ...(this.fault === "echo" ? { gitIdentity: { ...author, name: bearer } } : {}),
      });
    }
    if (path === "gitSetup:tree") {
      if (this.fault === "tree outage") return error();
      const root = repository.id === site.id;
      if (root ? commit !== undefined : commit !== pin) this.violations.push("incorrect Git revision");
      const link = { host: this.fault === "foreign host" ? "other.example" : site.host, id: child.id, commit: pin };
      return success({ ...result, commit: root || this.fault === "moved pin" ? head : pin, gitlinks: root ? [link] : [] });
    }
    this.violations.push("unexpected tenant operation");
    return error();
  }

  readonly fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const { path, args } = decode(await request.json());
    this.calls.push(path);
    const bearer = request.headers.get("authorization");
    if (request.redirect !== "error") this.violations.push("redirect");
    const tenant = this.members.find(member => request.url === member.url + "/api/action");
    if (tenant) {
      if (!bearer || this.tokens.get(bearer) !== tenant.url || JSON.stringify(args).includes(this.session.sessionToken)) {
        this.violations.push("wrong tenant credential");
      }
      return this.tenant({ tenant, path, args, bearer: bearer ?? "" });
    }
    const kind = path === "organizations:currentMember" ? "mutation" : path === "organizations:accessToken" ? "action" : "query";
    if (bearer || request.url !== convexUrl + "/api/" + kind) this.violations.push("wrong issuer");
    if (path === "organizations:currentMember") {
      const { membershipCheck, ...member } = args;
      if (typeof membershipCheck !== "string" || typeof member["nonce"] !== "string") this.violations.push("missing challenge");
      return success(this.live && this.issued.has(String(membershipCheck)) && !this.invalidated.has(String(membershipCheck))
        ? member : null);
    }
    if (args["sessionToken"] !== this.session.sessionToken) this.violations.push("wrong personal sign-in");
    if (path === "accounts:me") return success({ username: "display-name", sessionExpiresAt: this.session.expiresAt });
    if (path === "organizations:list") return success(this.members.map(({ name, url }) => ({
      name, convexServer: { hosting: "managed", url },
      // A deployment registration alone must not produce a match.
      codeRepositories: name === acme.name ? [{ owner: "team", name: "deploy-only" }] : [],
    })));
    if (path === "organizations:accessToken") {
      const member = this.members.find(entry => entry.name === args["organization"])!;
      const iat = Math.floor(Date.now() / 1000);
      const exp = iat + 600;
      const header = encode({ typ: "jive-organization-access+jwt", alg: "ES256", kid: "fixture" });
      const membershipCheck = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      this.issued.add(membershipCheck);
      const payload = encode({
        iss: JIVE_API_AUDIENCE, aud: "jive-organization-access:" + member.name, sub: this.account, iat, exp, role: "member",
        organization: member.name, organizationId: member.id, membershipCheck, membershipExpiresAt: exp * 1000,
        deployment: this.fault === "misdirected" ? "https://other.convex.cloud" : member.url,
      });
      const token = [header, payload, "A".repeat(86)].join(".");
      this.tokens.set("Bearer " + token, member.url);
      return success({ token, expiresAt: exp * 1000 });
    }
    this.violations.push("unexpected core operation");
    return Response.json({ status: "error", errorMessage: "unexpected core operation" });
  }, { preconnect: globalThis.fetch.preconnect });
}

interface Fixture {
  readonly directory: Directory;
  readonly client: IDaemonClient;
  readonly daemon: IExtensionDaemon;
  readonly server: IJiveServer;
  command(args: string[]): e.Effect.Effect<e.Result.Result<unknown, unknown>>;
}

/** Run the real candidate command tree, client, Unix socket, server and issuer against a fixture transport. */
export function runDeclaredGit(check: (fixture: Fixture) => EffectGen<void, unknown>) {
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const directory = new Directory();
    const fs = yield* e.FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".dg-" });
    const paths = jiveHomePaths(home);
    yield* fs.makeDirectory(paths.jiveHome, { mode: 0o700 });
    const platform = OSPlatformImpl.mockLayer({
      *getHomeDirectory() { return home; },
      *getCurrentDirectory() { return home; },
      *getExecutablePath() { return "/fixture/jive"; },
      *readEnv(name) { return name === "JIVE_SSH_ORG" ? e.Option.some("studio") : e.Option.none(); },
    });
    const layer = e.pipe(
      ExtensionDaemonImpl.Layer,
      e.Layer.provideMerge(DaemonClientImpl.Layer),
      e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
      e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.mockLayer({})),
      e.Layer.provideMerge(MachineSignInImpl.mockLayer({})),
      e.Layer.provideMerge(MachineIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(SessionImpl.mockLayer({
        *readCurrent() { return directory.signedIn ? e.Option.some(directory.session) : e.Option.none(); },
        *isCurrent(session) { return directory.signedIn && e.Equal.equals(session, directory.session); },
      })),
      e.Layer.provideMerge(JiveServerImpl.Layer),
      e.Layer.provideMerge(FetchHttpClient.layer),
      e.Layer.provideMerge(platform),
    );
    yield* e.pipe(e.Effect.gen(function* () {
      yield* serveExtensionDaemon(paths.daemonSocket, () => directory.installed);
      const client = yield* modules.daemonClient;
      const daemon = yield* modules.extensionDaemon;
      const program = yield* organizationJive;
      const command = (args: string[]) => e.pipe(
        Cli.run(program, { version: "0.0.0-test" }),
        e.Effect.provide(e.Logger.layer([e.Logger.make(({ message }) => { directory.logs.push(String(message)); })])),
        e.Effect.provideService(modules.daemonClient, client),
        e.Effect.provide(TerminalPromptImpl.mockLayer({ *ask(question) { directory.questions.push(question); return "1"; } })),
        e.Effect.provide(AccountKeyImpl.mockLayer({})),
        e.Effect.provide(ToolStateImpl.mockLayer({ *findWorkspaceRoot() { return e.Option.some(home); } })),
        e.Effect.provide(GitImpl.mockLayer({
          *checkoutInventory(request) {
            directory.inventory.push(request._tag);
            return { repositories: [{ owner: "team", name: "site" }], existing: [], fetches: [] };
          },
        })),
        e.Effect.provide(ModulesLayer),
        e.Effect.provide(platform),
        e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(args) })),
        e.Effect.provide(BunServices.layer),
        e.Effect.result,
      );
      yield* check({ directory, client, daemon, command, server: yield* modules.jiveServer });
      expect(directory.violations).toEqual([]);
    }), e.Effect.provide(layer), e.Effect.provideService(FetchHttpClient.Fetch, directory.fetch));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer), e.Effect.provide(e.Logger.layer([]))));
}
