import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import type { IPrompt } from "@/modules/prompt/interface";
import type { MemberOrganizations } from "./repository";
import { GitHubId, RepositoryOwners, RepositoryRead, type ObservedConnection } from "./repository-read";

/** The authority rechecks the exact observation. The CLI never writes the organization's CI connection. */
export interface GitConnectionSelection extends Omit<ObservedConnection, "observationId"> {
  /** The daemon requires this same observation for its recheck. Local authorities need no socket ID. */
  readonly observationId?: string;
}

export interface RepositoryConnection extends GitConnectionSelection {
  readonly gitIdentity: GitIdentity;
}

/** Confirmed ownership under the current membership is independent of who can access each repository. */
export interface RepositoryInventory {
  readonly owners: MemberOrganizations;
  readonly connections: ReadonlyArray<RepositoryConnection>;
}

interface RepositoryChoices {
  readonly repository: GitHubRepositoryName;
  readonly options: ReadonlyArray<RepositoryConnection>;
}

export const repositoryId = ({ owner, name }: GitHubRepositoryName) => `${owner}/${name}`.toLowerCase();

const printable = (value: string) => typeof value === "string" && value.trim() === value && value.length > 0 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const validId = e.Schema.is(GitHubId);
const validOwners = e.Schema.is(RepositoryOwners);
const validRead = e.Schema.is(RepositoryRead);

export function validGitIdentity(identity: GitIdentity) {
  return identity != null && printable(identity.name) && printable(identity.email) && /^[^@]+@[^@]+$/.test(identity.email) &&
    e.Result.isSuccess(parseGitIdentity(identity));
}

export function sameGitIdentity(left: GitIdentity, right: GitIdentity) {
  return left.name === right.name && left.email === right.email;
}

/** A rename, transfer or name reuse during discovery invalidates the entire batch. */
export class RepositoryIdentities {
  private readonly names = new Map<string, string>();
  private readonly ids = new Map<string, string>();

  private record({ name, id }: { readonly name: string; readonly id: string }) {
    if ((this.names.has(id) && this.names.get(id) !== name) || (this.ids.has(name) && this.ids.get(name) !== id)) return false;
    this.names.set(id, name);
    this.ids.set(name, id);
    return true;
  }

