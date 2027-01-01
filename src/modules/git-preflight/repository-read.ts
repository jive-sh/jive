import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { containsCredential } from "./connections";
import { ActiveRepositoryRead, type RepositoryReadResult, type RepositorySelection } from "./interface";

export interface RepositoryRead {
  readonly target: RepositorySelection;
  readonly connection: ActiveRepositoryRead;
}

export function unavailableRead({ repo }: RepositorySelection) {
  return new BadPreconditionsError({
    cause: "Jive could not confirm a repository connection to read submodules for " + repo.org + "/" + repo.repo,
    fix: "Check the organization server version, repository binding and read access with the organization owner, then retry",
  });
}

const decodeActive = e.Schema.decodeUnknownOption(ActiveRepositoryRead, { onExcessProperty: "error" });

/** A ref labels a connection. Only the mount-qualified component ID can select it for the read. */
export function repositoryRead(target: RepositorySelection, result: RepositoryReadResult, sessionToken: string) {
  const maybeConnection = decodeActive(result);
  if (e.Option.isNone(maybeConnection)) return e.Option.none<RepositoryRead>();
  const { connectionId, mount, ref } = maybeConnection.value;
  if (!connectionId.startsWith(mount + ":") || containsCredential(connectionId, sessionToken) || containsCredential(ref, sessionToken)) {
    return e.Option.none<RepositoryRead>();
  }
  return e.Option.some<RepositoryRead>({ target, connection: maybeConnection.value });
}
