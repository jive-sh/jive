import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import { TwoFactorActorSchema } from "jive-abstract-organization/app/connectors/on-client.js";
import type { TwoFactorChallengeSummary } from "jive-abstract-organization/app/two-factor/tables.js";

export const listPendingChallenges = makeFunctionReference<"query", { readonly sessionToken: string }, Array<TwoFactorChallengeSummary>>(
  "twoFactor:listPending",
);

export const getChallenge = makeFunctionReference<
  "query",
  { readonly sessionToken: string; readonly challengeId: string },
  { readonly status: "found"; readonly challenge: TwoFactorChallengeSummary } | { readonly status: "missing" }
>("twoFactor:getChallenge");

export const ChallengeText = e.Schema.NonEmptyString.check(
  e.Schema.makeFilter((value) => value.trim().length > 0 && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)),
);

export const ChallengeId = ChallengeText.check(e.Schema.makeFilter((id) => /^tfa_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id)));

export const TwoFactorChallengeStatus = e.Schema.Literals(["pending", "approved", "denied", "consumed", "expired"]);
export type TwoFactorChallengeStatus = typeof TwoFactorChallengeStatus.Type;

export const denyChallenge = makeFunctionReference<"mutation", { readonly sessionToken: string; readonly challengeId: string }, TwoFactorChallengeSummary>(
  "twoFactor:deny",
);

export const DeniedChallenge = e.Schema.Struct({ challengeId: ChallengeId, status: e.Schema.Literal("denied") });

export const ChallengeTimestamp = e.Schema.Number.check(
  e.Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime())),
);

/** Decode only the list view. The nonce, assertion challenge and argument hash stay outside the command. */
const PendingOrganizationChallenge = e.Schema.Struct({
  challengeId: ChallengeId,
  actor: TwoFactorActorSchema,
  requestedBy: ChallengeText,
  actionLabel: ChallengeText,
  resourceTypeLabel: ChallengeText,
  targetLabel: ChallengeText,
  changeSummary: ChallengeText,
  status: e.Schema.Literal("pending"),
  createdAt: ChallengeTimestamp,
  expiresAt: ChallengeTimestamp,
  serverNow: ChallengeTimestamp,
}).check(e.Schema.makeFilter(({ createdAt, serverNow, expiresAt }) => createdAt <= serverNow && serverNow < expiresAt));

export type PendingOrganizationChallenge = typeof PendingOrganizationChallenge.Type;
export const PendingOrganizationChallenges = e.Schema.Array(PendingOrganizationChallenge);

/** Decode only status and display fields for a single challenge poll. Cryptographic material stays outside the command. */
const OrganizationChallengeState = e.Schema.Struct({
  challengeId: ChallengeId,
  actor: TwoFactorActorSchema,
  requestedBy: ChallengeText,
  actionLabel: ChallengeText,
  resourceTypeLabel: ChallengeText,
  targetLabel: ChallengeText,
  changeSummary: ChallengeText,
  status: TwoFactorChallengeStatus,
  createdAt: ChallengeTimestamp,
  expiresAt: ChallengeTimestamp,
  serverNow: ChallengeTimestamp,
}).check(e.Schema.makeFilter(({ createdAt, serverNow, expiresAt }) => createdAt <= serverNow && createdAt < expiresAt));

export type OrganizationChallengeState = typeof OrganizationChallengeState.Type;

export const OrganizationChallengeLookup = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("found"),
    challenge: OrganizationChallengeState,
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("missing"),
  }),
]);
export type OrganizationChallengeLookup = typeof OrganizationChallengeLookup.Type;

/** Validated display fields from a `two_factor_required` action reply. Drops nonces, hashes and free-form server prose. */
export const TwoFactorApprovalChallenge = e.Schema.Struct({
  challengeId: ChallengeId,
  actionLabel: ChallengeText,
  resourceTypeLabel: ChallengeText,
  targetLabel: ChallengeText,
  changeSummary: ChallengeText,
  expiresAt: ChallengeTimestamp,
});
export type TwoFactorApprovalChallenge = typeof TwoFactorApprovalChallenge.Type;

/** Direct link to review one organization approval request in the Jive App (`/approvals?organization=...&request=...`). */
export const approvalReviewUrl = ({ organization, challengeId }: { readonly organization: string; readonly challengeId: string }): string =>
  `https://jive.sh/approvals?organization=${encodeURIComponent(organization)}&request=${encodeURIComponent(challengeId)}`;
