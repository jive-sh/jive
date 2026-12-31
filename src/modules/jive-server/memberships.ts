import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import { OrganizationDomain, OrganizationUuid } from "./organization-domain";

const OrganizationName = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u));
export const OrganizationNames = e.Schema.Array(OrganizationName);

// Match the team names accepted by jive-abstract-organization. Never print server-supplied control characters.
const TeamNames = e.Schema.Array(e.Schema.String.check(e.Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)));
export const MyTeamsValue = e.Schema.Struct({ teams: TeamNames });
export const myTeams = makeFunctionReference<"query", { readonly sessionToken: string }, typeof MyTeamsValue.Encoded>("teams:myTeams");

/** Validated immutable UUID and `<uuid>.org.jive.sh` hostname for an organization from `organizations:list`. */
export const OrganizationDomainEntry = e.Schema.Struct({
  organization: OrganizationName,
  uuid: OrganizationUuid,
  domain: OrganizationDomain,
});
export const OrganizationDomains = e.Schema.Array(OrganizationDomainEntry);

/** Only successful team lookups have a row. An empty team list means the person belongs to no teams in that organization. */
export const Memberships = e.Schema.Struct({
  organizations: OrganizationNames,
  organizationTeams: e.Schema.Array(e.Schema.Struct({ organization: OrganizationName, teams: TeamNames })),
  organizationDomains: e.Schema.optionalKey(OrganizationDomains),
});
export type Memberships = typeof Memberships.Type;
