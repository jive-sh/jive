import * as e from "effect";
import { repoOfGitHubRemote } from "@/modules/git/github-remote";
import { validRepositoryContext } from "@/modules/git/organization-config";
import { repositoryId, sameGitIdentity, validGitIdentity } from "@/modules/organizations/resolve-repositories";
import type { OrganizationUse } from "@/modules/signing-agent/organization-protocol";
import type { DeclaredGitRequest } from "./declared-git-inventory";
import { JiveServerRefused, type IJiveServer } from "./interface";

type GitUse = Extract<OrganizationUse, { _tag: "GitSign" | "GitTransport" }>;
const refused = () => new JiveServerRefused({
  call: "Git setup", reason: "Jive could not confirm the selected organization and Git host connection.",
});

/** The signer gets a fresh observation. A local binding cannot name a deployment or carry a grant from setup. */
export function* observeDeclaredGit(input: Omit<DeclaredGitRequest, "read"> & {
  readonly server: Pick<IJiveServer, "readDeclaredGit">;
  readonly target: Omit<GitUse, "publicKeyFile">;
}) {
  const { session, isCurrent, server, target } = input;
  const remote = repoOfGitHubRemote(target.url);
  if (!validRepositoryContext(target) || !validGitIdentity(target.gitIdentity) || e.Option.isNone(remote)) return yield* refused();
  const id = repositoryId({ owner: remote.value.org, name: remote.value.repo });
  const opened = yield* server.readDeclaredGit({ session, isCurrent, read: { _tag: "Open" } });
  if (opened._tag !== "Open" || opened.accountId !== target.accountId ||
      !opened.memberNames.includes(target.organization)) return yield* refused();
  const { binding } = opened;
  const result = yield* server.readDeclaredGit({ session, isCurrent, read: { _tag: "Matches", binding, ids: [id] } });
  if (result._tag !== "Matches" || result.binding !== binding || result.rows.length !== 1 ||
      result.rows[0]?.id !== id || !result.rows[0].complete) return yield* refused();
  const selected = result.rows[0].connections.filter(candidate =>
    candidate.organization === target.organization && candidate.organizationId === target.organizationId &&
    candidate.connectionId === target.connectionId);
  const candidate = selected[0];
  if (!candidate || selected.length !== 1 || candidate.immutableId !== target.immutableId ||
      candidate.ownerImmutableId !== target.ownerImmutableId) return yield* refused();

  const { observationId, connectionId, immutableId, ownerImmutableId } = candidate;
  const recheck = function* () {
    const checked = yield* server.readDeclaredGit({
      session, isCurrent, read: { _tag: "Recheck", id, binding, observationId },
    });
    if (checked._tag !== "Recheck" || checked.binding !== binding || checked.id !== id ||
        checked.observationId !== observationId || checked.status !== "readOnly" ||
        !sameGitIdentity(checked.gitIdentity, target.gitIdentity) || !(yield* isCurrent())) return yield* refused();
  };
  yield* recheck();
  return { connectionId, repository: { id, immutableId, ownerImmutableId }, recheck };
}
