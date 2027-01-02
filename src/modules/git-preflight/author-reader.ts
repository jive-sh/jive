import * as e from "effect";
import type { IJiveServer } from "@/modules/jive-server/interface";
import type { ISession } from "@/modules/session/interface";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { IGitSetupReader } from "./interface";
import { requireGitMember } from "./member-session";

interface AuthorReaderDependencies {
  readonly jiveServer: Pick<IJiveServer, "resolveGitAuthor">;
  readonly session: Pick<ISession, "currentUser">;
}

export function gitAuthorReader({ jiveServer, session: sessions }: AuthorReaderDependencies): Pick<IGitSetupReader, "author"> {
  return {
    *author({ selection, session: selectedSession }) {
      const session = { ...selectedSession };
      const { organization, connectionId, mount } = selection;
      const repo = new RepoIdentifier(selection.repo.org, selection.repo.repo);
      yield* requireGitMember(sessions, session);

      const result = yield* jiveServer.resolveGitAuthor({
        session,
        organization,
        owner: repo.org,
        repository: `${repo.org}/${repo.repo}`,
        connection: { mount, connectionId },
      });

      yield* requireGitMember(sessions, session);

      return e.Result.map(result, (gitIdentity) => ({
        repo,
        organization,
        connectionId,
        mount,
        gitIdentity,
      }));
    },
  };
}
