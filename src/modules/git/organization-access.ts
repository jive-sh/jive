import * as e from "effect";
import * as path from "node:path";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { DeclaredGit } from "@/modules/jive-server/declared-git-client";
import type { OrganizationCheckout, OrganizationGit } from "./organization-provider";
export type { OrganizationGit } from "./organization-provider";
import {
  repositoryChoices, repositoryId, resolveRepositoryOrganizations, sameGitIdentity, validGitIdentity,
  type RepositoryConnection,
} from "@/modules/organizations/resolve-repositories";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { canonicalOrganizationPublicKey, validateOrganizationKeys, type OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { currentOrganizationKey } from "@/modules/ssh-wrappers/organization-key";
import { organizationPublicKeyFile } from "@/jive-home";
import { repoOfGitHubRemote } from "./github-remote";
import { OSPlatform } from "jive-abstract-library";
import { MAX_SUBMODULE_DEPTH, type CheckoutRequest } from "./interface";
import { gitConflict, OrganizationConfig, repositoryContext, validRepositoryContext } from "./organization-config";

/** Proposed local integration. Only the live authority supplies stable IDs and the organization's public key. */
export interface RepositoryBinding extends RepositoryConnection {
  readonly accountId: string;
  readonly organizationId: string;
  readonly transport: { readonly url: string };
}

export interface AuthorizedRepository extends RepositoryBinding {
  readonly publicKey: string;
}

export interface ConfiguredRepository extends RepositoryBinding {
  readonly publicKeyFile: string;
}

/** Only the authority can confirm revocation of an existing binding, including both immutable IDs. */
export class RepositoryAccessRevoked extends e.Data.TaggedError("RepositoryAccessRevoked")<{
  readonly binding: RepositoryBinding;
}> {}


export interface AccountGit {
  readonly _tag: "Account";
}

export type GitAuthority = AccountGit | OrganizationGit | DeclaredGit;

/** An organization checkout never retries a missing or refused binding with the account key. */
export interface OrganizationAccess {
  readonly _tag: "Organization";
  readonly sshProgram: string;
  readonly bindings: ReadonlyMap<string, ConfiguredRepository>;
  readonly maybeCheckout: e.Option.Option<OrganizationCheckout>;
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
  readonly authority: OrganizationGit | DeclaredGit;
  readonly request: CheckoutRequest;
}) => e.Effect.gen(function* () {
  const { authority, request } = input;
  const os = yield* OSPlatform;
  for (const name of ["GIT_SSH_COMMAND", "GIT_SSH", "GIT_SSH_VARIANT", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_CONFIG"]) {
    if (e.Option.isSome(yield* os.readEnv(name))) return yield* gitConflict(`${name} overrides organization Git settings`);
  }
  const { repositories, existing, fetches } = yield* (yield* modules.git).checkoutInventory(request);
  const bindings = new Map<string, ConfiguredRepository>();
  const skipped = new Set<string>();
  const skippedDirectories = new Set<string>();
  const access = { _tag: "Organization", sshProgram: authority.sshProgram, bindings, unowned: skipped, skippedDirectories } as const;
  const disableRevoked = ({ id, binding }: { readonly id: string; readonly binding?: ConfiguredRepository }) => e.Effect.gen(function* () {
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
    for (const config of confirmed) {
      yield* checkout.current();
      yield* config.disable({ sshProgram: authority.sshProgram, accountId: checkout.accountId });
    }
  });
  if (repositories.length === 0) return { ...access, maybeCheckout: e.Option.none<OrganizationCheckout>() };
  if (!repositories.every(validRepository)) {
    return yield* new BadPreconditionsError({ cause: "Invalid GitHub repository name", fix: "Check the GitHub owner and repository name" });
  }
  const client = yield* modules.daemonClient;
  const maybeSetup = "open" in authority ? yield* authority.open(client) : e.Option.some({
    provider: authority,
    directory: yield* e.pipe(
      e.Effect.gen(() => client.memberOrganizations()),
      e.Effect.mapError((error) => new BadPreconditionsError(error._tag === "DaemonRefused"
        ? { cause: "Jive could not confirm your organization memberships", fix: "Check your Jive sign-in" }
        : daemonProblem(error))),
    ),
  });
  const warn = (id: string) => e.Effect.logWarning(`Skipping Git setup and fetch for ${id}. No eligible Git host connection matched a repository declared by your Jive organizations.`);
  if (e.Option.isNone(maybeSetup)) {
    // No membership means no issuer-proven account ID. Skip every target without touching another login's config.
    for (const repository of repositories) skipped.add(repositoryId(repository));
    for (const { location, maybeOrigin } of existing) {
      if (e.Option.exists(maybeOrigin, repo => skipped.has(repositoryId(repo)))) skippedDirectories.add(location.directory);
    }
    for (const id of skipped) yield* warn(id);
    return { ...access, maybeCheckout: e.Option.none<OrganizationCheckout>() };
  }
  const { provider, directory } = maybeSetup.value;
  const checkout = yield* provider.prepare({ repositories, directory, fetches, maxDepth: MAX_SUBMODULE_DEPTH });
  const { repositories: batch, inventory } = checkout;
  if (inventory.owners.some(owner => !directory.some(member => member.name === owner.name))) {
    return yield* gitConflict("The repository inventory does not match your current Jive memberships");
  }
  const rows = yield* e.Effect.fromResult(repositoryChoices(batch, inventory));
  for (const { repository, options } of rows) {
    if (!options.length) skipped.add(repositoryId(repository));
  }
  const skipLoad = request._tag === "Load" && skipped.has(repositoryId({ owner: request.repo.org, name: request.repo.repo }));
  const selections = yield* resolveRepositoryOrganizations({ rows: skipLoad ? [] : rows, prompt: yield* modules.prompt });
  const homeDirectory = yield* os.getHomeDirectory();
  const organizations = new Map<string, OrganizationPublicKey>();
  for (const [id, selection] of selections) {
    const { gitIdentity, ...candidate } = selection;
    const organization = candidate.organization;
    const maybeFile = organizationPublicKeyFile({ homeDirectory, organization });
    if (e.Option.isNone(maybeFile) ||
        directory.some(member => member.name !== organization && member.name.toLowerCase() === organization.toLowerCase())) {
      return yield* gitConflict("The selected organization has no unambiguous SSH public key filename");
    }
    const matches = (binding: RepositoryBinding) =>
      binding.accountId === checkout.accountId && validRepositoryContext(repositoryContext(binding)) &&
      repositoryId(binding.repository) === id && binding.organization === candidate.organization &&
      binding.connectionId === candidate.connectionId && binding.immutableId === candidate.immutableId &&
      binding.ownerImmutableId === candidate.ownerImmutableId && binding.label === candidate.label &&
      binding.observationId === candidate.observationId;
    const result = yield* e.Effect.result(e.Effect.gen(() => checkout.authorize(candidate)));
    if (e.Result.isFailure(result)) {
      if (result.failure._tag !== "RepositoryAccessRevoked") return yield* result.failure;
      const { binding } = result.failure;
      if (!matches(binding) || !sameGitIdentity(binding.gitIdentity, gitIdentity)) {
        return yield* gitConflict("The revocation does not match the selected Git connection");
      }
      yield* disableRevoked({ id, binding: { ...binding, publicKeyFile: maybeFile.value } });
      return yield* gitConflict("Git access refused");
    }
    const { publicKey, ...binding } = result.success;
    const previous = organizations.get(organization);
    const canonical = canonicalOrganizationPublicKey(publicKey);
    const remote = repoOfGitHubRemote(binding.transport.url);
    if (!matches(binding) || !validGitIdentity(binding.gitIdentity) || !sameGitIdentity(binding.gitIdentity, gitIdentity) ||
        !e.Option.exists(remote, (repo) => repositoryId({ owner: repo.org, name: repo.repo }) === id) ||
        !safePath(authority.sshProgram) || e.Option.isNone(canonical) ||
        (previous && (previous.organizationId !== binding.organizationId || previous.publicKey !== canonical.value))) {
      return yield* new BadPreconditionsError({
        cause: `The Git settings returned for ${id} do not match its authorization from ${selection.organization}`,
        fix: "Check the organization's Git credentials and repository registration",
      });
    }
    const maybeCurrent = yield* currentOrganizationKey({ homeDirectory, organization, publicKey });
    if (e.Option.isNone(maybeCurrent)) return yield* gitConflict("Cannot confirm the organization's current SSH public key");
    organizations.set(organization, { organization, organizationId: binding.organizationId, publicKey: canonical.value });
    bindings.set(id, { ...binding, publicKeyFile: maybeCurrent.value });
  }
  if (e.Option.isNone(validateOrganizationKeys([...organizations.values()]))) {
    return yield* gitConflict("The selected organizations have conflicting SSH identities");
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
  yield* checkout.current();
  for (const id of skipped) {
    // A live empty membership list rules out every organization grant. A missing registration cannot.
    if (directory.length === 0) yield* disableRevoked({ id });
    yield* warn(id);
  }
  return { ...access, maybeCheckout: e.Option.some(checkout) };
});
