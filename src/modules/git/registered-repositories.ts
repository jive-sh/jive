import { getFunctionName, type FunctionArgs, type FunctionReference } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import { JiveServerRefused, JiveServerUnreachable, type JiveServerError } from "@/modules/jive-server/interface";
import { connectorGroups } from "@/modules/jive-server/organization-repository";
import { connectorRepositoryGet as call, registeredRepositoryOwners, type RepositoryFunction } from "@/modules/jive-server/repository-contract";
import { GitHubId } from "@/modules/organizations/repository-read";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import { RepositoryIdentities, repositoryId, type GitConnectionSelection } from "@/modules/organizations/resolve-repositories";
import { GITHUB_HTTPS } from "./github-remote";

// Only the daemon supplies the managed deployment and its member bearer. A checkout cannot name either.
export interface RepositoryRead<F extends FunctionReference<"query" | "action">, A> {
  readonly organization: string;
  readonly kind: F["_type"];
  readonly fn: F;
  readonly args: FunctionArgs<F>;
  readonly schema: e.Schema.Codec<A, unknown>;
}

// Ignore the optional repositories field. Those connection assignments belong to automation.
export const Groups = e.Schema.Struct({
  categories: e.Schema.Array(e.Schema.Struct({
    kind: e.Schema.NonEmptyString,
    connectors: e.Schema.Array(e.Schema.Struct({
      mount: e.Schema.NonEmptyString,
      resourceTypes: e.Schema.Array(e.Schema.NonEmptyString),
      connections: e.Schema.Array(e.Schema.Struct({
        connectionId: e.Schema.NonEmptyString,
        enabled: e.Schema.Array(e.Schema.Struct({ provider: e.Schema.NonEmptyString, resourceType: e.Schema.NonEmptyString })),
      })),
    })),
  })),
});

// Older connectors also use "refused" for timeouts. Never infer a denial from diagnostic text.
const noRefusal = { code: e.Schema.optionalKey(e.Schema.Never), reason: e.Schema.optionalKey(e.Schema.Never) };
export const Repository = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("found"), ...noRefusal, resource: e.Schema.Struct({
    id: e.Schema.String, immutableId: GitHubId, ownerImmutableId: GitHubId,
    organization: e.Schema.String, name: e.Schema.String, url: e.Schema.NonEmptyString,
  }) }),
  e.Schema.Struct({
    status: e.Schema.Literal("missing"), ...noRefusal, resource: e.Schema.optionalKey(e.Schema.Never),
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("refused"), reason: e.Schema.String,
    code: e.Schema.optionalKey(e.Schema.Literal("accessDenied")), resource: e.Schema.optionalKey(e.Schema.Never),
  }),
]);

/** A filter for organizations:registeredRepositoryOwners. Only the server can establish a match. */
export interface RepositoryObservation extends GitHubRepositoryName {
  readonly id: string;
  readonly immutableId: string;
  readonly ownerImmutableId: string;
}

/** The mounted ID is scoped to the organization. No connector profile fields cross this boundary. */
export interface GitHostConnection {
  readonly connectionId: string;
  readonly label: string;
}

/** A candidate still needs its connector's Git author identity and independent signing and transport checks. */
export interface ReadableRepositoryConnection extends GitConnectionSelection, GitHostConnection {
  readonly immutableId: string;
  readonly ownerImmutableId: string;
}

export interface RegisteredRepositoryInventory {
  readonly owners: MemberOrganizations;
  readonly connections: ReadonlyArray<ReadableRepositoryConnection>;
}

