import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import type { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { githubHttpsUrl, repoOfGitHubRemote } from "./github-remote";

export const MAX_SUBMODULE_DEPTH = 16;
export const GITLINK_MODE = "160000";

export type CheckoutRequest = e.Data.TaggedEnum<{
  Init: { readonly directory: string };
  Load: { readonly directory: string; readonly repo: RepoIdentifier };
}>;

export interface Gitlink {
  readonly path: string;
  readonly repo: RepoIdentifier;
  readonly commit: string;
}

export interface IndexedGitlink extends Gitlink {
  readonly name: string;
}

export type CheckoutSource = e.Data.TaggedEnum<{
  Existing: {};
  Clone: {};
  Gitlink: { readonly commit: string };
}>;

export interface CheckoutTarget {
  /** Relative to the repository being initialized or loaded. The root is "". */
  readonly relativePath: string;
  readonly repo: RepoIdentifier;
  readonly source: CheckoutSource;
  readonly depth: number;
}

export interface CheckoutInventory {
  /** A fresh package clone has no known package directory until its manifest is available. */
  readonly maybeRoot: e.Option.Option<string>;
  readonly targets: ReadonlyArray<CheckoutTarget>;
}

export const checkoutConflict = (location: string) =>
  new BadPreconditionsError({
    cause: `Jive could not confirm which GitHub repository to configure at ${location}`,
    fix: "Check the GitHub origin, submodule URLs and indexed submodule commits, then try again",
  });

export const validRepository = (repo: RepoIdentifier) => e.Option.exists(repoOfGitHubRemote(githubHttpsUrl(repo)), (parsed) => parsed.equals(repo));

export const sameRepository = (left: RepoIdentifier, right: RepoIdentifier) => left.toString().toLowerCase() === right.toString().toLowerCase();

export const validCommit = (commit: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) && !/^0+$/.test(commit);

export const validCheckoutPath = (value: string) =>
  !/[\\:\0\r\n]/.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

/** The index decides what will be checked out. An entry in .gitmodules alone does not. */
export function gitlinksOf({ index, config }: { readonly index: string; readonly config: string }): e.Option.Option<ReadonlyArray<IndexedGitlink>> {
  if ((index !== "" && !index.endsWith("\0")) || (config !== "" && !config.endsWith("\0"))) return e.Option.none();
  const paths = new Map<string, string>();
  const urls = new Map<string, string>();
  for (const record of config.split("\0")) {
    const maybeMatch = e.Option.fromNullOr(/^submodule\.(.+)\.(path|url)\n([\s\S]*)$/.exec(record));
    if (e.Option.isNone(maybeMatch)) continue;
    const [, name = "", field = "", value = ""] = maybeMatch.value;
    const values = field === "path" ? paths : urls;
    if (values.has(name) || value.trim() !== value || /[\r\n]/.test(value)) return e.Option.none();
    values.set(name, value);
  }
  const byPath = new Map<string, string>();
  for (const [name, relativePath] of paths) {
    if (byPath.has(relativePath) || !validCheckoutPath(relativePath) || !validCheckoutPath(name)) return e.Option.none();
    byPath.set(relativePath, name);
  }
  const links: IndexedGitlink[] = [];
  for (const record of index.split("\0")) {
    if (!record.startsWith(GITLINK_MODE + " ")) continue;
    const maybeMatch = e.Option.fromNullOr(/^[0-9]+ ([0-9a-f]+) 0\t(.+)$/.exec(record));
    if (e.Option.isNone(maybeMatch)) return e.Option.none();
    const [, commit = "", path = ""] = maybeMatch.value;
    const maybeName = e.Option.fromUndefinedOr(byPath.get(path));
    if (e.Option.isNone(maybeName) || !validCommit(commit)) return e.Option.none();
    const name = maybeName.value;
    const maybeRepo = e.Option.flatMap(e.Option.fromUndefinedOr(urls.get(name)), repoOfGitHubRemote);
    if (e.Option.isNone(maybeRepo)) return e.Option.none();
    links.push({ name, path, commit, repo: maybeRepo.value });
    byPath.delete(path);
  }
  return e.Option.some(links);
}
