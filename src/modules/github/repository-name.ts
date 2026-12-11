import * as e from "effect";

/** A GitHub repository, by its owner's login and its own name. */
export interface GitHubRepositoryName {
  readonly owner: string;
  readonly name: string;
}

/** `<owner>/<name>`, the way a person names a GitHub repository on jive's command line. */
export function parseRepositoryName(text: string): e.Result.Result<GitHubRepositoryName, string> {
  const [owner, name, ...rest] = text.split("/");
  if (owner === undefined || owner === "" || name === undefined || name === "" || rest.length > 0) {
    return e.Result.fail("is <owner>/<name>, e.g. acme/widget");
  }
  return e.Result.succeed({ owner, name });
}
