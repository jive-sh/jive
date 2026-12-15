import type { BoundResource } from "@jive-sh/workflow-platform";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { isSafeId, type ProviderDefinition, type ResourceTypeDefinition } from "jive-abstract-connector";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { objectStore } from "jive-abstract-resource-provider-object-store";
import { staticSiteHost } from "jive-abstract-resource-provider-static-site-host";
import { Groups } from "@/modules/git/registered-repositories";
import { MemberOrganizationName } from "./repository";
import type { ResourceCall, ResourceResult } from "./resource-protocol";
import { GitHubId, RepositoryRead, type ObservedConnection } from "./repository-read";
import { repositoryId } from "./resolve-repositories";
import { ProviderName, ResourceName, validResourceFunction, type ResourceTarget } from "./resource-input";

export const installedResourceProviders: ReadonlyArray<ProviderDefinition> = [gitHost, objectStore, staticSiteHost];

const NamedResource = e.Schema.Struct({
  name: ResourceName,
  provider: ProviderName,
  type: e.Schema.NonEmptyString,
  connection: e.Schema.NonEmptyString,
  instance: e.Schema.NonEmptyString,
  repository: e.Schema.optionalKey(e.Schema.Struct({ immutableId: GitHubId, ownerImmutableId: GitHubId })),
});
type NamedResource = typeof NamedResource.Type;
export const ResourceIndex = e.Schema.Struct({
  organization: MemberOrganizationName,
  bindings: e.Schema.Array(NamedResource),
  groups: Groups,
});
export type ResourceIndex = typeof ResourceIndex.Type;

/**
 * Proposal for an in-process member view. Provider code comes from trusted packages. Each index must be
 * the organization's current member projection, including only explicitly published bindings. A workflow
 * binding, its grants, CI account assignments and required-resource choices confer no access here.
 */
export interface IResourceDirectory {
  /** Discovery only. Execution must always recheck the exact mounted action and current authorization. */
  supports?(input: { readonly name: string; readonly command: "GetRepository" | ResourceCall["_tag"] }): EffectGen<boolean>;
  /** Consume the daemon selection once. A denied or lost answer cannot be retried with another account. */
  call?(input: { readonly organization: string; readonly request: ResourceCall }): EffectGen<ResourceResult, "refused" | "unavailable" | "unsupported">;
  readonly providers: ReadonlyArray<ProviderDefinition>;
  index(organization: string): EffectGen<ResourceIndex, "refused" | "unavailable" | "unsupported">;
  /** A session-bound daemon observation for this exact name, never a persisted observation or a new grant. */
  observedRepository(target: ResourceTarget & { readonly organization: string }): EffectGen<ObservedConnection, "refused" | "unavailable" | "unsupported">;
  /** A declared repository can belong to multiple organizations. Recheck through its own named binding. */
  recheckRepository?(input: {
    readonly target: ResourceTarget & { readonly organization: string };
    readonly candidate: ObservedConnection;
  }): EffectGen<void, "refused" | "unavailable" | "unsupported">;
}

export interface ResolvedResource {
  readonly binding: NamedResource & BoundResource;
  readonly type: ResourceTypeDefinition;
}

const decode = e.Schema.decodeUnknownOption(ResourceIndex, { onExcessProperty: "error" });

export function resourceDirectory({ organization, index, providers }: {
  readonly organization: string;
  readonly index: ResourceIndex;
  readonly providers: ReadonlyArray<ProviderDefinition>;
}): e.Option.Option<ReadonlyMap<string, ResolvedResource>> {
  const maybeIndex = decode(index);
  if (e.Option.isNone(maybeIndex) || maybeIndex.value.organization !== organization) return e.Option.none();
  const { bindings, groups } = maybeIndex.value;
  const seen = new Set<string>();
  const resources = new Map<string, ResolvedResource>();
  for (const binding of bindings) {
    const word = binding.provider + "." + binding.name;
    if (seen.has(word)) return e.Option.none();
    seen.add(word);
    const matches = providers.filter((provider) => provider.kind === binding.provider);
    const [provider] = matches;
    if (!provider || matches.length !== 1 || !Object.hasOwn(provider.resourceTypes, binding.type)) continue;
    const type: ResourceTypeDefinition | undefined = provider.resourceTypes[binding.type];
    if (!type || !validResourceFunction(type.module) || type.module === "connection" || type.module === "deviceSignIn") continue;
    if (Object.values(provider.resourceTypes).filter((other) => other.module === type.module).length !== 1) continue;
    const repository = binding.provider === gitHost.kind && binding.type === "repository";
    if (repository !== (binding.repository !== undefined)) continue;
    if (repository && (type.module !== gitHost.resourceTypes.repository.module ||
        type.requires.get !== gitHost.resourceTypes.repository.requires.get)) continue;
    const parsed = type.id.parse(binding.instance);
    if (!parsed || parsed.id !== binding.instance || !isSafeId(parsed)) continue;

    // An enabled type on a different account cannot repair a missing or disabled binding.
    const connectors = groups.categories.filter(({ kind }) => kind === binding.provider)
      .flatMap(({ connectors }) => connectors).filter(({ mount }) => binding.connection.startsWith(mount + ":"));
    const [connector] = connectors;
    if (!connector || connectors.length !== 1 || !connector.resourceTypes.includes(binding.type) ||
        !/^[^:\s\p{Cc}\p{Cf}]+:[^:\s\p{Cc}\p{Cf}]+$/u.test(binding.connection)) continue;
    const accounts = connector.connections.filter(({ connectionId }) => connectionId === binding.connection);
    if (accounts.length !== 1 || accounts[0]?.enabled.filter(({ provider, resourceType }) =>
      provider === binding.provider && resourceType === binding.type).length !== 1) continue;
    resources.set(word, { binding, type });
  }
  return e.Option.some(resources);
}

const decodeRead = e.Schema.decodeUnknownOption(RepositoryRead, { onExcessProperty: "error" });

/** The only existing per-connection CLI read rechecks a registered Git repository and its owner. */
export function boundRepositoryRead({ organization, binding, observation }: {
  readonly organization: string;
  readonly binding: NamedResource;
  readonly observation: unknown;
}) {
  const maybeRead = decodeRead({ _tag: "Recheck", candidate: observation });
  if (e.Option.isNone(maybeRead) || maybeRead.value._tag !== "Recheck" || !binding.repository) return e.Option.none();
  const { candidate } = maybeRead.value;
  if (candidate.organization !== organization || candidate.connectionId !== binding.connection ||
      repositoryId(candidate.repository) !== binding.instance ||
      candidate.immutableId !== binding.repository.immutableId || candidate.ownerImmutableId !== binding.repository.ownerImmutableId) {
    return e.Option.none();
  }
  return e.Option.some(maybeRead.value);
}
