import * as e from "effect";

/**
 * Immutable organization domain identity returned by `@jive-sh/server` `organizations:list`:
 * a canonical lowercase RFC-4122 UUID (`uuid`) and stable `<uuid>.org.jive.sh` hostname (`domain`).
 */

export const ORG_DOMAIN_SUFFIX = "org.jive.sh";
const ORGANIZATION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ORGANIZATION_DOMAIN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.org\.jive\.sh$/;

export const OrganizationUuid = e.Schema.String.check(e.Schema.isPattern(ORGANIZATION_UUID_PATTERN));
export const OrganizationDomain = e.Schema.String.check(e.Schema.isPattern(ORGANIZATION_DOMAIN_PATTERN));

export interface OrganizationIdentity {
  readonly uuid: string;
  readonly domain: string;
}

/** Normalizes a candidate RFC-4122 UUID string, returning `none` when invalid. */
export function parseOrganizationUuid(value: string): e.Option.Option<string> {
  const normalized = value.trim().toLowerCase();
  return ORGANIZATION_UUID_PATTERN.test(normalized) ? e.Option.some(normalized) : e.Option.none();
}

/**
 * Normalizes a candidate `<org-uuid>.org.jive.sh` hostname, returning `none` for anything else
 * (including `.convex.site` origins, URLs with schemes/paths, or malformed hostnames).
 */
export function parseOrganizationDomain(value: string): e.Option.Option<string> {
  const normalized = value.trim().toLowerCase();
  return ORGANIZATION_DOMAIN_PATTERN.test(normalized) ? e.Option.some(normalized) : e.Option.none();
}

/**
 * Resolves a validated `{ uuid, domain }` identity from optional `uuid` and `domain` fields returned by
 * `organizations:list`. Prefers a valid `<uuid>.org.jive.sh` domain and falls back to deriving it from `uuid`;
 * never accepts `.convex.site` or arbitrary hostnames.
 */
export function organizationIdentityOf(entry: {
  readonly maybeUuid: e.Option.Option<string>;
  readonly maybeDomain: e.Option.Option<string>;
}): e.Option.Option<OrganizationIdentity> {
  const maybeDomain = e.Option.orElse(e.Option.flatMap(entry.maybeDomain, parseOrganizationDomain), () =>
    e.Option.map(e.Option.flatMap(entry.maybeUuid, parseOrganizationUuid), (uuid) => `${uuid}.${ORG_DOMAIN_SUFFIX}`),
  );
  return e.Option.map(maybeDomain, (domain) => ({
    uuid: domain.slice(0, domain.length - `.${ORG_DOMAIN_SUFFIX}`.length),
    domain,
  }));
}
