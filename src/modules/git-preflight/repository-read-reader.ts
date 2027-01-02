import * as e from "effect";
import type { IJiveServer } from "@/modules/jive-server/interface";
import type { ISession } from "@/modules/session/interface";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { IGitSetupReader } from "./interface";
import { requireGitMember } from "./member-session";
import { readTarget, repositoryRead, unavailableRead } from "./repository-read";

interface RepositoryReadDependencies {
  readonly jiveServer: Pick<IJiveServer, "resolveRepositoryReadConnection">;
  readonly session: Pick<ISession, "currentUser">;
}

export function repositoryReadReader({
  jiveServer,
  session: sessions,
}: RepositoryReadDependencies): Pick<IGitSetupReader, "resolveRepositoryReadConnection"> {
  return {
    *resolveRepositoryReadConnection({ repo, organization, session }) {
      const target = { repo: new RepoIdentifier(repo.org, repo.repo), organization };
      const expected = { ...session };
      yield* requireGitMember(sessions, expected);
      const id = readTarget(target, expected.sessionToken);
      if (e.Result.isFailure(id)) return yield* id.failure;

      const maybeReply = yield* jiveServer.resolveRepositoryReadConnection({
        session: expected,
        organization,
        repository: id.success,
      });

      yield* requireGitMember(sessions, expected);
      if (e.Option.isNone(maybeReply)) return yield* unavailableRead(target);

      const reply = maybeReply.value;
      if (reply.status !== "active") return reply;

      const maybeRead = repositoryRead(target, reply, expected.sessionToken);
      if (e.Option.isNone(maybeRead)) return yield* unavailableRead(target);
      return maybeRead.value.connection;
    },
  };
}
