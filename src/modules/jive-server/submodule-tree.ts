import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { parseRepositoryName } from "@/modules/github/repository-name";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import type { Session } from "./interface";
import { ORG_SESSION_TOKEN_PREFIX } from "./org-session-token";
import { isGitHubOwnerLogin, type DiscoveredConnection, type OnResult } from "./organization-connectors";

interface Repository {
  readonly repo: RepoIdentifier;
  readonly organization: string;
}

interface Selection {
  readonly target: Repository;
  readonly connection: Pick<DiscoveredConnection, "mount" | "connectionId" | "connector" | "ref" | "id">;
}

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

export interface SubmoduleRead extends Repository {
  readonly maybeCommit: e.Option.Option<string>;
  readonly maybeSelected: e.Option.Option<Selection>;
  readonly session: Session;
  readonly maybeCurrent: e.Option.Option<Session>;
  readonly reply: SubmoduleReply;
}

interface CheckoutTree extends Repository {
  readonly complete: true;
  readonly commit: string;
  readonly gitlinks: ReadonlyArray<{ readonly path: string; readonly repo: RepoIdentifier; readonly commit: string }>;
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

export function submoduleTree(input: SubmoduleRead): e.Result.Result<CheckoutTree, BadPreconditionsError> {
  const { repo, organization, maybeCommit, maybeSelected, session, maybeCurrent, reply } = input;
  const { sessionToken } = session;
  if (
    sessionToken === "" ||
    /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(sessionToken) ||
    sessionToken.startsWith(ORG_SESSION_TOKEN_PREFIX) ||
    !e.Option.exists(maybeCurrent, (current) => current.sessionToken === sessionToken)
  ) {
    return failure("Jive could not confirm the original personal sign-in", "Sign in again outside CI and retry setup");
  }

  const id = repo.org + "/" + repo.repo;
  const sensitive = (value: string) =>
    value.includes(sessionToken) || value.includes(ORG_SESSION_TOKEN_PREFIX) || /(?:github_pat_|gh[pousr]_)[a-zA-Z0-9_]+/.test(value);
  if (!validRepository(repo) || !/^[a-z0-9][a-z0-9-]*$/.test(organization) || sensitive(id) || sensitive(organization)) {
    return failure("Jive could not identify the repository", "Check the GitHub owner, repository name and Jive organization, then retry");
  }

  const changed = () => failure("Jive could not confirm the selected connection for " + id, "Review the GitHub connection for this repository and retry");
  if (e.Option.isNone(maybeSelected)) return changed();
  const { target, connection } = maybeSelected.value;
  const { mount, connectionId, connector } = connection;
  if (
    target.organization !== organization ||
    target.repo.org !== repo.org ||
    target.repo.repo !== repo.repo ||
    connector !== "github" ||
    connection.id.trim() === "" ||
    /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(connection.id) ||
    sensitive(connectionId) ||
    sensitive(connection.ref) ||
    connection.ref !== connector + "." + connection.id ||
    !/^[^:@/\s\p{Cc}\p{Cf}\p{Cs}]+:[^:@/\s\p{Cc}\p{Cf}\p{Cs}]+$/u.test(connectionId) ||
    !connectionId.startsWith(mount + ":")
  ) {
    return changed();
  }

  if (reply.status === "refused") {
    return failure("The organization refused to read submodules for " + id, "Check repository read access for the selected connection and retry");
  }
  if (reply.status === "two_factor_required") {
    return failure("Reading submodules for " + id + " requires approval", "Review the pending organization approval before retrying setup");
  }
  const actual = reply.connection;
  if (
    actual.source !== "explicit" ||
    actual.mount !== mount ||
    actual.connectionId !== connectionId ||
    actual.connector !== connector ||
    actual.id !== connection.id ||
    actual.ref !== connection.ref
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
  const inconsistent = () => failure("The submodule metadata for " + id + " is inconsistent", "Check .gitmodules and the gitlinks at the requested commit");
  if (tree.status !== "complete" || !validCommit(tree.commit) || e.Option.exists(maybeCommit, (commit) => commit !== tree.commit)) return inconsistent();

  const gitlinks: Array<CheckoutTree["gitlinks"][number]> = [];
  const paths = new Set<string>();
  for (const child of tree.submodules) {
    const parsed = parseRepositoryName(child.repository);
    if (e.Result.isFailure(parsed) || !validCommit(child.commit) || !safePath(child.path) || sensitive(child.repository) || sensitive(child.path)) {
      return inconsistent();
    }
    const childRepo = new RepoIdentifier(parsed.success.owner, parsed.success.name);
    if (!validRepository(childRepo)) return inconsistent();
    paths.add(child.path.normalize("NFC").toLowerCase());
    gitlinks.push({ path: child.path, repo: childRepo, commit: child.commit });
  }

  // A gitlink is a leaf, even on a case-insensitive filesystem and regardless of listing order.
  if (paths.size !== gitlinks.length) return inconsistent();
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash >= 0; slash = path.indexOf("/", slash + 1)) {
      if (paths.has(path.slice(0, slash))) return inconsistent();
    }
  }
  return e.Result.succeed<CheckoutTree>({ repo, organization, complete: true, commit: tree.commit, gitlinks });
}