function repositoryConnections(groups: typeof Groups.Type): e.Option.Option<GitHostConnection[]> {
  const mounts = new Set<string>();
  const accounts = new Map<string, boolean>();
  const connections: GitHostConnection[] = [];
  for (const category of groups.categories) {
    if (category.kind !== gitHost.kind) continue;
    for (const connector of category.connectors) {
      if (mounts.has(connector.mount)) return e.Option.none();
      mounts.add(connector.mount);
      for (const { connectionId, enabled } of connector.connections) {
        const eligible = enabled.some(({ provider, resourceType }) => provider === gitHost.kind && resourceType === "repository");
        if ((eligible && !connector.resourceTypes.includes("repository")) ||
            !connectionId.startsWith(connector.mount + ":") || !/^[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/.test(connectionId)) return e.Option.none();
        const previous = accounts.get(connectionId);
        if (previous !== undefined && previous !== eligible) return e.Option.none();
        accounts.set(connectionId, eligible);
        if (previous === undefined && eligible) connections.push({ connectionId, label: connectionId });
      }
    }
  }
  return e.Option.some(connections.sort((a, b) => a.connectionId.localeCompare(b.connectionId)));
}

interface InventoryInput {
  readonly repositories: ReadonlyArray<GitHubRepositoryName>;
  /** The current session's organizations:list response, used only to locate candidate reads. */
  readonly directory: MemberOrganizations;
  readonly read: <F extends RepositoryFunction, A>(input: RepositoryRead<F, A>) => EffectGen<A, JiveServerError>;
  /** The same session's one core query, after all connector reads, so membership is checked again. */
  readonly registeredRepositoryOwners: (repositories: Array<RepositoryObservation>) => EffectGen<MemberOrganizations, JiveServerError>;
}

// A Convex transport error can include the remote function's diagnostic text, even before decoding a reply.
const readFailure = (call: string) => (error: JiveServerError) => error._tag === "JiveServerUnreachable"
  ? new JiveServerUnreachable({ call, url: "the repository directory", transportFailure: "TransportError" })
  : new JiveServerRefused({ call, reason: "Jive could not confirm the repository inventory under your current access." });

/**
 * Compatibility read for deployment registrations only. Neither a positive result nor an empty list
 * establishes Git setup ownership. The organization provider needs the complete setup directory.
 */
export function* registeredRepositoryInventory(input: InventoryInput): EffectGen<RegisteredRepositoryInventory, JiveServerError> {
  return yield* readInventory({ ...input, selected: undefined });
}

/** Repeat only the selected read, including the membership check. This still cannot grant Git access. */
export function* recheckRegisteredConnection(input: Omit<InventoryInput, "repositories"> & {
  readonly candidate: ReadableRepositoryConnection;
}): EffectGen<ReadableRepositoryConnection, JiveServerError> {
  const { candidate } = input;
  const current = yield* readInventory({
    ...input, selected: candidate, repositories: [candidate.repository],
  });
  const match = current.connections.find(({ organization, repository, connectionId }) =>
    organization === candidate.organization && connectionId === candidate.connectionId &&
    repositoryId(repository) === repositoryId(candidate.repository));
  if (!match || match.immutableId !== candidate.immutableId || match.ownerImmutableId !== candidate.ownerImmutableId ||
      match.label !== candidate.label) {
    return yield* new JiveServerRefused({ call: getFunctionName(call), reason: "The selected Git host connection or repository has changed." });
  }
  return match;
}

function* readInventory(input: InventoryInput & {
  readonly selected: ReadableRepositoryConnection | undefined;
}): EffectGen<RegisteredRepositoryInventory, JiveServerError> {
  const read = <F extends RepositoryFunction, A>(request: RepositoryRead<F, A>) => e.pipe(
    e.Effect.gen(() => input.read(request)),
    e.Effect.mapError(readFailure(getFunctionName(request.fn))),
  );
  const requested = new Set(input.repositories.map(repositoryId));
  const identities = new RepositoryIdentities();
  const observations = new Map<string, RepositoryObservation>();
  const readable = new Map<string, Map<string, GitHostConnection[]>>();
  const unavailable = () => new JiveServerRefused({
    call: getFunctionName(call), reason: "Jive could not confirm every registered repository through your Git host connections.",
  });
  for (const { name: organization, codeRepositories } of input.directory) {
    const ids = new Set(codeRepositories.map(repositoryId).filter((id) => requested.has(id)));
    if (readable.has(organization)) return yield* unavailable();
    const byRepo = new Map<string, GitHostConnection[]>();
    readable.set(organization, byRepo);
    if (ids.size === 0) continue;
    for (const id of ids) byRepo.set(id, []);
    // The core query can still return other memberships during a recheck. Never open their connectors.
    if (input.selected && organization !== input.selected.organization) continue;
    const groups = yield* read({ organization, kind: "query", fn: connectorGroups, args: {}, schema: Groups });
    const maybeAttached = repositoryConnections(groups);
    if (e.Option.isNone(maybeAttached)) return yield* unavailable();
    const connections = input.selected === undefined ? maybeAttached.value :
      maybeAttached.value.filter(({ connectionId }) => connectionId === input.selected?.connectionId);
    for (const [id, candidates] of byRepo) {
      for (const connection of connections) {
        const answer = yield* read({
          organization, kind: "action", fn: call, schema: Repository,
          args: { connection: connection.connectionId, module: gitHost.resourceTypes.repository.module, function: "get", args: { id } },
        });
        if (answer.status === "missing") continue;
        if (answer.status === "refused") {
          if (answer.code === "accessDenied") continue;
          return yield* unavailable();
        }
        const { organization: owner, name, immutableId, ownerImmutableId } = answer.resource;
        const repository = { owner, name };
        // The old registration query has a single host namespace. Never join another host's numeric IDs.
        if (answer.resource.id !== id || repositoryId(repository) !== id || answer.resource.url.toLowerCase() !== GITHUB_HTTPS + id ||
            !identities.accept({ repository, immutableId, ownerImmutableId })) {
          return yield* unavailable();
        }
        observations.set(id, { id, owner, name, immutableId, ownerImmutableId });
        candidates.push(connection);
      }
    }
  }
  // Only positive reads have immutable IDs. Even an empty batch must pass the live session check.
  const registered = yield* e.pipe(
    e.Effect.gen(() => input.registeredRepositoryOwners([...observations.values()])),
    e.Effect.mapError(readFailure(getFunctionName(registeredRepositoryOwners))),
  );
  const connections: ReadableRepositoryConnection[] = [];
  const confirmed = new Set<string>();
  for (const { name: organization, codeRepositories } of registered) {
    const byRepo = readable.get(organization);
    if (!byRepo || confirmed.has(organization) || !codeRepositories.length) return yield* unavailable();
    confirmed.add(organization);
    for (const repository of codeRepositories) {
      const id = repositoryId(repository);
      const observed = observations.get(id);
      const candidates = byRepo.get(id);
      if (!observed || !candidates) return yield* unavailable();
      byRepo.delete(id);
      const { immutableId, ownerImmutableId } = observed;
      for (const connection of candidates) {
        connections.push({ organization, repository, immutableId, ownerImmutableId, ...connection });
      }
    }
  }
  // A registration lost between reads may indicate a transfer or a membership change, not a sole match.
  for (const byRepo of readable.values()) {
    for (const id of byRepo.keys()) if (observations.has(id)) return yield* unavailable();
  }
  return { owners: registered, connections };
}
