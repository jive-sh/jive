import { makeFunctionReference } from "convex/server";
import * as e from "effect";

/**
 * Function references and decoders for each organization's own Convex `keys` module
 * (`jive-abstract-organization/app/keys/functions.ts`). Every call goes to the organization's deployment URL from
 * `organizations:list`, authenticated with a locally derived per-organization `sessionToken` (`jive_org_...`).
 */

export const OrganizationPasskey = e.Schema.Struct({
  credentialId: e.Schema.NonEmptyString,
  publicKeySpki: e.Schema.NonEmptyString,
  rpId: e.Schema.NonEmptyString,
});
export type OrganizationPasskey = typeof OrganizationPasskey.Type;

export const LookupPasskeyValue = e.Schema.OptionFromNullOr(OrganizationPasskey);
export const ListPasskeysValue = e.Schema.Array(OrganizationPasskey);
export const OrganizationSshPublicKeyValue = e.Schema.OptionFromNullOr(e.Schema.Struct({ publicKey: e.Schema.NonEmptyString }));

export const createPasskey = makeFunctionReference<
  "action",
  {
    readonly rpId: string;
    readonly origin: string;
    readonly challenge: string;
    readonly sessionToken: string;
  },
  OrganizationPasskey
>("keys:createPasskey");

export const lookupPasskey = makeFunctionReference<"query", { readonly rpId: string; readonly sessionToken: string }, typeof LookupPasskeyValue.Encoded>(
  "keys:lookupPasskey",
);

export const listPasskeys = makeFunctionReference<"query", { readonly sessionToken: string }, Array<OrganizationPasskey>>("keys:listPasskeys");

export const signPasskeyAssertion = makeFunctionReference<
  "action",
  {
    readonly rpId: string;
    readonly credentialId: string;
    readonly signedBytes: ArrayBuffer;
    readonly sessionToken: string;
  },
  { readonly signature: ArrayBuffer }
>("keys:signPasskeyAssertion");

export const organizationSshPublicKey = makeFunctionReference<"query", { readonly sessionToken: string }, typeof OrganizationSshPublicKeyValue.Encoded>(
  "keys:sshPublicKey",
);

export const signWithOrganizationSshKey = makeFunctionReference<
  "action",
  { readonly data: ArrayBuffer; readonly sessionToken: string },
  { readonly signature: ArrayBuffer }
>("keys:signWithSshKey");

const MANAGED_DEPLOYMENT_URL = /^https:\/\/[a-z0-9-]+\.convex\.cloud$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Validates and normalizes an organization's Convex deployment URL from `organizations:list` before sending it a
 * locally derived per-organization `sessionToken`. Managed deployments must be `https://<slug>.convex.cloud`; self-hosted
 * deployments must be clean `https:` origins (or loopback `http:` for local development) with no credentials, query
 * string, or fragment.
 */
export function organizationDeploymentUrl(server: { readonly hosting: "managed" | "selfHosted"; readonly url: string }): e.Option.Option<string> {
  if (server.hosting === "managed") {
    return MANAGED_DEPLOYMENT_URL.test(server.url) ? e.Option.some(server.url) : e.Option.none();
  }
  let parsed: URL;
  try {
    parsed = new URL(server.url);
  } catch {
    return e.Option.none();
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    return e.Option.none();
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))) {
    return e.Option.none();
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return e.Option.some(`${parsed.origin}${normalizedPath}`);
}
