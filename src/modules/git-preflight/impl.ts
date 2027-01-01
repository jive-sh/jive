import * as e from "effect";
import { implementing } from "effective-modules";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { parseGitIdentity } from "@/modules/git/identity";
import {
  MAX_SUBMODULE_DEPTH,
  checkoutConflict,
  distinctGitlinkPaths,
  sameRepository,
  validCheckoutPath,
  validCommit,
  validRepository,
  type CheckoutRequest,
} from "@/modules/git/inventory";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import type { IGitPreflight, PlannedRepository, RepositorySelection } from "./interface";

const matches = (requested: RepositorySelection, returned: RepositorySelection) =>
  requested.organization === returned.organization && sameRepository(requested.repo, returned.repo);

export class GitPreflightImpl
  extends implementing(modules.gitPreflight).uses(modules.git, modules.daemonClient, modules.gitSetupReader)
  implements IGitPreflight
{
  *plan(request: CheckoutRequest): ReturnType<IGitPreflight["plan"]> {
    const { git, daemonClient, gitSetupReader } = this.dependencies;
    const { maybeRoot, targets } = yield* git.checkoutInventory(request);
    const pending = [...targets];
    const owners = new Map<string, string>();
    const repositories: PlannedRepository[] = [];
    const paths = new Set<string>();
    for (const { repo, source, relativePath, depth } of pending) {
      const key = relativePath.normalize("NFC").toLowerCase();
      if (paths.has(key) || depth > MAX_SUBMODULE_DEPTH || !validRepository(repo)) return yield* checkoutConflict("the requested repository");
      paths.add(key);
      const login = repo.org.toLowerCase();
      const maybeKnown = e.Option.fromUndefinedOr(owners.get(login));
      const organization = e.Option.isSome(maybeKnown)
        ? maybeKnown.value
        : yield* e.pipe(
            e.Effect.gen(() => daemonClient.resolveGitHostOrganization(repo.org)),
            e.Effect.mapError(
              (error) =>
                new BadPreconditionsError(
                  error._tag === "DaemonRefused"
                    ? { cause: error.message, fix: `Check your sign-in and the Git host organization declaration for ${repo.org}, then try again` }
                    : daemonProblem(error),
                ),
            ),
          );
      owners.set(login, organization);
      const selection = { repo, organization };
      const unavailable = () =>
        new BadPreconditionsError({
          cause: `Jive could not verify the Git author name and email for ${repo.org}/${repo.repo}`,
          fix: `Check the Git host connection in ${organization} and its verified commit email, then try again`,
        });
      const maybeAuthor = yield* gitSetupReader.author(selection);
      if (e.Option.isNone(maybeAuthor) || !matches(selection, maybeAuthor.value)) return yield* unavailable();
      const { name, email } = maybeAuthor.value.gitIdentity;
      const parsed = parseGitIdentity({ name, email });
      if (
        e.Result.isFailure(parsed) ||
        parsed.success.name !== name ||
        parsed.success.email !== email ||
        /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(name + email) ||
        [name, email].some((value) => /^[,:;"\\']|[,:;"\\']$/.test(value)) ||
        !/^[^@]+@[^@]+$/.test(email)
      ) {
        return yield* unavailable();
      }

      let maybeCommit = e.Option.none<string>();
      if (source._tag !== "Existing") {
        const maybePin = source._tag === "Gitlink" ? e.Option.some(source.commit) : e.Option.none<string>();
        const tree = yield* gitSetupReader.checkoutTree({ ...selection, maybeCommit: maybePin });
        if (
          !tree.complete ||
          !matches(selection, tree) ||
          !validCommit(tree.commit) ||
          e.Option.exists(maybePin, (commit) => commit !== tree.commit) ||
          !distinctGitlinkPaths(tree.gitlinks)
        ) {
          return yield* checkoutConflict(repo.toString());
        }
        maybeCommit = e.Option.some(tree.commit);
        for (const link of tree.gitlinks) {
          if (!validCheckoutPath(link.path) || !validCommit(link.commit)) return yield* checkoutConflict(repo.toString());
          pending.push({
            repo: link.repo,
            source: { _tag: "Gitlink", commit: link.commit },
            relativePath: relativePath === "" ? link.path : relativePath + "/" + link.path,
            depth: depth + 1,
          });
        }
      }
      repositories.push({ ...selection, relativePath, gitIdentity: parsed.success, maybeCommit });
    }
    return { maybeRoot, repositories };
  }
}
