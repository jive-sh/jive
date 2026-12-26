import * as e from "effect";

/** A GitHub repository, by its owner's login and its own name. */
export interface GitHubRepositoryName {
  readonly owner: string;
  readonly name: string;
}

/** `<owner>/<name>`, the way a person names a GitHub repository on jive's command line. */
export function parseRepositoryName(text: string): e.Result.Result<GitHubRepositoryName, string> {
  const parts = text.split("/");
  const maybeRepository = parts.length === 2 && !parts.includes("")
    ? e.Option.all({ owner: e.Array.get(parts, 0), name: e.Array.get(parts, 1) })
    : e.Option.none();
  return e.Result.fromOption(maybeRepository, () => "is <owner>/<name>, e.g. acme/widget");
}
