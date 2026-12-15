import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import type { BadPreconditionsError } from "@/errors";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import {
  RepositoryIdentities, repositoryId, sameGitIdentity, type GitConnectionSelection, type RepositoryConnection,
  type RepositoryInventory,
} from "@/modules/organizations/resolve-repositories";
import { canonicalOrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { currentOrganizationKey } from "@/modules/ssh-wrappers/organization-key";
import { repoOfGitHubRemote } from "./github-remote";
import { RepositoryAccessRevoked, type AuthorizedRepository, type ConfiguredRepository, type RepositoryBinding } from "./organization-access";
import { gitConflict } from "./organization-config";
import {
  checkoutHost, Commit, decodeAuthorization, decodeAuthor, decodeDirectory, decodeTree,
  type CheckoutTree, type GitSetupMatch, type IOrganizationGitSession,
} from "./organization-provider-contract";

export interface CheckoutRevision {
  readonly repository: GitHubRepositoryName;
  /** Only a new clone follows the default branch. A missing submodule always has an index pin. */
  readonly maybeCommit: e.Option.Option<string>;
}

export interface OrganizationCheckoutInput {
  readonly repositories: ReadonlyArray<GitHubRepositoryName>;
  readonly directory: MemberOrganizations;
  readonly fetches: ReadonlyArray<CheckoutRevision>;
  readonly maxDepth: number;
}

export interface OrganizationGit {
  readonly _tag: "Organization";
  readonly sshProgram: string;
  prepare(input: OrganizationCheckoutInput): EffectGen<OrganizationCheckout, BadPreconditionsError>;
}

export interface OrganizationCheckout {
  readonly accountId: string;
  readonly repositories: ReadonlyArray<GitHubRepositoryName>;
  readonly inventory: RepositoryInventory;
  current(): EffectGen<void, BadPreconditionsError>;
  authorize(selection: GitConnectionSelection): EffectGen<AuthorizedRepository, BadPreconditionsError | RepositoryAccessRevoked>;
  verify(input: { readonly binding: ConfiguredRepository; readonly homeDirectory: string }): EffectGen<void, BadPreconditionsError, e.FileSystem.FileSystem>;
  includes(input: { readonly repository: GitHubRepositoryName; readonly commit: string; readonly kind: "clone" | "gitlink" }): boolean;
}

interface Choice {
  readonly match: GitSetupMatch;
  readonly connection: RepositoryConnection;
}

const unavailable = () => gitConflict("Jive could not confirm the complete Git setup inventory for this sign-in");
const isCommit = e.Schema.is(Commit);
const hostRepository = gitHost.resourceTypes.repository.id;
const targetId = ({ owner, name }: GitHubRepositoryName) => hostRepository.ofParts({ organization: owner, name })?.id;
const revisionKey = ({ repository, maybeCommit }: CheckoutRevision) =>
  JSON.stringify({ id: repositoryId(repository), commit: e.Option.getOrElse(maybeCommit, () => "HEAD") });

/** One command's observations. A second command cannot reuse a previous prompt or its grants. */
class Discovery {
  private readonly identities = new RepositoryIdentities();
  private readonly organizations = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private readonly owners = new Map<string, Map<string, GitHubRepositoryName>>();
  private readonly choices = new Map<string, Choice>();
  private readonly byRepository = new Map<string, Choice[]>();
  private readonly repositories = new Map<string, GitHubRepositoryName>();
  private readonly trees = new Map<string, CheckoutTree>();
  private readonly keys = new Map<string, string>();

  private readonly accountId: string;
  private readonly memberNames: ReadonlyArray<string>;
  private readonly session: IOrganizationGitSession;

  constructor({ session, directory }: { readonly session: IOrganizationGitSession; readonly directory: MemberOrganizations }) {
    this.session = session;
    this.accountId = session.accountId;
    this.memberNames = directory.map(member => member.name);
  }

  private *current(): EffectGen<void, BadPreconditionsError> {
    const { accountId, memberNames } = this;
    if (!accountId || !(yield* this.session.isCurrent({ accountId, memberNames })) || this.session.accountId !== accountId) {
      return yield* unavailable();
    }
  }

  private *author(match: GitSetupMatch) {
    const { id, immutableId: repositoryImmutableId, ownerImmutableId } = match;
    const maybeAnswer = decodeAuthor(yield* e.pipe(
      e.Effect.gen(() => this.session.commitIdentity({ match, id, pin: { repositoryImmutableId, ownerImmutableId } })),
      e.Effect.mapError(unavailable),
    ));
    yield* this.current();
    if (e.Option.isNone(maybeAnswer)) return yield* gitConflict("The Git host could not confirm the connection's commit name and email");
    return maybeAnswer.value.gitIdentity;
  }

  private *lookup(directory: MemberOrganizations): EffectGen<void, BadPreconditionsError> {
    const missing = new Set([...this.repositories.keys()].filter(id => !this.byRepository.has(id)));
    if (missing.size === 0) return;
    const targets = [...missing].map(id => ({ host: checkoutHost, id }));
    const maybeRows = decodeDirectory(yield* e.pipe(
      e.Effect.gen(() => this.session.gitSetupMatches(targets)),
      e.Effect.mapError(unavailable),
    ));
    yield* this.current();
    if (e.Option.isNone(maybeRows)) return yield* unavailable();
    for (const row of maybeRows.value) {
      if (!missing.delete(row.id)) return yield* unavailable();
      const repository = this.repositories.get(row.id)!;
      const options: Choice[] = [];
      this.byRepository.set(row.id, options);
      if (row.status === "noMatch") {
        if (row.accountId !== this.accountId) return yield* unavailable();
        continue;
      }
      for (const match of row.matches) {
        const { accountId, organizationId, organization, connectionId, immutableId, ownerImmutableId, observationId } = match;
        const members = directory.filter(member => member.name.toLowerCase() === organization.toLowerCase());
        const remote = repoOfGitHubRemote(match.url);
        if (match.id !== row.id || accountId !== this.accountId ||
            members.length !== 1 || members[0]!.name !== organization ||
            (this.organizations.has(organization) && this.organizations.get(organization) !== organizationId) ||
            (this.names.has(organizationId) && this.names.get(organizationId) !== organization) ||
            !e.Option.exists(remote, repo => repositoryId({ owner: repo.org, name: repo.repo }) === row.id) ||
            !this.identities.accept({ repository, immutableId, ownerImmutableId })) return yield* unavailable();
        this.organizations.set(organization, organizationId);
        this.names.set(organizationId, organization);
        const previous = this.choices.get(observationId);
        if (previous) {
          if (!e.Equal.equals(previous.match, match)) return yield* unavailable();
          continue;
        }
        if (options.some(choice => choice.match.organizationId === organizationId && choice.match.connectionId === connectionId)) {
          return yield* unavailable();
        }
        const connection = {
          organization, repository, connectionId, label: connectionId, immutableId, ownerImmutableId,
          observationId, gitIdentity: yield* this.author(match),
        };
        const choice = { match, connection };
        options.push(choice);
        this.choices.set(observationId, choice);
        const owned = this.owners.get(organization) ?? new Map<string, GitHubRepositoryName>();
        owned.set(row.id, repository);
        this.owners.set(organization, owned);
      }
    }
    if (missing.size) return yield* unavailable();
  }

  private *tree(revision: CheckoutRevision): EffectGen<e.Option.Option<CheckoutTree>, BadPreconditionsError> {
    const key = revisionKey(revision);
    const cached = this.trees.get(key);
    if (cached) return e.Option.some(cached);
    const options = this.byRepository.get(repositoryId(revision.repository));
    if (!options) return yield* unavailable();
    // No eligible connection means no checkout, hence no remote tree to walk.
    if (!options.length) return e.Option.none();
    const { maybeCommit } = revision;
    for (const { match } of options) {
      const maybeTree = decodeTree(yield* e.pipe(
        e.Effect.gen(() => this.session.checkoutTree({ match, maybeCommit })),
        e.Effect.mapError(unavailable),
      ));
      yield* this.current();
      if (e.Option.isNone(maybeTree)) return yield* unavailable();
      const tree = maybeTree.value;
      const prior = this.trees.get(key);
      if (!e.Equal.equals(tree.match, match) || (e.Option.isSome(maybeCommit) && tree.commit !== maybeCommit.value) ||
          (prior && (prior.commit !== tree.commit || !e.Equal.equals(prior.gitlinks, tree.gitlinks)))) {
        return yield* unavailable();
      }
      this.trees.set(key, tree);
    }
    return e.Option.fromUndefinedOr(this.trees.get(key));
  }

  *prepare(input: OrganizationCheckoutInput): EffectGen<OrganizationCheckout, BadPreconditionsError> {
    yield* this.current();
    if (!Number.isSafeInteger(input.maxDepth) || input.maxDepth < 1) return yield* unavailable();
    for (const repository of input.repositories) {
      const id = targetId(repository);
      if (!id || id !== repositoryId(repository)) return yield* unavailable();
      if (!this.repositories.has(id)) this.repositories.set(id, repository);
    }
    for (const { repository, maybeCommit } of input.fetches) {
      const id = targetId(repository);
      if (!id || !this.repositories.has(id) ||
          (e.Option.isSome(maybeCommit) && !isCommit(maybeCommit.value))) return yield* unavailable();
    }
    yield* this.lookup(input.directory);
    let level = new Map(input.fetches.map(revision => [revisionKey(revision), revision]));
    // Keep repeated revisions at different depths for cycle detection, but read each tree only once.
    for (let depth = 0; level.size; depth++) {
      if (depth >= input.maxDepth) return yield* gitConflict("The Git host reported a cyclic or excessively deep submodule tree");
      const next = new Map<string, CheckoutRevision>();
      for (const revision of level.values()) {
        const maybeTree = yield* this.tree(revision);
        if (e.Option.isNone(maybeTree)) continue;
        for (const { id, commit } of maybeTree.value.gitlinks) {
          const parsed = hostRepository.parse(id);
          if (!parsed || id !== parsed.id) return yield* unavailable();
          const repository = { owner: parsed.parts["organization"]!, name: parsed.parts["name"]! };
          if (!this.repositories.has(id)) this.repositories.set(id, repository);
          const child = { repository, maybeCommit: e.Option.some(commit) };
          next.set(revisionKey(child), child);
        }
      }
      yield* this.lookup(input.directory);
      level = next;
    }
    yield* this.current();
    return {
      accountId: this.accountId,
      repositories: [...this.repositories.values()],
      inventory: {
        owners: [...this.owners].map(([name, owned]) => ({ name, codeRepositories: [...owned.values()] })),
        connections: [...this.choices.values()].map(choice => choice.connection),
      },
      current: () => this.current(),
      authorize: selection => this.authorize(selection),
      verify: input => this.verify(input),
      includes: ({ repository, commit, kind }) => this.trees.get(revisionKey({
        repository, maybeCommit: kind === "clone" ? e.Option.none() : e.Option.some(commit),
      }))?.commit === commit,
    };
  }

  private *authorize(selection: GitConnectionSelection): ReturnType<OrganizationCheckout["authorize"]> {
    const choice = selection.observationId && this.choices.get(selection.observationId);
    if (!choice) return yield* unavailable();
    const { match, connection } = choice;
    const { accountId, organizationId, organization, connectionId, id, immutableId, ownerImmutableId, url } = match;
    if (selection.organization !== organization || selection.connectionId !== connectionId ||
        selection.label !== connection.label || repositoryId(selection.repository) !== id ||
        selection.immutableId !== immutableId || selection.ownerImmutableId !== ownerImmutableId) return yield* unavailable();
    yield* this.current();
    const maybeAnswer = decodeAuthorization(yield* e.pipe(
      e.Effect.gen(() => this.session.recheckGitSetupMatch(match)),
      e.Effect.mapError(reason => reason === "readOnly"
        ? gitConflict("Jive confirmed repository read access but could not confirm Git signing and SSH transport permissions")
        : unavailable()),
    ));
    yield* this.current();
    if (e.Option.isNone(maybeAnswer) || !e.Equal.equals(maybeAnswer.value.match, match)) return yield* unavailable();
    const answer = maybeAnswer.value;
    const binding: RepositoryBinding = { ...connection, accountId, organizationId, transport: { url } };
    if (answer.status === "revoked") {
      if (!sameGitIdentity(answer.gitIdentity, connection.gitIdentity)) return yield* unavailable();
      return yield* new RepositoryAccessRevoked({ binding });
    }
    const maybeKey = canonicalOrganizationPublicKey(answer.publicKey);
    if (e.Option.isNone(maybeKey) || !sameGitIdentity(yield* this.author(match), connection.gitIdentity)) return yield* unavailable();
    const previousKey = this.keys.get(organizationId);
    if (previousKey === undefined ? [...this.keys.values()].includes(maybeKey.value) : previousKey !== maybeKey.value) {
      return yield* unavailable();
    }
    this.keys.set(organizationId, maybeKey.value);
    return { ...binding, publicKey: maybeKey.value };
  }

  private *verify({ binding, homeDirectory }: Parameters<OrganizationCheckout["verify"]>[0]): ReturnType<OrganizationCheckout["verify"]> {
    const { publicKeyFile, ...installed } = binding;
    const { publicKey, ...live } = yield* e.pipe(
      e.Effect.gen(() => this.authorize(binding)),
      e.Effect.mapError(unavailable),
    );
    if (!e.Equal.equals(live, installed)) return yield* unavailable();
    const maybeKey = yield* currentOrganizationKey({ homeDirectory, organization: live.organization, publicKey });
    if (!e.Option.contains(maybeKey, publicKeyFile)) return yield* unavailable();
    yield* this.current();
  }
}

/** Proposal for commandsForGit. No live source is installed until all organization checks are available. */
export class OrganizationGitProvider implements OrganizationGit {
  readonly _tag = "Organization";
  readonly sshProgram: string;
  private readonly session: IOrganizationGitSession;

  constructor(input: { readonly sshProgram: string; readonly session: IOrganizationGitSession }) {
    this.sshProgram = input.sshProgram;
    this.session = input.session;
  }

  prepare(input: OrganizationCheckoutInput) {
    return new Discovery({ session: this.session, directory: input.directory }).prepare(input);
  }
}
