import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { JIVE_API_AUDIENCE } from "./interface";

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const success = (value: unknown) => Response.json({ status: "success", value });
const challenge = e.Schema.is(e.Schema.String.check(e.Schema.isUUID(4)));
const decode = e.Schema.decodeUnknownSync(e.Schema.Struct({
  path: e.Schema.String, args: e.Schema.JsonObject, format: e.Schema.Literal("convex_encoded_json"),
}), { onExcessProperty: "error" });
const action = e.Schema.decodeUnknownSync(e.Schema.Struct({ request: e.Schema.JsonObject }), { onExcessProperty: "error" });
const pair = { provider: "git-host", resourceType: "repository" };
const pin = { immutableId: "42", ownerImmutableId: "17" };
const repository = { id: "team/web", organization: "Team", name: "Web", ...pin };
const organization = "acme";
const revision = "revision-1";

interface Call {
  readonly path: string;
  readonly request: e.Schema.JsonObject;
}

/** In-memory core and organization HTTP responses. All directory, socket and action dispatch is real. */
export class OperatorFixture {
  installed = true;
  session = { sessionToken: "fixture-private-session", expiresAt: Date.now() + 3_600_000, generation: 1 };
  sessionReads = 0;
  account = "account-1";
  role = "owner";
  deployment = "https://acme.convex.cloud";
  organizationId = "organization-1";
  fault = "";
  taskReply?: e.Schema.JsonObject;
  live = true;
  readonly calls: Call[] = [];
  readonly history: string[] = [];
  readonly prompts: string[] = [];
  readonly violations: string[] = [];
  private readonly nonces = new Set<string>();
  private readonly issued = new Map<string, object>();
  private readonly withdrawn = new Set<string>();
  private readonly tokens = new Map<string, string>();

  get commands() {
    return this.calls.filter(({ request }) => request["_tag"] !== "Support");
  }

  choose(question: string) {
    this.prompts.push(question);
    switch (this.fault) {
      case "new login": this.session = { ...this.session, generation: 2 }; break;
      case "new account": this.account = "account-2"; break;
      case "new organization": this.organizationId = "organization-2"; break;
      case "new deployment": this.deployment = "https://moved.convex.cloud"; break;
      case "rejoined": for (const key of this.issued.keys()) this.withdrawn.add(key); break;
      case "demoted": this.role = "member"; break;
      case "cancelled": return "";
    }
    return "1";
  }

  private issue() {
    const iat = Math.floor(Date.now() / 1000);
    const exp = this.fault === "expired" ? iat - 1 : iat + 600;
    const { account, role, deployment, organizationId } = this;
    const membershipCheck = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    this.issued.set(membershipCheck, { account, role, deployment, organizationId, organization, expiresAt: exp * 1000 });
    const header = encode({ alg: "ES256", typ: "jive-organization-access+jwt", kid: "fixture" });
    const payload = encode({
      iss: JIVE_API_AUDIENCE, aud: "jive-organization-access:" + organization, sub: account, role, iat, exp,
      organization, organizationId, deployment: this.fault === "retargeted" ? "https://other.convex.cloud" : deployment,
      membershipCheck: this.fault === "unbound" ? undefined : membershipCheck,
      membershipExpiresAt: exp * 1000, ...(this.fault === "worker" ? { device: "machine" } : {}),
    });
    const token = [header, payload, "A".repeat(86)].join(".");
    this.tokens.set("Bearer " + token, deployment);
    return success({ token, expiresAt: exp * 1000 });
  }

  private current(args: e.Schema.JsonObject) {
    const { membershipCheck, nonce, ...fields } = args;
    if (typeof membershipCheck !== "string" || !e.Equal.equals(this.issued.get(membershipCheck), fields) ||
        !challenge(nonce) || this.nonces.has(nonce)) {
      this.violations.push("incorrect member or reused challenge");
      return success(null);
    }
    this.nonces.add(nonce);
    if (!this.live || this.withdrawn.has(membershipCheck)) return success(null);
    return success({ ...fields, nonce: this.fault === "wrong nonce" ? crypto.randomUUID() : nonce,
      ...(this.fault === "wrong account" ? { account: "other" } : {}),
      ...(this.fault === "extra claim" ? { membershipCheck } : {}),
    });
  }

