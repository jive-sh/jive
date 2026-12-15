import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { JIVE_API_AUDIENCE } from "@/modules/jive-server/interface";
import type { OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";

const decode = e.Schema.decodeUnknownSync(e.Schema.Struct({
  path: e.Schema.String, args: e.Schema.JsonObject, format: e.Schema.Literal("convex_encoded_json"),
}));
const success = (value: unknown) => Response.json({ status: "success", value });
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const deploymentOf = (key: OrganizationPublicKey) => "https://" + key.organizationId + ".convex.cloud";
type Membership = Pick<OrganizationPublicKey, "organization" | "organizationId"> & {
  readonly account: string; readonly role: string; readonly deployment: string; readonly expiresAt: number;
};
const matches = (key: OrganizationPublicKey, member: Membership) =>
  key.organizationId === member.organizationId && key.organization === member.organization &&
  deploymentOf(key) === member.deployment && member.expiresAt > Date.now();

/** Only the HTTP transport is replaced. Core and each organization answer on separate origins. */
export class WhoamiNetwork {
  readonly login = { sessionToken: "fixture-whoami-session", expiresAt: Date.now() + 3_600_000 };
  readonly calls: string[] = [];
  readonly violations: string[] = [];
  keys: readonly OrganizationPublicKey[] = [];
  otherNames: readonly string[] = [];
  fault: "offline" | "directory" | "none" = "none";
  private readonly issued = new Map<string, Membership>();
  private readonly bearers = new Map<string, Membership>();

  private issue(key: OrganizationPublicKey) {
    const { organization, organizationId } = key;
    const deployment = deploymentOf(key);
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + 600;
    const expiresAt = exp * 1000;
    const membershipCheck = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const account = "fixture-account";
    const role = "member";
    const membership = { account, role, organization, organizationId, deployment, expiresAt };
    this.issued.set(membershipCheck, membership);
    const header = encode({ alg: "ES256", typ: "jive-organization-access+jwt", kid: "fixture" });
    const payload = encode({
      iss: JIVE_API_AUDIENCE, aud: "jive-organization-access:" + organization, sub: account, role, iat, exp,
      organization, organizationId, deployment, membershipCheck, membershipExpiresAt: expiresAt,
    });
    const token = [header, payload, "A".repeat(86)].join(".");
    this.bearers.set("Bearer " + token, membership);
    return success({ token, expiresAt });
  }

  readonly fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    const { path, args } = decode(await request.json());
    this.calls.push(path);
    const bearer = request.headers.get("authorization");
    const tenant = this.keys.find(key => request.url === deploymentOf(key) + "/api/action");
    if (tenant && path === "ssh:publicKey") {
      const issued = bearer && this.bearers.get(bearer);
      if (!issued || !matches(tenant, issued) || Object.keys(args).length) {
        this.violations.push("incorrect organization key request");
        return success(null);
      }
      return success({ ...tenant, publicKey: tenant.publicKey + " jive.sh" });
    }
    const kind = path === "sessions:renew" || path === "organizations:currentMember" ? "mutation"
      : path === "organizations:accessToken" ? "action" : "query";
    if (bearer || request.url !== convexUrl + "/api/" + kind) this.violations.push("incorrect core request");
    if (path === "organizations:currentMember") {
      const { membershipCheck, nonce, ...member } = args;
      const issued = typeof membershipCheck === "string" && this.issued.get(membershipCheck);
      if (!issued || !e.Equal.equals(issued, member) || !this.keys.some(key => matches(key, issued))) {
        this.violations.push("unrecognized membership");
        return success(null);
      }
      return success({ ...member, nonce });
    }
    if (args["sessionToken"] !== this.login.sessionToken) this.violations.push("incorrect personal session");
    if (this.fault === "offline") throw new TypeError("offline");
    if (path === "sessions:renew" || path === "accounts:me") {
      return success({ username: "tester", sessionExpiresAt: this.login.expiresAt });
    }
    if (path === "organizations:list") {
      if (this.fault === "directory") throw new TypeError("directory unavailable");
      return success([
        ...this.keys.map(key => ({
          name: key.organization, codeRepositories: [], convexServer: { hosting: "managed", url: deploymentOf(key) },
        })),
        ...this.otherNames.map(name => ({ name, codeRepositories: [] })),
      ]);
    }
    const selected = this.keys.find(key => key.organization === args["organization"]);
    if (path === "organizations:accessToken" && selected) return this.issue(selected);
    this.violations.push("unexpected operation " + path);
    return success(null);
  }, { preconnect() {} });
}