  accept({ repository, immutableId, ownerImmutableId }: Pick<GitConnectionSelection, "repository" | "immutableId" | "ownerImmutableId">) {
    return validId(immutableId) && validId(ownerImmutableId) &&
      this.record({ name: repository.owner.toLowerCase(), id: "owner:" + ownerImmutableId }) &&
      this.record({ name: repositoryId(repository), id: "repository:" + immutableId });
  }
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Invalid evidence is never an empty row. Validate the entire batch before any prompt, warning or cleanup. */
export function repositoryChoices(repositories: ReadonlyArray<GitHubRepositoryName>, inventory: RepositoryInventory):
  e.Result.Result<ReadonlyArray<RepositoryChoices>, BadPreconditionsError> {
  const invalid = () => e.Result.fail(new BadPreconditionsError({
    cause: "The Git host connections do not match the repository inventory",
    fix: "Check the repository registrations, Git host connections and author identities, then try again",
  }));
  const distinct = new Map<string, GitHubRepositoryName>();
  for (const repository of repositories) {
    const id = repositoryId(repository);
    if (!distinct.has(id)) distinct.set(id, repository);
  }
  if (!validOwners(inventory.owners)) return invalid();
  const owners = new Map<string, Set<string>>();
  for (const { name, codeRepositories } of inventory.owners) {
    if (!printable(name)) return invalid();
    for (const repository of codeRepositories) {
      const id = repositoryId(repository);
      const names = owners.get(id) ?? new Set<string>();
      names.add(name);
      owners.set(id, names);
    }
  }
  const identities = new RepositoryIdentities();
  const accounts = new Map<string, RepositoryConnection>();
  const options = new Map<string, Map<string, RepositoryConnection>>();
  const observations = new Set<string>();
  for (const connection of inventory.connections) {
    const id = repositoryId(connection.repository);
    const { organization, connectionId, label, gitIdentity, immutableId, ownerImmutableId, observationId } = connection;
    if (!owners.get(id)?.has(organization) || !printable(connectionId) || !printable(label) ||
        !validGitIdentity(gitIdentity) || !identities.accept(connection)) return invalid();
    if ("observationId" in connection && !validRead({ _tag: "Recheck", candidate: connection })) return invalid();
    const key = JSON.stringify([organization, connectionId]);
    const previous = accounts.get(key);
    if (previous && (previous.label !== label || !sameGitIdentity(previous.gitIdentity, gitIdentity))) return invalid();
    accounts.set(key, connection);
    const repository = distinct.get(id);
    if (!repository) continue;
    const row = options.get(id) ?? new Map<string, RepositoryConnection>();
    const duplicate = row.get(key);
    if (duplicate) {
      if (duplicate.observationId !== observationId) return invalid();
      continue;
    }
    if (observationId !== undefined) {
      if (observations.has(observationId)) return invalid();
      observations.add(observationId);
    }
    row.set(key, {
      repository, organization, connectionId, label, immutableId, ownerImmutableId, gitIdentity,
      ...(observationId === undefined ? {} : { observationId }),
    });
    options.set(id, row);
  }
  return e.Result.succeed([...distinct].map(([id, repository]) => ({
    repository, options: [...(options.get(id)?.values() ?? [])].sort((a, b) =>
      compare(a.organization, b.organization) || compare(a.connectionId, b.connectionId)),
  })));
}

/** Resolve the whole batch before requesting any keys. Skipped rows have no entry in the result. */
export const resolveRepositoryOrganizations = ({ rows, prompt }: {
  readonly rows: ReadonlyArray<RepositoryChoices>;
  readonly prompt: Pick<IPrompt, "ask">;
}) =>
  e.Effect.gen(function* () {
    const selected = new Map<string, RepositoryConnection>();
    const ambiguous: Array<RepositoryChoices> = [];
    for (const { repository, options } of rows) {
      const id = repositoryId(repository);
      if (!options.length) continue;
      if (options.length === 1) {
        selected.set(id, options[0]!);
      } else {
        ambiguous.push({ repository, options });
      }
    }
    if (ambiguous.length === 0) return selected;

    const questions = ambiguous.map(({ repository, options }) =>
      `  ${repository.owner}/${repository.name}    ${options.map(({ organization, connectionId, label, gitIdentity }, index) =>
        `${index + 1}. ${organization} / ${label === connectionId ? label : label + " [" + connectionId + "]"} (${gitIdentity.name} <${gitIdentity.email}>)`).join("    ")}`);
    const question = [
      "Choose a Jive organization and Git host connection for each repository.",
      ...questions,
      "Enter one number per row in order, separated by spaces:",
    ].join("\n");
    const invalid = (cause: string) => new BadPreconditionsError({
      cause,
      fix: "Run the command in a terminal and choose one of the listed connections for each row",
    });
    const answer = yield* e.pipe(
      e.Effect.gen(() => prompt.ask(question)),
      e.Effect.mapError(() => invalid(`A terminal is required to choose Git host connections for ${ambiguous.map(({ repository }) => repositoryId(repository)).join(", ")}`)),
    );
    const choices = answer.trim().split(/\s+/);
    if (choices.length !== ambiguous.length) return yield* invalid(`Expected ${ambiguous.length} connection choices`);
    for (const [index, { repository, options }] of ambiguous.entries()) {
      const value = choices[index]!;
      const option = options[Number(value) - 1];
      if (!/^[1-9][0-9]*$/.test(value) || option === undefined) {
        return yield* invalid(`No valid connection was selected for ${repository.owner}/${repository.name}`);
      }
      selected.set(repositoryId(repository), option);
    }
    return selected;
  });
