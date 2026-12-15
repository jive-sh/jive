import * as e from "effect";
import * as path from "node:path";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import {
  repositoryChoices, repositoryId, resolveRepositoryOrganizations, sameGitIdentity, validGitIdentity,
  type GitConnectionSelection, type RepositoryConnection, type RepositoryInventory,
} from "@/modules/organizations/resolve-repositories";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { repoOfGitHubRemote } from "./github-remote";
import { jiveHomePaths } from "@/jive-home";
import { OSPlatform } from "jive-abstract-library";
import type { CheckoutRequest } from "./interface";
import { gitConflict, OrganizationConfig } from "./organization-config";

/** Public settings bound by the local credential provider. No private key or token belongs in Git config. */
export interface AuthorizedRepository extends RepositoryConnection {
  readonly signing: { readonly publicKeyFile: string };
  readonly transport: {
    readonly url: string;
    readonly publicKeyFile: string;
  };
}

/** Only the authority can confirm revocation of an existing binding, including both immutable IDs. */
export class RepositoryAccessRevoked extends e.Data.TaggedError("RepositoryAccessRevoked")<{
  readonly binding: AuthorizedRepository;
}> {}

/**
 * Supplied by the local signing integration, never by a repository or a server response. Its SSH executable
 * must offer just the specified public identity. The account-only jive-ssh does not support this contract.
 */
export interface OrganizationGit {
  readonly _tag: "Organization";
  readonly sshProgram: string;
  /** Include nested repositories that will only appear on disk after a clone or submodule checkout. */
  checkoutDependencies(roots: ReadonlyArray<GitHubRepositoryName>): e.Effect.Effect<ReadonlyArray<GitHubRepositoryName>, BadPreconditionsError>;
  /** Return every eligible connection. A partial read, including registration-only evidence, must fail. */
  inventory(input: {
    readonly repositories: ReadonlyArray<GitHubRepositoryName>;
    readonly directory: MemberOrganizations;
  }): e.Effect.Effect<RepositoryInventory, BadPreconditionsError>;
  /** Recheck this exact selection. A failed lookup or a denial of only a new choice cannot revoke an existing binding. */
  authorize(selection: GitConnectionSelection): e.Effect.Effect<AuthorizedRepository, BadPreconditionsError | RepositoryAccessRevoked>;
}

export interface AccountGit {
  readonly _tag: "Account";
}

export type GitAuthority = AccountGit | OrganizationGit;

/** An organization checkout never retries a missing or refused binding with the account key. */
export interface OrganizationAccess {
  readonly _tag: "Organization";
  readonly sshProgram: string;
  readonly bindings: ReadonlyMap<string, AuthorizedRepository>;
  /** Includes registered repositories with no eligible connection. */
  readonly unowned: ReadonlySet<string>;
  readonly skippedDirectories: ReadonlySet<string>;
}
export type CheckoutAccess = AccountGit | OrganizationAccess;

export const accountGit: AccountGit = { _tag: "Account" };

