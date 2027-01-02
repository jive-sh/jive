import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { distinctGitlinkPaths, type Gitlink } from "@/modules/git/inventory";
import { containsCredential } from "@/modules/git-preflight/connections";
import type { CheckoutTree, RepositorySelection } from "@/modules/git-preflight/interface";
import { readTarget, repositoryRead, type RepositoryRead } from "@/modules/git-preflight/repository-read";
import { parseRepositoryName } from "@/modules/github/repository-name";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { sameGitAuthorMember } from "./git-author";
import type { Session } from "./interface";
import { isGitHubOwnerLogin, type OnResult } from "./organization-connectors";

interface Submodule {
  readonly path: string;
  readonly repository: string;
  readonly commit: string;
}

// Only for already decoded answers. The organization client owns the wire format and authorization.
type Outcome =
  | { readonly status: "complete"; readonly commit: string; readonly submodules: ReadonlyArray<Submodule> }
  | { readonly status: "incomplete"; readonly reason: string }
  | { readonly status: "missing" };

export type SubmoduleReply = Exclude<OnResult, { status: "answered" }> | (Extract<OnResult, { status: "answered" }> & { readonly result: Outcome });

export interface SubmoduleRead extends RepositorySelection {
  readonly maybeCommit: e.Option.Option<string>;
  readonly maybeSelected: e.Option.Option<RepositoryRead>;
  readonly session: Session;
  readonly maybeCurrent: e.Option.Option<Session>;
  readonly reply: SubmoduleReply;
}

const failure = (cause: string, fix: string) => e.Result.fail(new BadPreconditionsError({ cause, fix }));
const validCommit = (commit: string) => /^(?!0{40}$)[0-9a-f]{40}$/.test(commit);

function safePath(path: string): boolean {
  if (/[\\:<>"|?*\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd]/u.test(path)) return false;
  const reserved = /^(?:\.git|git~1|(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\..*)?)$/i;
  return path.split("/").every((part) => part !== "" && !/[. ]$/.test(part) && !reserved.test(part));
}

function validRepository({ org, repo }: RepoIdentifier): boolean {
  return isGitHubOwnerLogin(org) && /^[A-Za-z0-9_.-]{1,100}$/.test(repo) && !/\.git$/i.test(repo) && safePath(repo);
}

export function inconsistentSubmodules(repository: string) {
  return new BadPreconditionsError({
    cause: "The submodule metadata for " + repository + " is inconsistent",
    fix: "Check .gitmodules and the gitlinks at the requested commit",
  });
}

export function submoduleTree(input: SubmoduleRead): e.Result.Result<CheckoutTree, BadPreconditionsError> {
  const { repo, organization, maybeCommit, maybeSelected, session, maybeCurrent, reply } = input;
  const { sessionToken } = session;
  if (!sameGitAuthorMember({ session, maybeCurrent })) {
    return failure("Jive could not confirm the original personal sign-in", "Sign in again outside CI and retry setup");
  }

  const targetId = readTarget({ repo, organization }, sessionToken);
  if (e.Result.isFailure(targetId)) return e.Result.fail(targetId.failure);
  const id = targetId.success;
  const sensitive = (value: string) => containsCredential(value, sessionToken);

  const changed = () => failure("Jive could not confirm the selected connection for " + id, "Review the GitHub connection for this repository and retry");
  if (e.Option.isNone(maybeSelected)) return changed();
  const { target, connection } = maybeSelected.value;
  if (
    target.organization !== organization ||
    target.repo.org !== repo.org ||
    target.repo.repo !== repo.repo ||
    e.Option.isNone(repositoryRead(target, connection, sessionToken))
  ) {
    return changed();
  }

  if (reply.status === "refused") {
    return failure("The organization refused to read submodules for " + id, "Check repository read access for the selected connection and retry");
  }
  if (reply.status === "two_factor_required") {
    return failure("Reading submodules for " + id + " requires approval", "Review the pending organization approval before retrying setup");
  }
  // The member query identifies a connection by its canonical ID and ref. Only the read reports the connector and alias.
  const actual = reply.connection;
  if (
    actual.source !== "explicit" ||
    actual.mount !== connection.mount ||
    actual.connectionId !== connection.connectionId ||
    actual.ref !== connection.ref ||
    actual.connector !== "github" ||
    actual.ref !== actual.connector + "." + actual.id
  ) {
    return changed();
  }

  const tree = reply.result;
  if (tree.status === "missing") {
    return failure("The repository or revision for " + id + " was not found", "Check the repository, default branch and requested commit, then retry");
  }
  if (tree.status === "incomplete") {
    return failure("The submodule list for " + id + " is incomplete", "Check .gitmodules and retry when the entire Git tree is available");
  }
  const inconsistent = () => e.Result.fail(inconsistentSubmodules(id));
  if (tree.status !== "complete" || !validCommit(tree.commit) || e.Option.exists(maybeCommit, (commit) => commit !== tree.commit)) return inconsistent();

  const gitlinks: Gitlink[] = [];
  for (const child of tree.submodules) {
    const parsed = parseRepositoryName(child.repository);
    if (e.Result.isFailure(parsed) || !validCommit(child.commit) || !safePath(child.path) || sensitive(child.repository) || sensitive(child.path)) {
      return inconsistent();
    }
    const childRepo = new RepoIdentifier(parsed.success.owner, parsed.success.name);
    if (!validRepository(childRepo)) return inconsistent();
    gitlinks.push({ path: child.path, repo: childRepo, commit: child.commit });
  }

  if (!distinctGitlinkPaths(gitlinks)) return inconsistent();
  return e.Result.succeed<CheckoutTree>({ repo, organization, complete: true, commit: tree.commit, gitlinks });
}
