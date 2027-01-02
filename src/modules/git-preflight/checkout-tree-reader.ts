import * as e from "effect";
import type { IJiveServer } from "@/modules/jive-server/interface";
import { isValidRepositorySubmoduleCommit } from "@/modules/jive-server/organization-git-setup-contract";
import { inconsistentSubmodules, submoduleTree } from "@/modules/jive-server/submodule-tree";
import type { ISession } from "@/modules/session/interface";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { IGitSetupReader } from "./interface";
import { requireGitMember } from "./member-session";
import { readTarget, repositoryRead, unavailableRead } from "./repository-read";

interface Dependencies {
  readonly jiveServer: Pick<IJiveServer, "readRepositorySubmodules">;
  readonly session: Pick<ISession, "currentUser">;
}

export function checkoutTreeReader({ jiveServer, session: sessions }: Dependencies): Pick<IGitSetupReader, "checkoutTree"> {
  return {
    *checkoutTree(input) {
      const { organization, maybeCommit } = input;
      const session = { ...input.session };
      const repo = new RepoIdentifier(input.repo.org, input.repo.repo);
      const target = { repo, organization };
      const maybeSelected = repositoryRead(target, input.connection, session.sessionToken);
      yield* requireGitMember(sessions, session);
      const id = readTarget(target, session.sessionToken);
      if (e.Result.isFailure(id)) return yield* id.failure;
      const repository = id.success;
      if (e.Option.isNone(maybeSelected)) return yield* unavailableRead(target);
      if (e.Option.exists(maybeCommit, (sha) => !isValidRepositorySubmoduleCommit(sha))) {
        return yield* inconsistentSubmodules(repository);
      }

      const connector = maybeSelected.value.connection.connectionId;
      const response = yield* e.Effect.result(
        e.Effect.gen(() =>
          jiveServer.readRepositorySubmodules({
            session,
            organization,
            repository,
            connector,
            maybeCommit,
          }),
        ),
      );

      const maybeCurrent = yield* requireGitMember(sessions, session);
      if (e.Result.isFailure(response)) return yield* unavailableRead(target);

      const tree = submoduleTree({
        ...target,
        session,
        maybeCurrent,
        maybeCommit,
        maybeSelected,
        reply: response.success,
      });
      if (e.Result.isFailure(tree)) return yield* tree.failure;
      return tree.success;
    },
  };
}
