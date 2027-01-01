import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { containsCredential } from "./connections";
import type { RepositoryReadResult, RepositorySelection } from "./interface";

export interface RepositoryRead {
  readonly target: RepositorySelection;
  readonly connection: Extract<RepositoryReadResult, { status: "active" }>;
}

export function unavailableRead({ repo }: RepositorySelection) {
  return new BadPreconditionsError({
    cause: "Jive could not confirm a repository connection to read submodules for " + repo.org + "/" + repo.repo,
    fix: "Check the organization server version, repository binding and read access with the organization owner, then retry",
  });
}

/** A ref labels a connection. Only the mount-qualified component ID can select it for the read. */
export function repositoryRead(target: RepositorySelection, result: RepositoryReadResult, sessionToken: string) {
  if (result?.status !== "active" || (result.source !== "binding" && result.source !== "unique")) return e.Option.none<RepositoryRead>();
  const { connectionId, mount, ref, source } = result;
  if (
    Object.keys(result).some((key) => !["status", "source", "connectionId", "mount", "ref"].includes(key)) ||
    typeof connectionId !== "string" || typeof mount !== "string" || typeof ref !== "string" ||
    !/^[^:@/\\\s\p{Cc}\p{Cf}\p{Cs}]+:[^:@/\\\s\p{Cc}\p{Cf}\p{Cs}]+$/u.test(connectionId) ||
    !connectionId.startsWith(mount + ":") ||
    !/^github\.[^:@/\\\s\p{Cc}\p{Cf}\p{Cs}]+$/u.test(ref) ||
    containsCredential(connectionId, sessionToken) || containsCredential(ref, sessionToken)
  ) return e.Option.none<RepositoryRead>();
  return e.Option.some<RepositoryRead>({ target, connection: { status: "active", source, mount, connectionId, ref } });
}
