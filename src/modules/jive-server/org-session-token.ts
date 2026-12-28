/**
 * Domain-separated per-organization session credential derivation, matching `@jive-sh/server` and
 * `jive-abstract-organization` byte-for-byte:
 *
 * 1. `orgMaster = HMAC-SHA256(key = UTF8(sessionToken), data = UTF8("jive-org-master-v1"))`
 * 2. `orgToken  = "jive_org_" + base64url(HMAC-SHA256(key = orgMaster, data = UTF8("jive-org-session-v1:" + organization)))`
 *
 * Clients derive `orgToken` locally from their Jive session token with zero calls to `@jive-sh/server` and zero
 * token caching. The derived token cannot be replayed against `@jive-sh/server` or any other organization.
 */

export const ORG_MASTER_LABEL = "jive-org-master-v1";
export const ORG_SESSION_LABEL_PREFIX = "jive-org-session-v1:";
export const ORG_SESSION_TOKEN_PREFIX = "jive_org_";

const encoder = new TextEncoder();

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const hmacSha256 = async (keyBytes: Uint8Array<ArrayBuffer>, message: string): Promise<Uint8Array<ArrayBuffer>> => {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
};

/** Derives the per-organization session credential (`jive_org_...`) locally from `sessionToken`. */
export async function deriveOrgSessionToken(sessionToken: string, organization: string): Promise<string> {
  const orgMaster = await hmacSha256(encoder.encode(sessionToken), ORG_MASTER_LABEL);
  const derived = await hmacSha256(orgMaster, ORG_SESSION_LABEL_PREFIX + organization);
  return ORG_SESSION_TOKEN_PREFIX + toBase64Url(derived);
}
