import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import { TwoFactorActorSchema } from "jive-abstract-organization/app/connectors/on-client.js";
import type { TwoFactorChallengeSummary } from "jive-abstract-organization/app/two-factor/tables.js";

export const listPendingChallenges = makeFunctionReference<"query", { readonly sessionToken: string }, Array<TwoFactorChallengeSummary>>(
  "twoFactor:listPending",
);

const ChallengeText = e.Schema.NonEmptyString.check(
  e.Schema.makeFilter((value) => value.trim().length > 0 && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)),
);

export const ChallengeId = ChallengeText.check(e.Schema.makeFilter((id) => /^tfa_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id)));

export const denyChallenge = makeFunctionReference<
  "mutation",
  { readonly sessionToken: string; readonly challengeId: string },
  TwoFactorChallengeSummary
>("twoFactor:deny");

export const DeniedChallenge = e.Schema.Struct({ challengeId: ChallengeId, status: e.Schema.Literal("denied") });

const Timestamp = e.Schema.Number.check(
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
  createdAt: Timestamp,
  expiresAt: Timestamp,
  serverNow: Timestamp,
}).check(e.Schema.makeFilter(({ createdAt, serverNow, expiresAt }) => createdAt <= serverNow && serverNow < expiresAt));

export type PendingOrganizationChallenge = typeof PendingOrganizationChallenge.Type;
export const PendingOrganizationChallenges = e.Schema.Array(PendingOrganizationChallenge);
