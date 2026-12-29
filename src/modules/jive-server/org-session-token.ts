/**
 * Domain-separated per-organization session credential derivation, re-exported from `@jive-sh/server-client`
 * so `jive`, `@jive-sh/server`, `@jive-sh/app`, and `jive-abstract-organization` share one byte-for-byte
 * implementation:
 *
 * 1. `orgMaster = base64url(HMAC-SHA256(key = UTF8(sessionToken), data = UTF8("jive-org-master-v1")))`
 * 2. `orgToken  = "jive_org_" + base64url(HMAC-SHA256(key = orgMasterBytes, data = UTF8("jive-org-session-v1:" + organization)))`
 *
 * Clients derive `orgToken` locally from their Jive session token with zero calls to `@jive-sh/server` and zero
 * token caching. The derived token cannot be replayed against `@jive-sh/server` or any other organization.
 */
export {
  deriveOrgMaster,
  deriveOrgSessionToken,
  deriveOrgSessionTokenFromMaster,
  ORG_MASTER_LABEL,
  ORG_SESSION_LABEL_PREFIX,
  ORG_SESSION_TOKEN_PREFIX,
} from "@jive-sh/server-client";
