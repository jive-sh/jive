import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import {
  CommitId,
  FirstCommitTarget,
  sameSelection,
  sameTarget,
  type FirstCommitIntent,
  type FirstCommitPlan,
  type FirstCommitRequest,
} from "@/modules/git/first-commit";
import { githubHttpsUrl } from "@/modules/git/github-remote";
import { parseGitIdentity } from "@/modules/git/identity";
import type { Committed, InitialRepositoryAnswer, InitialRepositoryError, Preparation } from "@/modules/initial-repository/interface";
import type { Session } from "@/modules/jive-server/interface";
import type { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { FirstCommitSelection, type IFirstCommit } from "./interface";

const readSelection = e.Schema.decodeUnknownOption(FirstCommitSelection, { onExcessProperty: "error" });
const mismatch = () =>
  new BadPreconditionsError({
    cause: "The repository, organization or first signed commit no longer matches this package creation",
    fix: "Check the original workspace, signed-in account and repository settings before retrying",
  });

function preparation({ repo, intent }: { readonly repo: RepoIdentifier; readonly intent: FirstCommitIntent }): typeof Preparation.Type {
  const { organization, organizationUuid, visibility, branch } = intent.request;
  const selection = { repo, organization, organizationUuid, visibility, defaultBranch: branch };
  if (e.Option.isNone(intent.maybePlan)) return { ...selection, _tag: "New" };
  const { target, maybeSignedRoot } = intent.maybePlan.value;
  const pinned = { ...selection, immutableId: target.repositoryId, ownerImmutableId: target.ownerId };
  return e.Option.isSome(maybeSignedRoot) ? { ...pinned, _tag: "Committed", commit: maybeSignedRoot.value } : { ...pinned, _tag: "Pinned" };
}

type Repository = Extract<InitialRepositoryAnswer, { status: "awaitingInitialCommit" }>["repository"];
function matchesRequest(request: typeof Preparation.Type, repository: Omit<Repository, "initialDefaultBranch">): boolean {
  const { repo } = request;
  return (
    repository.organization.toLowerCase() === repo.org.toLowerCase() &&
    repository.name.toLowerCase() === repo.repo.toLowerCase() &&
    repository.id.toLowerCase() === `${repo.org}/${repo.repo}`.toLowerCase() &&
    repository.url.toLowerCase() === githubHttpsUrl(repo).toLowerCase() &&
    repository.defaultBranch === request.defaultBranch &&
    repository.visibility === request.visibility &&
    (request._tag === "New" || (request.immutableId === repository.immutableId && request.ownerImmutableId === repository.ownerImmutableId))
  );
}

function matchesCreation(intent: FirstCommitIntent, plan: FirstCommitPlan): boolean {
  return (
    plan.creation.identity === intent.creation.identity &&
    plan.creation.packageName === intent.creation.packageName &&
    sameSelection(plan.target, intent.request) &&
    e.Schema.is(FirstCommitTarget)(plan.target)
  );
}

export class FirstCommitImpl
  extends implementing(modules.firstCommit).uses(
    modules.git,
    modules.initialRepository,
    modules.session,
    modules.daemonClient,
    modules.jiveServer,
    modules.organizationKey,
    modules.toolState,
  )
  implements IFirstCommit
{
  *loadCreatedPackage({ selection: input, identity }: Parameters<IFirstCommit["loadCreatedPackage"]>[0]): ReturnType<IFirstCommit["loadCreatedPackage"]> {
    const maybeSelection = readSelection(input);
    if (e.Option.isNone(maybeSelection)) {
      return yield* new BadArgumentError({ argument: "package", reason: "Specify the package, repository, visibility and first branch" });
    }
    const { repo, packageName, branch, visibility } = maybeSelection.value;
    const { git, initialRepository, session, organizationKey, toolState } = this.dependencies;
    const maybeUser = yield* session.currentUser();
    if (e.Option.isNone(maybeUser)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    const user = maybeUser.value;
    const authority = yield* this.resolve({ user, repo });
    const request = { ...authority, owner: repo.org, repository: repo.repo, branch, visibility, packageName };
    const intent = yield* git.firstCommitIntent(request);
    const { maybePlan } = intent;
    if (
      !sameSelection(intent.request, request) ||
      intent.request.packageName !== packageName ||
      intent.creation.packageName !== packageName ||
      intent.creation.identity !== identity ||
      e.Option.exists(maybePlan, (plan) => !matchesCreation(intent, plan) || e.Option.exists(plan.maybeSignedRoot, (root) => !e.Schema.is(CommitId)(root)))
    )
      return yield* mismatch();

    const prepare = preparation({ repo, intent });
    yield* this.assertSession(user);
    const prepared = yield* e.Effect.result(e.Effect.gen(() => initialRepository.prepareInitialRepository(prepare, user)));
    if (e.Result.isFailure(prepared)) {
      const error = prepared.failure;
      if (prepare._tag === "New" && (error._tag === "JiveServerUnreachable" || error._tag === "OrgConnectorFailed" || error._tag === "JiveServerRefused")) {
        return { status: "unconfirmedCreation" };
      }
      return yield* error;
    }
    const answer = prepared.success;
    if (answer.status === "inProgress") return answer;
    if (answer.status === "ready") {
      if (prepare._tag !== "Committed" || e.Option.isNone(maybePlan)) return yield* mismatch();
      return yield* this.adopt({ user, intent, plan: maybePlan.value, committed: prepare, answer });
    }

    if (!matchesRequest(prepare, answer.repository)) return yield* mismatch();
    const { ownerImmutableId: ownerId, immutableId: repositoryId } = answer.repository;
    const plan = yield* git.pinFirstCommit({ intent, ownerId, repositoryId });
    const { target, maybeSignedRoot } = plan;
    // If another invocation signed during preparation, ask the host about that root on retry.
    if (
      !matchesCreation(intent, plan) ||
      target.ownerId !== ownerId ||
      target.repositoryId !== repositoryId ||
      !e.Equal.equals(
        maybeSignedRoot,
        e.Option.flatMap(maybePlan, (previous) => previous.maybeSignedRoot),
      )
    )
      return yield* mismatch();
    if (answer.status === "incompleteProtection") return answer;

    let commit: string;
    if (e.Option.isSome(maybeSignedRoot)) {
      commit = maybeSignedRoot.value;
    } else {
      const { workspaceRoot } = yield* toolState.assertInWorkspace();
      const maybeIdentity = yield* git.localIdentity(workspaceRoot);
      const author = e.Option.isSome(maybeIdentity) ? parseGitIdentity(maybeIdentity.value) : e.Result.fail("missing Git author");
      if (e.Result.isFailure(author)) {
        return yield* new BadPreconditionsError({
          cause: "The workspace has no valid Git author for the first commit",
          fix: "Run jive init in the workspace to set the author's name and email, then retry",
        });
      }
      yield* this.assertSession(user);
      const key = yield* organizationKey.ensureOrganization(authority.organization);
      if (key.organization !== authority.organization) return yield* mismatch();
      yield* this.confirmAuthority({ user, repo, target });
      commit = yield* git.signInitialCommit(plan, { organizationKey: key, gitIdentity: author.success });
    }

    const committed: typeof Committed.Type = {
      _tag: "Committed",
      repo,
      ...authority,
      visibility,
      defaultBranch: branch,
      immutableId: repositoryId,
      ownerImmutableId: ownerId,
      commit,
    };
    const signed = yield* this.savedRoot({ intent, target, commit });
    // Signing can take time. Reconcile against both immutable IDs before the first push, just as on a retry.
    if (prepare._tag !== "Committed") {
      yield* this.assertSession(user);
      const refreshed = yield* initialRepository.prepareInitialRepository(
        {
          _tag: "Pinned",
          repo,
          ...authority,
          visibility,
          defaultBranch: branch,
          immutableId: repositoryId,
          ownerImmutableId: ownerId,
        },
        user,
      );
      if (refreshed.status === "inProgress") return refreshed;
      if (refreshed.status === "ready") return yield* mismatch();
      if (!matchesRequest(committed, refreshed.repository)) return yield* mismatch();
      if (refreshed.status === "incompleteProtection") return refreshed;
    }
    yield* this.confirmAuthority({ user, repo, target });
    yield* git.pushInitialCommit(signed);
    yield* this.assertSession(user);
    const completed = yield* initialRepository.completeInitialCommit(committed, user);
    if (completed.status === "missing") return completed;
    if (completed.status === "incompleteProtection") {
      if (!matchesRequest(committed, completed.repository)) return yield* mismatch();
      return completed;
    }
    return yield* this.adopt({ user, intent, plan: signed, committed, answer: completed });
  }

  private *assertSession(user: Session): EffectGen<void, InitialRepositoryError> {
    if (!e.Option.exists(yield* this.dependencies.session.currentUser(), (current) => current.sessionToken === user.sessionToken)) {
      return yield* new NotLoggedInError({ maybeReason: e.Option.some("The signed-in account changed during repository setup") });
    }
  }

  private *resolve({
    user,
    repo,
  }: {
    readonly user: Session;
    readonly repo: RepoIdentifier;
  }): EffectGen<Pick<FirstCommitRequest, "organization" | "organizationUuid">, InitialRepositoryError | BadPreconditionsError> {
    const { daemonClient, jiveServer } = this.dependencies;
    const organization = yield* daemonClient.resolveGitHostOrganization(repo.org);
    // organizationIdentity can reuse a directory from an earlier operation in this process.
    const names = yield* jiveServer.listOrganizations(user);
    if (!names.includes(organization)) return yield* mismatch();
    const maybeIdentity = yield* jiveServer.organizationIdentity({ session: user, organization });
    if (e.Option.isNone(maybeIdentity)) return yield* mismatch();
    yield* this.assertSession(user);
    return { organization, organizationUuid: maybeIdentity.value.uuid };
  }

  private *confirmAuthority(input: {
    readonly user: Session;
    readonly repo: RepoIdentifier;
    readonly target: FirstCommitTarget;
  }): EffectGen<void, InitialRepositoryError | BadPreconditionsError> {
    const { organization, organizationUuid } = yield* this.resolve(input);
    if (organization !== input.target.organization || organizationUuid !== input.target.organizationUuid) return yield* mismatch();
  }

  private *savedRoot({
    intent,
    target,
    commit,
  }: {
    readonly intent: FirstCommitIntent;
    readonly target: FirstCommitTarget;
    readonly commit: string;
  }): EffectGen<FirstCommitPlan, BadPreconditionsError> {
    const current = yield* this.dependencies.git.firstCommitFor(target);
    if (
      !matchesCreation(intent, current) ||
      !sameTarget(current.target, target) ||
      !e.Schema.is(CommitId)(commit) ||
      !e.Option.contains(current.maybeSignedRoot, commit)
    )
      return yield* mismatch();
    return current;
  }

  private *adopt({
    user,
    intent,
    plan,
    committed,
    answer,
  }: {
    readonly user: Session;
    readonly intent: FirstCommitIntent;
    readonly plan: FirstCommitPlan;
    readonly committed: typeof Committed.Type;
    readonly answer: Extract<InitialRepositoryAnswer, { status: "ready" }>;
  }): ReturnType<IFirstCommit["loadCreatedPackage"]> {
    const { target } = plan;
    const { repo, commit: verifiedRoot } = committed;
    if (!matchesRequest(committed, answer.resource) || answer.commit !== verifiedRoot || !e.Option.contains(plan.maybeSignedRoot, verifiedRoot))
      return yield* mismatch();
    yield* this.confirmAuthority({ user, repo, target });
    yield* this.savedRoot({ intent, target, commit: verifiedRoot });
    const submodule = yield* this.dependencies.git.loadAsSubmodule(
      repo,
      target.organization,
      e.Option.some({
        target,
        verifiedRoot,
        identity: plan.creation.identity,
      }),
    );
    return { status: "loaded", submodule };
  }
}
