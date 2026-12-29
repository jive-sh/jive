import { makeFunctionReference } from "convex/server";
import * as e from "effect";

const OrganizationName = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u));
export const OrganizationNames = e.Schema.Array(OrganizationName);

// Match the team names accepted by jive-abstract-organization. Never print server-supplied control characters.
const TeamNames = e.Schema.Array(e.Schema.String.check(e.Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)));
export const MyTeamsValue = e.Schema.Struct({ teams: TeamNames });
export const myTeams = makeFunctionReference<"query", { readonly sessionToken: string }, typeof MyTeamsValue.Encoded>("teams:myTeams");

/** Only successful team lookups have a row. An empty team list means the person belongs to no teams in that organization. */
export const Memberships = e.Schema.Struct({
  organizations: OrganizationNames,
  organizationTeams: e.Schema.Array(e.Schema.Struct({ organization: OrganizationName, teams: TeamNames })),
});
export type Memberships = typeof Memberships.Type;
