import * as e from "effect";
import type { Cli } from "jive-abstract-library";
import { TOOL_NAME } from "@/constants";
import { parseCreateArguments, REPOSITORY_INPUT, type CreateArguments } from "@/modules/abstracts/new-package";
import { shellQuote } from "@/modules/command-echo/shell-command";
import { FirstCommitSelection } from "@/modules/first-commit/interface";
import { githubHttpsUrl, repoOfGitHubRemote } from "@/modules/git/github-remote";
import { parseRepositoryName } from "@/modules/github/repository-name";
import { isGitHubOwnerLogin } from "@/modules/jive-server/organization-connectors";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { isPackageName } from "@/modules/tool-state/workspace-layout";

// Keep the optional prefix outside the abstraction's input namespace. A kind or a retry package is mandatory.
const start = "--create-repository";
const retry = "--retry-repository";
const branchFlag = "--branch";
const repositoryFlag = `--${REPOSITORY_INPUT}`;
const { visibility, branch } = FirstCommitSelection.fields;
const validBranch = (value: string | undefined): value is string =>
  e.Schema.is(branch)(value) &&
  !/[~^:?*\\\[\u007f]|\.\.|@\{|\/$|\.$/.test(value) &&
  value.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
const options = `<${visibility.literals.join("|")}> ${branchFlag} <branch>`;
export const repositoryUsage = `${TOOL_NAME} pkg create ${start} ${options} <kind…> ${repositoryFlag} <owner>/<name> [--<input> <value> ...]
${TOOL_NAME} pkg create ${retry} ${options} <package-name> ${repositoryFlag} <owner>/<name>

${start} creates a protected repository, pushes an empty signed commit
and loads the package. Your files stay uncommitted. Use ${retry}
in the original workspace to resume without running the template or hook again.
If the first reply was lost, check GitHub first. Jive cannot attach an existing
repository without its saved repository and owner IDs.`;

type Destination = Omit<FirstCommitSelection, "packageName">;
type Operation =
  | { readonly _tag: "Create"; readonly inputs: CreateArguments; readonly maybeDestination: e.Option.Option<Destination> }
  | { readonly _tag: "Retry"; readonly selection: FirstCommitSelection };

export function createOperation({ args, canonical }: { readonly args: ReadonlyArray<string>; readonly canonical: boolean }): e.Result.Result<Operation, string> {
  const [mode, access, flag, ref, ...rest] = args;
  if (!canonical || (mode !== start && mode !== retry)) {
    return e.Result.map(parseCreateArguments(args), (inputs): Operation => ({ _tag: "Create", inputs, maybeDestination: e.Option.none() }));
  }
  if (!e.Schema.is(visibility)(access) || flag !== branchFlag || !validBranch(ref)) {
    return e.Result.fail(`Use ${mode} ${options} before the ${mode === retry ? "package name" : "kind"}. Give a valid Git branch.`);
  }
  const result = parseCreateArguments(rest);
  if (e.Result.isFailure(result)) return e.Result.fail(result.failure);
  const { flags, kindWords } = result.success;
  const repository = e.Record.get(flags, REPOSITORY_INPUT);
  if (e.Option.isNone(repository)) return e.Result.fail(`Give ${repositoryFlag} <owner>/<name> for repository setup.`);
  const parsed = parseRepositoryName(repository.value);
  if (e.Result.isFailure(parsed)) return e.Result.fail(`${repositoryFlag} ${parsed.failure}`);
  const { owner, name } = parsed.success;
  const repo = new RepoIdentifier(owner, name);
  if (!isGitHubOwnerLogin(owner) || name.length > 100 || !e.Option.exists(repoOfGitHubRemote(githubHttpsUrl(repo)), (other) => other.equals(repo))) {
    return e.Result.fail(`Give a GitHub owner and repository name, for example ${repositoryFlag} acme/widget.`);
  }
  const destination = { repo, branch: ref, visibility: access };
  if (mode === retry) {
    const [packageName] = kindWords;
    if (kindWords.length !== 1 || packageName === undefined || !isPackageName(packageName) ||
      rest.length !== (rest[1] === repositoryFlag ? 3 : 2) || Object.keys(flags).length !== 1) {
      return e.Result.fail(`Use ${retry} ${options} <package-name> ${repositoryFlag} <owner>/<name> without template inputs.`);
    }
    return e.Result.succeed({ _tag: "Retry", selection: { ...destination, packageName } });
  }
  if (kindWords.length === 0) return e.Result.fail(`Give the package kind after ${branchFlag} <branch>.`);
  if (kindWords.length === 1 && kindWords[0] === "organization") {
    return e.Result.fail(`Run ${TOOL_NAME} pkg create organization without ${start}. Choose the infrastructure repository during organization setup.`);
  }
  if (Object.hasOwn(flags, start.slice(2)) || Object.hasOwn(flags, retry.slice(2))) {
    return e.Result.fail(`Choose ${start} or ${retry} once, before the package kind or name.`);
  }
  return e.Result.succeed({ _tag: "Create", inputs: result.success, maybeDestination: e.Option.some(destination) });
}

export function retryCommand({ repo, packageName, visibility, branch }: FirstCommitSelection): string {
  return [TOOL_NAME, "pkg", "create", retry, visibility, branchFlag, branch, packageName, repositoryFlag, `${repo.org}/${repo.repo}`].map(shellQuote).join(" ");
}

export function completeCreate(
  { typed, current }: Cli.PassThroughWords,
  ordinary: (words: Cli.PassThroughWords) => ReadonlyArray<string>,
): ReadonlyArray<string> {
  const [mode, access, flag, ref, ...rest] = typed;
  if (typed.length === 0 && current.startsWith("-")) return [start, retry];
  if (mode !== start && mode !== retry) return ordinary({ typed, current });
  if (typed.length === 1) return visibility.literals;
  if (!e.Schema.is(visibility)(access)) return [];
  if (typed.length === 2) return [branchFlag];
  if (flag !== branchFlag || !validBranch(ref)) return [];
  if (mode === retry) return rest.length === 1 ? [repositoryFlag] : [];
  const offers = ordinary({ typed: rest, current });
  if (rest.length === 0) return offers.filter((word) => word !== "organization");
  if (rest[0] === "organization" && (rest[1]?.startsWith("--") || (rest.length === 1 && current.startsWith("-")))) return [];
  return offers.filter((word) => word !== start && word !== retry);
}
