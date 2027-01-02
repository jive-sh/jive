import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { sameGitAuthorMember } from "@/modules/jive-server/git-author";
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
import type { Session } from "@/modules/jive-server/interface";
import { isGitHubOwnerLogin, type DiscoveredCatalog, type DiscoveredConnection } from "@/modules/jive-server/organization-connectors";
import { isCiContext } from "@/modules/session/ci-context";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import {
  authorLabel,
  containsCredential,
  eligibleConnections,
  repositoryLabel,
  reviewQuestion,
  selectConnections,
  type Choice,
  type Selected,
  type Target,
} from "./connections";
import { repositoryRead, unavailableRead, type RepositoryRead } from "./repository-read";
import type { IGitPreflight, PlannedRepository, RepositorySelection } from "./interface";

const matches = (requested: RepositorySelection, returned: RepositorySelection) =>
  requested.organization === returned.organization && sameRepository(requested.repo, returned.repo);

const signInChanged = () =>
  new BadPreconditionsError({
    cause: "Git author selection requires the same personal Jive sign-in throughout setup",
    fix: "Run `jive user login` outside CI and retry",
  });

export class GitPreflightImpl
  extends implementing(modules.gitPreflight).uses(
    modules.git,
    modules.daemonClient,
    modules.gitSetupReader,
    modules.session,
    modules.jiveServer,
    modules.prompt,
    OSPlatform,
  )
  implements IGitPreflight
{
  *plan(request: CheckoutRequest): ReturnType<IGitPreflight["plan"]> {
    const { git, gitSetupReader, session, prompt, OSPlatform: os } = this.dependencies;
    if (yield* isCiContext(os, session)) return yield* signInChanged();
    const maybeUser = yield* session.currentUser();
    if (e.Option.isNone(maybeUser) || !sameGitAuthorMember({ session: maybeUser.value, maybeCurrent: maybeUser })) return yield* signInChanged();
    const user = maybeUser.value;
    const { maybeRoot, targets } = yield* git.checkoutInventory(request);
    const pending = [...targets];
    const owners = new Map<string, string>();
    const inventory: Target[] = [];
    const reads: RepositoryRead[] = [];
    const paths = new Set<string>();
    for (const { repo, source, relativePath, depth } of pending) {
      const key = relativePath.normalize("NFC").toLowerCase();
      if (paths.has(key) || depth > MAX_SUBMODULE_DEPTH || !validRepository(repo) || !isGitHubOwnerLogin(repo.org) || repo.repo.length > 100) {
        return yield* checkoutConflict("a repository in the checkout");
      }
      if ([repo.org, repo.repo, relativePath].some((value) => containsCredential(value, user.sessionToken))) return yield* checkoutConflict("the checkout");
      paths.add(key);
      const login = repo.org.toLowerCase();
      const maybeKnown = e.Option.fromUndefinedOr(owners.get(login));
      const organization = e.Option.isSome(maybeKnown) ? maybeKnown.value : yield* this.resolveOwner(repo.org);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(organization) || containsCredential(organization, user.sessionToken)) return yield* checkoutConflict("the checkout");
      if (source._tag === "Existing") yield* this.requireSameUser(user, organization);
      owners.set(login, organization);
      const selection = { repo, organization };
      let maybeCommit = e.Option.none<string>();
      if (source._tag !== "Existing") {
        const maybePin = source._tag === "Gitlink" ? e.Option.some(source.commit) : e.Option.none<string>();
        const read = yield* this.resolveRead(selection, user);
        const response = yield* e.Effect.result(
          e.Effect.gen(() => gitSetupReader.checkoutTree({ ...read.target, session: user, connection: read.connection, maybeCommit: maybePin })),
        );
        yield* this.requireSameUser(user, organization);
        if (e.Result.isFailure(response)) return yield* unavailableRead(selection);
        const tree = response.success;
        if (
          tree.complete !== true ||
          !matches(selection, tree) ||
          !validCommit(tree.commit) ||
          e.Option.exists(maybePin, (commit) => commit !== tree.commit) ||
          !distinctGitlinkPaths(tree.gitlinks)
        ) {
          return yield* checkoutConflict(repo.toString());
        }
        reads.push(read);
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
      inventory.push({ ...selection, relativePath, maybeCommit });
    }

    if (inventory.length === 0) return yield* checkoutConflict("the checkout");
    yield* this.confirmReads(reads, user);
    const choices = yield* this.choices({ inventory, user });
    const ambiguous = choices.filter(({ candidates }) => candidates.length > 1);
    let answer = "";
    if (ambiguous.length > 0) {
      const terminalRequired = () =>
        new BadPreconditionsError({
          cause: "Several Git host connections are available for " + ambiguous.map(({ target }) => repositoryLabel(target)).join(", "),
          fix: "Retry in an interactive terminal to choose a Git author connection for each repository",
        });
      if (!(yield* prompt.isInteractive())) return yield* terminalRequired();
      answer = yield* e.pipe(
        e.Effect.gen(() => prompt.ask(reviewQuestion(ambiguous))),
        e.Effect.mapError(terminalRequired),
      );
    }
    const selected = selectConnections({ choices, answer });
    if (e.Result.isFailure(selected)) return yield* selected.failure;
    for (const organization of new Set(owners.values())) yield* this.requireSameUser(user, organization);

    const reviewed: Selected[] = [];
    // The terminal can stay open indefinitely. Check the original choices by identity, never by row number again.
    if (ambiguous.length > 0) {
      for (const [owner, organization] of owners) {
        if ((yield* this.resolveOwner(owner)) !== organization) return yield* this.changed(owner);
        yield* this.requireSameUser(user, organization);
      }
      yield* this.confirmReads(reads, user);
      const fresh = yield* this.choices({ inventory, user });
      for (const [index, { target, connection }] of selected.success.entries()) {
        const maybeCurrent = e.Array.get(fresh, index);
        const maybeOriginal = e.Array.get(choices, index);
        if (e.Option.isNone(maybeCurrent) || e.Option.isNone(maybeOriginal)) return yield* this.changed(repositoryLabel(target));
        const current = maybeCurrent.value;
        if (maybeOriginal.value.candidates.length === 1 && current.candidates.length !== 1) {
          return yield* this.changed(repositoryLabel(target));
        }
        const maybeConnection = e.Array.findFirst(
          current.candidates,
          (other) =>
            other.connector === connection.connector &&
            other.id === connection.id &&
            other.mount === connection.mount &&
            other.connectionId === connection.connectionId &&
            other.account.id === connection.account.id &&
            other.ref === connection.ref &&
            other.account.name === connection.account.name,
        );
        if (e.Option.isNone(maybeConnection)) return yield* this.changed(repositoryLabel(target));
        reviewed.push({ target, connection: maybeConnection.value });
      }
    }

    const repositories: PlannedRepository[] = [];
    const confirmed = ambiguous.length === 0 ? selected.success : reviewed;
    for (const selectedRepository of confirmed) {
      repositories.push(yield* this.readAuthor({ selected: selectedRepository, user }));
    }
    yield* this.confirmReads(reads, user);
    const now = yield* e.Clock.currentTimeMillis;
    for (const entry of confirmed) {
      if (e.Option.exists(entry.connection.expiresAt, (expiry) => expiry <= now)) return yield* this.changed(authorLabel(entry));
    }
    return { maybeRoot, repositories };
  }

  private *resolveRead(target: RepositorySelection, user: Session): EffectGen<RepositoryRead, BadPreconditionsError> {
    yield* this.requireSameUser(user, target.organization);
    const response = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.gitSetupReader.resolveRepositoryReadConnection({ ...target, session: user })));
    yield* this.requireSameUser(user, target.organization);
    if (e.Result.isFailure(response)) return yield* unavailableRead(target);
    const maybeRead = repositoryRead(target, response.success, user.sessionToken);
    if (e.Option.isNone(maybeRead)) return yield* unavailableRead(target);
    return maybeRead.value;
  }

  /** Recheck the original selection after inventory, after a prompt and before handing off the plan. Never replay a tree read. */
  private *confirmReads(reads: ReadonlyArray<RepositoryRead>, user: Session): EffectGen<void, BadPreconditionsError> {
    for (const { target, connection } of reads) {
      const { connection: current } = yield* this.resolveRead(target, user);
      if (
        current.source !== connection.source ||
        current.connectionId !== connection.connectionId ||
        current.mount !== connection.mount ||
        current.ref !== connection.ref
      )
        return yield* unavailableRead(target);
    }
  }

  private *resolveOwner(owner: string): EffectGen<string, BadPreconditionsError> {
    return yield* e.pipe(
      e.Effect.gen(() => this.dependencies.daemonClient.resolveGitHostOrganization(owner)),
      e.Effect.mapError(
        (error) =>
          new BadPreconditionsError(
            error._tag === "DaemonRefused"
              ? { cause: error.message, fix: `Check your sign-in and the Git host organization declaration for ${owner}, then try again` }
              : daemonProblem(error),
          ),
      ),
    );
  }

  private *requireSameUser(expected: Session, organization: string): EffectGen<void, BadPreconditionsError> {
    const { session, OSPlatform: os } = this.dependencies;
    if (yield* isCiContext(os, session)) return yield* signInChanged();
    if (e.Option.isSome(yield* session.currentCiJob(organization))) return yield* signInChanged();
    if (!sameGitAuthorMember({ session: expected, maybeCurrent: yield* session.currentUser() })) return yield* signInChanged();
  }

  private changed(repository: string) {
    return new BadPreconditionsError({
      cause: "The Git host organization or author connection changed for " + repository,
      fix: "Retry to review the current connections",
    });
  }

  private *choices({
    inventory,
    user,
  }: {
    readonly inventory: ReadonlyArray<Target>;
    readonly user: Session;
  }): EffectGen<ReadonlyArray<Choice>, BadPreconditionsError> {
    const { jiveServer } = this.dependencies;
    const catalogs = new Map<string, DiscoveredCatalog>();
    const byOwner = new Map<string, ReadonlyArray<DiscoveredConnection>>();
    const choices: Choice[] = [];
    for (const target of inventory) {
      const { organization, repo } = target;
      const owner = repo.org.toLowerCase();
      const maybeCandidates = e.Option.fromUndefinedOr(byOwner.get(owner));
      if (e.Option.isSome(maybeCandidates)) {
        choices.push({ target, candidates: maybeCandidates.value });
        continue;
      }
      const maybeCatalog = e.Option.fromUndefinedOr(catalogs.get(organization));
      let catalog: DiscoveredCatalog;
      if (e.Option.isSome(maybeCatalog)) {
        catalog = maybeCatalog.value;
      } else {
        yield* this.requireSameUser(user, organization);
        const response = yield* e.Effect.result(e.Effect.gen(() => jiveServer.discoverOrganizationConnectors({ session: user, organization })));
        yield* this.requireSameUser(user, organization);
        if (e.Result.isFailure(response) || response.success.status === "refused") {
          return yield* new BadPreconditionsError({
            cause: "Jive could not read Git host connections for " + repositoryLabel(target),
            fix: "Check your sign-in, membership and access to the organization server, then retry",
          });
        }
        catalog = response.success;
        catalogs.set(organization, catalog);
      }
      const eligible = eligibleConnections({ catalog, target, sessionToken: user.sessionToken, now: yield* e.Clock.currentTimeMillis });
      if (e.Result.isFailure(eligible)) return yield* eligible.failure;
      byOwner.set(owner, eligible.success);
      choices.push({ target, candidates: eligible.success });
    }
    return choices;
  }

  private *readAuthor({ selected, user }: { readonly selected: Selected; readonly user: Session }): EffectGen<PlannedRepository, BadPreconditionsError> {
    const { target, connection } = selected;
    const { repo, organization } = target;
    const { connectionId, mount } = connection;
    const selection = { repo, organization, connectionId, mount };
    const description = authorLabel(selected);
    yield* this.requireSameUser(user, organization);
    const now = yield* e.Clock.currentTimeMillis;
    if (e.Option.exists(connection.expiresAt, (expiry) => expiry <= now)) return yield* this.changed(description);
    const response = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.gitSetupReader.author({ selection, session: user })));
    yield* this.requireSameUser(user, organization);
    if (e.Result.isFailure(response)) {
      return yield* new BadPreconditionsError({
        cause: "The Git author lookup failed for " + description,
        fix: "Check your sign-in and connection access or select another eligible connection, then retry",
      });
    }
    const result = response.success;
    if (e.Result.isFailure(result)) {
      const { kind, reason } = result.failure;
      return yield* new BadPreconditionsError({
        cause: reason,
        fix: kind === "refused" ? "Check membership and connection access, then retry" : "Retry or select another eligible Git host connection",
      });
    }
    const author = result.success;
    if (!matches(selection, author) || author.connectionId !== connectionId || author.mount !== mount) return yield* this.changed(description);
    // Preserve the checkout preflight's refusal when Git would strip punctuation from a verified identity.
    if ([author.gitIdentity.name, author.gitIdentity.email].some((value) => /^[,:;"\\']|[,:;"\\']$/.test(value))) {
      return yield* new BadPreconditionsError({
        cause: "Git would change the author name or email for " + description,
        fix: "Correct the Git host profile or select another eligible connection, then retry",
      });
    }
    return { ...target, connectionId, mount, gitIdentity: author.gitIdentity };
  }
}
