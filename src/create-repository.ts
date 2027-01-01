import * as e from "effect";
import { type BadArgumentError, BadPreconditionsError, type NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import type { FirstCommitSelection, FirstCommitError } from "@/modules/first-commit/interface";
import { packageRelativePath } from "@/modules/tool-state/workspace-layout";
import { retryCommand } from "@/create-repository-words";

function commandFailure(error: FirstCommitError): BadArgumentError | BadPreconditionsError | NotLoggedInError {
  switch (error._tag) {
    case "BadArgumentError":
    case "BadPreconditionsError":
    case "NotLoggedInError":
      return error;
    case "NotInWorkspaceError":
      return BadPreconditionsError.fromNotInWorkspaceError(error);
    case "DaemonNotRunning":
    case "DaemonDidNotAnswer":
      return new BadPreconditionsError({ cause: "The Jive daemon did not respond.", fix: "Check the daemon with jive daemons." });
    case "OrganizationKeyNotSaved":
      return new BadPreconditionsError({ cause: "Jive could not save the signing key.", fix: "Check write access to your Jive home directory." });
    case "SignInFailed":
      return new BadPreconditionsError({ cause: "Jive could not confirm your sign-in.", fix: "Run jive user login." });
    case "JiveServerUnreachable":
      return new BadPreconditionsError({ cause: "Jive could not reach the organization server.", fix: "Check your connection." });
    case "DaemonRefused":
    case "JiveServerRefused":
    case "OrgConnectorFailed":
      return new BadPreconditionsError({
        cause: "Jive could not confirm repository setup with the Git host.",
        fix: "Check the Git host connection and your organization's access to this repository.",
      });
  }
}

interface RepositorySetup {
  readonly selection: FirstCommitSelection;
  readonly workspaceRoot: string;
  readonly maybeGeneration: e.Option.Option<string>;
}

export function loadCreatedPackage({ selection, workspaceRoot, maybeGeneration }: RepositorySetup) {
  return e.Effect.gen(function* () {
    const { repo, packageName, visibility, branch } = selection;
    const repository = `${repo.org}/${repo.repo}`;
    const relative = packageRelativePath(packageName);
    const identity = yield* (yield* modules.git).repositorySetup({ workspaceRoot, selection, maybeGeneration });
    const resume = `Keep ${relative}. To resume, run ${retryCommand(selection)}`;
    yield* e.Effect.log(`Setting up ${repository} (${visibility}) on ${branch}. Your files will stay uncommitted.`);
    const firstCommit = yield* modules.firstCommit;
    const answer = yield* e.pipe(
      e.Effect.gen(() => firstCommit.loadCreatedPackage({ selection, identity })),
      e.Effect.mapError(commandFailure),
      e.Effect.tapError(() => e.Effect.logWarning(resume)),
      e.Effect.onInterrupt(() =>
        e.Effect.logWarning(
          `If the repository is already attached, run jive pkg load ${repo.org} ${repo.repo}. If setup stopped earlier, keep ${relative}. Check GitHub before retrying. If the repository exists without saved IDs, Jive cannot attach it by name. Otherwise run ${retryCommand(selection)}`,
        ),
      ),
    );
    switch (answer.status) {
      case "unconfirmedCreation":
        return yield* new BadPreconditionsError({
          cause: `Jive could not confirm creation of ${repository} or save its repository and owner IDs.`,
          fix: `Keep ${relative}. Check ${repository} on GitHub. If it exists, ask the repository owner to verify it. Jive cannot attach it by name. Only if it does not exist, run ${retryCommand(selection)}`,
        });
      case "inProgress":
        return yield* new BadPreconditionsError({
          cause: `Repository setup for ${repository} is still in progress.`,
          fix: `Wait ${answer.retryAfterSeconds} ${answer.retryAfterSeconds === 1 ? "second" : "seconds"}. ${resume}`,
        });
      case "missing":
        return yield* new BadPreconditionsError({
          cause: `The Git host could not find ${repository} after the push.`,
          fix: `Check access to the original repository. ${resume}`,
        });
      case "incompleteProtection":
        return yield* new BadPreconditionsError({
          cause: `The Git host has not confirmed branch protection and required signatures for ${repository} on ${branch}.`,
          fix: `Check the Git host connection's permission to manage branch rules. ${resume}`,
        });
      case "loaded":
        return answer.submodule;
    }
  });
}