  private tenant({ path, request }: Call) {
    this.calls.push({ path, request });
    const tag = request["_tag"];
    const support = tag === "Support";
    if (path === "workflows:writeTask" && this.role !== "owner") return success({ status: "refused" });
    if (this.fault === "missing" || (!support && this.fault === "unmounted")) {
      return Response.json({
        code: "FunctionPathNotFound", message: "Could not find public function for '" + path + "'.",
      }, { status: 404 });
    }
    if (support) {
      if (this.fault === "revoke after probe") this.live = false;
      if (this.fault === "unsupported" || this.fault === "unsupported " + path ||
          this.fault === "unsupported " + request["operation"]) return success({ status: "unsupported" });
      if (this.fault === "denied probe") return success({ status: "refused" });
      if (this.fault === "active probe") return success({ status: "active", step: "private diagnostic" });
      if (this.fault === "wrong envelope") return success({ status: "ok", value: true });
      return success({
        status: "supported", version: this.fault === "wrong version" ? 2 : 1,
        operation: this.fault === "wrong operation" ? "Other" : request["operation"],
        ...(this.fault === "extra probe field" ? { action: path } : {}),
      });
    }
    if (this.fault === "revoke after command") this.live = false;
    if (this.fault === "logout after command") this.session = { ...this.session, generation: 2 };
    if (this.fault === "lost reply") return Response.json({ status: "error", errorMessage: "private diagnostic" });
    if (this.fault === "unsupported command" || this.fault === "unavailable mount " + path) return success({ status: "unsupported" });
    if (this.fault === "probe as result") return success({ status: "supported", version: 1, operation: tag });
    if (["ambiguous", "refused", "unavailable"].includes(this.fault)) return success({ status: this.fault });
    const ok = (value: unknown) => success({
      status: "ok", value, ...(this.fault === "extra result field" ? { detail: "private diagnostic" } : {}),
    });
    switch (path) {
      case "workflows:writeTask": {
        if (this.taskReply !== undefined) return success(this.taskReply);
        const echo = (step: string | undefined) => tag === "MoveTo" ? success({ status: "active", step }) : ok(step);
        if (this.fault === "session echo") return echo(this.session.sessionToken);
        if (this.fault === "bearer echo") return echo(this.tokens.keys().next().value?.slice("Bearer ".length));
        if (this.fault === "reference echo") return echo(this.issued.keys().next().value);
        if (this.fault === "wrong result") return ok(tag === "Create" ? null : "task-1");
        return ok(tag === "Create" ? "task-1" : null);
      }
      case "dependencies:connectorIndex": {
        const changed = this.fault === "revision changed" && this.prompts.length > 0;
        const scope = { name: organization, revision: changed ? "revision-2" : revision, _tag: tag };
        return ok(tag === "Install"
          ? { ...scope, available: [{ connector: "github", offers: [pair] }] }
          : { ...scope, mounts: ["forge"] });
      }
      case "dependencies:changeConnector": return ok("accepted");
      case "namedResources:index": {
        const moved = this.fault === "binding moved" && this.commands.some((call) => call.path === "namedResources:call");
        const connection = moved ? "forge:first" : "forge:second";
        return ok({
          organization, bindings: [{ provider: "git-host", type: "repository", name: "site", instance: "team/web", connection, repository: pin }],
          groups: { categories: [{ kind: "git-host", connectors: [{
            mount: "forge", resourceTypes: ["repository"], connections: [{ connectionId: connection, enabled: [pair] }],
          }] }] },
        });
      }
      case "namedResources:call": {
        const repeat = this.commands.filter((call) => call.path === path).length > 1;
        if (this.fault === "grant lost" && repeat) return success({ status: "refused" });
        if (this.fault === "name reused") return ok({ ...repository, immutableId: "43" });
        if (this.fault === "owner moved") return ok({ ...repository, ownerImmutableId: "18" });
        if (this.fault === "different name") return ok({ ...repository, name: "Other" });
        return ok(repository);
      }
      default: this.violations.push("unexpected action"); return success(null);
    }
  }

  readonly fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const http = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const authorization = http.headers.get("authorization");
    if (http.redirect !== "error" || http.method !== "POST") this.violations.push("unsafe request");
    const { path, args } = decode(await http.json());
    this.history.push(path);
    if (http.url === this.deployment + "/api/query" && path === "workflowView:taskIds") {
      if (!authorization || this.tokens.get(authorization) !== this.deployment ||
          !e.Equal.equals(args, { workflow: "release", paginationOpts: { numItems: 100, cursor: null } })) {
        this.violations.push("incorrect retained task query");
      }
      return success({ page: ["task-1"], isDone: true, continueCursor: "" });
    }
    if (http.url === this.deployment + "/api/action") {
      if (!authorization || this.tokens.get(authorization) !== this.deployment ||
          JSON.stringify(args).includes(this.session.sessionToken)) this.violations.push("wrong tenant credentials");
      return this.tenant({ path, ...action(args) });
    }
    const kind = path === "organizations:currentMember" ? "mutation" : path === "organizations:accessToken" ? "action" : "query";
    if (authorization || http.url !== convexUrl + "/api/" + kind) this.violations.push("incorrect core dispatch");
    if (path === "organizations:currentMember") return this.current(args);
    if (args["sessionToken"] !== this.session.sessionToken) this.violations.push("wrong personal session");
    if (path === "organizations:list") {
      const member = { name: organization, codeRepositories: [], convexServer: {
        hosting: this.fault === "self hosted" ? "selfHosted" : "managed", url: this.deployment,
      } };
      return success(this.fault === "duplicate" ? [member, member] : [member]);
    }
    if (path === "organizations:accessToken") {
      if (!e.Equal.equals(args, { organization, sessionToken: this.session.sessionToken })) this.violations.push("wrong access arguments");
      return this.issue();
    }
    this.violations.push("unexpected core dispatch");
    return success(null);
  }, { preconnect: globalThis.fetch.preconnect });
}
