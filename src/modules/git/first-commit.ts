import * as e from "effect";
import { OrganizationUuid } from "@/modules/jive-server/organization-domain";
import { PendingGitHostRepository } from "@/modules/jive-server/org-init";

export const OrganizationName = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/));
const Id = e.Schema.String.check(e.Schema.isPattern(/^[1-9][0-9]{0,15}$/));
const Selection = e.Schema.Struct({
  organization: OrganizationName,
  organizationUuid: OrganizationUuid,
  owner: e.Schema.NonEmptyString,
  repository: e.Schema.NonEmptyString,
  branch: e.Schema.NonEmptyString.check(e.Schema.isPattern(/^(?!-|HEAD$)[^\s\p{Cc}]+$/u)),
  visibility: PendingGitHostRepository.fields.visibility,
});

/** Known locally before asking the provider to prepare or resume this repository. */
export const FirstCommitRequest = e.Schema.Struct({ ...Selection.fields, packageName: e.Schema.NonEmptyString });
export type FirstCommitRequest = typeof FirstCommitRequest.Type;
export const FirstCommitTarget = e.Schema.Struct({ ...Selection.fields, ownerId: Id, repositoryId: Id });
export type FirstCommitTarget = typeof FirstCommitTarget.Type;
export const FirstCommitLookup = e.Schema.Union([FirstCommitRequest, FirstCommitTarget]);

export const creationMarker = (generation: string) => `.jive-creation-${generation}`;
export const PackageCreation = e.Schema.fromJsonString(
  e.Schema.Struct({
    generation: e.Schema.String.check(e.Schema.isPattern(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)),
    maybeSetup: e.Schema.OptionFromOptionalKey(
      e.Schema.Struct({
        packageName: FirstCommitRequest.fields.packageName,
        branch: Selection.fields.branch,
        visibility: Selection.fields.visibility,
      }),
    ),
  }),
);
export type PackageCreation = typeof PackageCreation.Type;

export const CommitId = e.Schema.String.check(e.Schema.isPattern(/^(?!0{40}$)[0-9a-f]{40}$/));
export const PendingFirstCommit = e.Schema.fromJsonString(
  e.Schema.Struct({
    creation: e.Schema.Struct({ packageName: e.Schema.NonEmptyString, identity: e.Schema.NonEmptyString }),
    target: FirstCommitTarget,
    maybeSignedRoot: e.Schema.OptionFromOptionalKey(CommitId),
  }),
);
export type PendingFirstCommit = typeof PendingFirstCommit.Type;
export type FirstCommitPlan = PendingFirstCommit;

export interface FirstCommitIntent {
  readonly request: FirstCommitRequest;
  readonly creation: FirstCommitPlan["creation"];
  readonly maybePlan: e.Option.Option<FirstCommitPlan>;
}

export interface FirstCommitPins {
  readonly intent: FirstCommitIntent;
  readonly ownerId: string;
  readonly repositoryId: string;
}

/** Only a fresh verification by the connector can supply this. Never serialize it as retry state. */
export interface VerifiedFirstCommit {
  readonly identity: string;
  readonly target: FirstCommitTarget;
  readonly verifiedRoot: string;
}

export const sameSelection = (left: typeof Selection.Type, right: typeof Selection.Type): boolean =>
  left.organization === right.organization &&
  left.organizationUuid === right.organizationUuid &&
  left.owner === right.owner &&
  left.repository === right.repository &&
  left.branch === right.branch &&
  left.visibility === right.visibility;

export const sameTarget = (left: FirstCommitTarget, right: FirstCommitTarget): boolean =>
  sameSelection(left, right) && left.ownerId === right.ownerId && left.repositoryId === right.repositoryId;