export const validRepository = ({ owner, name }: GitHubRepositoryName) =>
  /^[A-Za-z0-9-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(name) && name !== "." && name !== "..";

const safePath = (file: string) => path.isAbsolute(file) && !/[\0\r\n]/.test(file);

export const prepareOrganizationCheckout = (input: {
  readonly authority: OrganizationGit;
  readonly request: CheckoutRequest;
}) => e.Effect.gen(function* () {
  const { authority, request } = input;
  const os = yield* OSPlatform;
  for (const name of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_SSH_VARIANT", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG"]) {
    if (e.Option.isSome(yield* os.readEnv(name))) return yield* gitConflict(`${name} overrides organization Git settings`);
  }
  const { repositories, existing, fetches } = yield* (yield* modules.git).checkoutInventory(request);
  const bindings = new Map<string, AuthorizedRepository>();
  const skipped = new Set<string>();
  const skippedDirectories = new Set<string>();
  const access = { _tag: "Organization", sshProgram: authority.sshProgram, bindings, unowned: skipped, skippedDirectories } as const;
  const disableRevoked = ({ id, binding }: { readonly id: string; readonly binding?: AuthorizedRepository }) => e.Effect.gen(function* () {
    const confirmed: OrganizationConfig[] = [];
    for (const { location, maybeOrigin } of existing) {
      if (e.Option.isNone(maybeOrigin) || repositoryId(maybeOrigin.value) !== id) continue;
      const config = new OrganizationConfig(os, location);
      yield* config.requireOrigin(maybeOrigin.value);
      if (binding) {
        // Another checkout of the same repository can still use a different, valid connection.
        const installed = yield* e.Effect.result(e.Effect.gen(() => config.verify({ binding, sshProgram: authority.sshProgram }, true)));
        if (e.Result.isFailure(installed)) continue;
      }
      confirmed.push(config);
    }
    for (const config of confirmed) yield* config.disable(authority.sshProgram);
  });
  if (repositories.length === 0) return access;
  if (!repositories.every(validRepository)) {
    return yield* new BadPreconditionsError({ cause: "Invalid GitHub repository name", fix: "Check the GitHub owner and repository name" });
  }
  const client = yield* modules.daemonClient;
  const directory = yield* e.pipe(
    e.Effect.gen(() => client.memberOrganizations()),
    e.Effect.mapError((error) => new BadPreconditionsError(error._tag === "DaemonRefused"
      ? { cause: "Jive could not confirm your organization memberships", fix: "Check your Jive sign-in" }
      : daemonProblem(error))),
  );
  const dependencies = yield* authority.checkoutDependencies(repositories);
  if (!dependencies.every(validRepository)) {
    return yield* new BadPreconditionsError({ cause: "Invalid GitHub dependency", fix: "Check the repository inventory" });
  }
  const batch = [...new Map([...repositories, ...dependencies].map(repo => [repositoryId(repo), repo])).values()];
  const inventory = yield* authority.inventory({ repositories: batch, directory });
  if (inventory.owners.some(owner => !directory.some(member => member.name === owner.name))) {
    return yield* gitConflict("The repository inventory does not match your current Jive memberships");
  }
  const rows = yield* e.Effect.fromResult(repositoryChoices(batch, inventory));
  for (const { repository, options } of rows) {
    if (!options.length) skipped.add(repositoryId(repository));
  }
  const skipLoad = request._tag === "Load" && skipped.has(repositoryId({ owner: request.repo.org, name: request.repo.repo }));
  const selections = yield* resolveRepositoryOrganizations({ rows: skipLoad ? [] : rows, prompt: yield* modules.prompt });
  const accountFile = jiveHomePaths(yield* os.getHomeDirectory()).accountPublicKeyFile;
  for (const [id, selection] of selections) {
    const { gitIdentity, ...candidate } = selection;
    const matches = (binding: GitConnectionSelection) =>
      repositoryId(binding.repository) === id && binding.organization === candidate.organization &&
      binding.connectionId === candidate.connectionId && binding.immutableId === candidate.immutableId &&
      binding.ownerImmutableId === candidate.ownerImmutableId && binding.label === candidate.label &&
      binding.observationId === candidate.observationId;
    const result = yield* e.Effect.result(authority.authorize(candidate));
    if (e.Result.isFailure(result)) {
      if (result.failure._tag !== "RepositoryAccessRevoked") return yield* result.failure;
      const { binding } = result.failure;
      if (!matches(binding) || !sameGitIdentity(binding.gitIdentity, gitIdentity)) {
        return yield* gitConflict("The revocation does not match the selected Git connection");
      }
      yield* disableRevoked({ id, binding });
      return yield* gitConflict("Git access refused");
    }
    const binding = result.success;
    const remote = repoOfGitHubRemote(binding.transport.url);
    if (!matches(binding) || !validGitIdentity(binding.gitIdentity) || !sameGitIdentity(binding.gitIdentity, gitIdentity) ||
        !e.Option.exists(remote, (repo) => repositoryId({ owner: repo.org, name: repo.repo }) === id) ||
        !/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(binding.transport.url) ||
        !safePath(authority.sshProgram) || !safePath(binding.signing.publicKeyFile) || !safePath(binding.transport.publicKeyFile) ||
        new Set([accountFile, binding.signing.publicKeyFile, binding.transport.publicKeyFile].map((file) => path.resolve(file))).size !== 3) {
      return yield* new BadPreconditionsError({
        cause: `The Git settings returned for ${id} do not match its authorization from ${selection.organization}`,
        fix: "Check the organization's Git credentials and repository registration",
      });
    }
    bindings.set(id, binding);
  }
  for (const { directory, repository } of fetches) {
    const binding = bindings.get(repositoryId(repository));
    if (binding) yield* new OrganizationConfig(os, { directory }).checkDestination(binding.transport.url);
  }
  for (const { location, maybeOrigin } of existing) {
    if (e.Option.isNone(maybeOrigin)) continue;
    const id = repositoryId(maybeOrigin.value);
    if (skipped.has(id)) skippedDirectories.add(location.directory);
    const binding = bindings.get(id);
    if (binding) yield* new OrganizationConfig(os, location).verify({ binding, sshProgram: authority.sshProgram });
  }
  for (const id of skipped) {
    // A live empty membership list rules out every organization grant. A missing registration cannot.
    if (directory.length === 0) yield* disableRevoked({ id });
    yield* e.Effect.logWarning(`Skipping Git setup and fetch for ${id}. No eligible Git host connection matched a repository registration in your Jive organizations.`);
  }
  return access;
});
