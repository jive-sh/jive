import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadPreconditionsError, NotLoggedInError } from "@/errors";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "@/modules/daemon-client/interface";
import type { JiveServerError, Session } from "@/modules/jive-server/interface";
import { PendingGitHostRepository } from "@/modules/jive-server/org-init";
import { OrganizationUuid } from "@/modules/jive-server/organization-domain";
import type { OrgConnectorFailed } from "@/modules/org-connectors/interface";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";

const ImmutableId = e.Schema.String.check(e.Schema.isPattern(/^[1-9][0-9]{0,15}$/));
const Commit = e.Schema.String.check(e.Schema.isPattern(/^(?!0{40}$)[0-9a-f]{40}$/));
const Branch = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[^\s\p{Cc}]+$/u));
const Target = e.Schema.Struct({
  repo: e.Schema.instanceOf(RepoIdentifier),
  organization: e.Schema.NonEmptyString,
  organizationUuid: OrganizationUuid,
  visibility: PendingGitHostRepository.fields.visibility,
  defaultBranch: Branch,
});
const Pin = e.Schema.Struct({ immutableId: ImmutableId, ownerImmutableId: ImmutableId });

/** The signed root is the only commit that can be confirmed after a lost push or completion response. */
export const Committed = e.Schema.TaggedStruct("Committed", { ...Target.fields, ...Pin.fields, commit: Commit });
export const Preparation = e.Schema.Union([
  e.Schema.TaggedStruct("New", Target.fields),
  e.Schema.TaggedStruct("Pinned", { ...Target.fields, ...Pin.fields }),
  Committed,
]);

const Repository = e.Schema.Struct({
  ...Pin.fields,
  id: e.Schema.NonEmptyString,
  organization: e.Schema.NonEmptyString,
  name: e.Schema.NonEmptyString,
  visibility: Target.fields.visibility,
  defaultBranch: Branch,
  url: e.Schema.NonEmptyString,
});
const InitialRepository = e.Schema.Struct({
  ...Repository.fields,
  initialDefaultBranch: Branch,
});

export const InitialCommitAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("awaitingInitialCommit"), repository: InitialRepository }),
  e.Schema.Struct({
    status: e.Schema.Literal("ready"),
    resource: e.Schema.Struct({ ...Repository.fields, protected: e.Schema.Literal(true), requireSignedCommits: e.Schema.Literal(true) }),
    commit: Commit,
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("incompleteProtection"),
    repository: InitialRepository,
    protected: e.Schema.Boolean,
    requireSignedCommits: e.Schema.Boolean,
    reason: e.Schema.NonEmptyString,
  }),
  e.Schema.Struct({ status: e.Schema.Literal("inProgress"), retryAfterSeconds: e.Schema.Number }),
  e.Schema.Struct({ status: e.Schema.Literal("missing") }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.NonEmptyString }),
]);

export type InitialRepositoryAnswer = Exclude<typeof InitialCommitAnswer.Type, { status: "refused" }>;
export type InitialRepositoryError =
  | BadPreconditionsError
  | NotLoggedInError
  | DaemonDidNotAnswer
  | DaemonNotRunning
  | DaemonRefused
  | JiveServerError
  | OrgConnectorFailed;

export interface IInitialRepository {
  /** Use New only for the first request. Retain both IDs even when protection is incomplete. */
  prepareInitialRepository(
    input: typeof Preparation.Type,
    session: Session,
  ): EffectGen<Exclude<InitialRepositoryAnswer, { status: "missing" }>, InitialRepositoryError>;
  completeInitialCommit(
    input: typeof Committed.Type,
    session: Session,
  ): EffectGen<Exclude<InitialRepositoryAnswer, { status: "awaitingInitialCommit" | "inProgress" }>, InitialRepositoryError>;
}
