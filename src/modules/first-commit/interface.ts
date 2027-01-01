import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadArgumentError, BadPreconditionsError } from "@/errors";
import { FirstCommitRequest } from "@/modules/git/first-commit";
import type { LoadedSubmodule } from "@/modules/git/interface";
import type { InitialRepositoryAnswer, InitialRepositoryError } from "@/modules/initial-repository/interface";
import type { OrganizationKeyNotSaved } from "@/modules/organization-key/interface";
import type { SignInFailed } from "@/modules/session/interface";
import type { NotInWorkspaceError } from "@/modules/tool-state/interface";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";

export const FirstCommitSelection = e.Schema.Struct({
  repo: e.Schema.instanceOf(RepoIdentifier),
  packageName: FirstCommitRequest.fields.packageName,
  branch: FirstCommitRequest.fields.branch,
  visibility: FirstCommitRequest.fields.visibility,
});
export type FirstCommitSelection = typeof FirstCommitSelection.Type;

export type FirstCommitOutcome =
  | Extract<InitialRepositoryAnswer, { status: "inProgress" | "incompleteProtection" | "missing" }>
  | { readonly status: "unconfirmedCreation" }
  | { readonly status: "loaded"; readonly submodule: LoadedSubmodule };

export type FirstCommitError =
  | InitialRepositoryError
  | BadArgumentError
  | BadPreconditionsError
  | NotInWorkspaceError
  | OrganizationKeyNotSaved
  | SignInFailed;

export interface IFirstCommit {
  /** Resume the recorded package creation. Only the host's confirmation of its saved root permits adoption. */
  loadCreatedPackage(input: { readonly selection: FirstCommitSelection; readonly identity: string }): EffectGen<FirstCommitOutcome, FirstCommitError>;
}
