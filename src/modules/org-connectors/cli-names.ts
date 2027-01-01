import * as e from "effect";
import type { DiscoveredCatalog, DiscoveredConnector, RequestedResource, SerializedResourceType } from "@/modules/jive-server/organization-connectors";

export const STANDARD_CRUD_ACTIONS = ["create", "get", "list", "remove", "update"] as const;

interface CliName {
  readonly wire: string;
  readonly cli: string;
}

/** During rollout, two connectors can describe the same wire key, only one with a generated spelling. */
function choices(names: ReadonlyArray<CliName>): ReadonlyArray<CliName> {
  const byWire = new Map<string, CliName>();
  for (const name of names) {
    if (name.cli !== name.wire || !byWire.has(name.wire)) byWire.set(name.wire, name);
  }
  return [...byWire.values()];
}

function matches({ wire, cli }: CliName, typed: string): boolean {
  return wire === typed || cli === typed;
}

function candidates(names: ReadonlyArray<CliName>): ReadonlyArray<string> {
  return choices(names)
    .filter(({ cli }) => choices(names.filter((name) => matches(name, cli))).length === 1)
    .map(({ cli }) => cli)
    .sort();
}

export function resourceName(type: SerializedResourceType): string {
  return e.Option.match(e.Option.fromUndefinedOr(type.cli), { onNone: () => type.name, onSome: ({ name }) => name });
}

type Catalog = Pick<DiscoveredCatalog, "connectors">;

function resources({ connectors }: Catalog) {
  return connectors.flatMap((connector) =>
    connector.providers.flatMap(({ provider, resourceTypes }) =>
      resourceTypes.map((type) => ({ connector, provider, type, wire: type.name, cli: resourceName(type) })),
    ),
  );
}

export function availableTargetsInCatalog(catalog: Catalog): ReadonlyArray<string> {
  return candidates(resources(catalog).map(({ provider, wire, cli }) => ({ wire: `${provider}.${wire}`, cli: `${provider}.${cli}` })));
}

export function resolveResource(input: {
  readonly catalog: DiscoveredCatalog | DiscoveredConnector;
  readonly provider: string;
  readonly resource: string;
}): e.Result.Result<CliName, string> {
  const { catalog, provider, resource } = input;
  const scope = "connectors" in catalog ? catalog : { connectors: [catalog] };
  const entries = resources(scope).filter((entry) => entry.provider === provider && matches(entry, resource));
  const found = choices(entries);
  if (found.length > 1 || new Set(entries.map(({ connector }) => connector)).size !== entries.length) {
    return e.Result.fail(`ambiguous resource on ${provider}. Ask the connector owner to resolve the conflicting names.`);
  }
  const maybeMatch = e.Array.head(found);
  if (e.Option.isSome(maybeMatch)) return e.Result.succeed(maybeMatch.value);
  const available = availableTargetsInCatalog(scope);
  const hint = available.length > 0 ? `; available targets: ${available.join(", ")}` : "";
  const subject = "connectors" in catalog ? `no connector on ${catalog.organization} provides` : `${catalog.connector} does not provide`;
  return e.Result.fail(`${subject} ${provider}.${resource}${hint}`);
}

export function resolveRequestedResources(input: {
  readonly maybeConnector: e.Option.Option<DiscoveredConnector>;
  readonly requested: ReadonlyArray<RequestedResource>;
}): e.Result.Result<ReadonlyArray<RequestedResource>, string> {
  const requested: Array<RequestedResource> = [];
  const seen = new Set<string>();
  for (const { provider, resourceType } of input.requested) {
    let name: CliName = { wire: resourceType, cli: resourceType };
    // Auto-install and older connectors without a schema can only forward exact names.
    if (e.Option.isSome(input.maybeConnector) && input.maybeConnector.value.schemaAvailable) {
      const connector = input.maybeConnector.value;
      const resolved = resolveResource({ catalog: connector, provider, resource: resourceType });
      if (e.Result.isFailure(resolved)) return e.Result.fail(resolved.failure);
      name = resolved.success;
    }
    const key = `${provider}.${name.wire}`;
    if (seen.has(key)) return e.Result.fail(`${provider}.${name.cli} was passed more than once. Request it only once.`);
    seen.add(key);
    requested.push({ provider, resourceType: name.wire });
  }
  return e.Result.succeed(requested);
}

export function actionMetadata(type: SerializedResourceType, wire: string) {
  return e.Option.flatMap(e.Option.fromUndefinedOr(type.cli), ({ actions }) => e.Record.get(actions, wire));
}

// A name alone never enables an operation that the connector did not declare.
function actions(type: SerializedResourceType): ReadonlyArray<CliName> {
  const declared = [...STANDARD_CRUD_ACTIONS, ...type.operations.map(({ name }) => name)];
  return declared
    .map((wire) => ({
      wire,
      cli: e.Option.match(actionMetadata(type, wire), { onNone: () => wire, onSome: ({ name }) => name }),
    }))
    .filter(({ wire, cli }) => wire !== "setup" && cli !== "setup");
}

export function availableActions(types: ReadonlyArray<SerializedResourceType>): ReadonlyArray<string> {
  return candidates(types.flatMap(actions));
}

export function resolveAction(type: SerializedResourceType, typed: string): e.Result.Result<CliName, string> {
  const names = actions(type);
  const found = names.filter((name) => matches(name, typed));
  if (found.length > 1) return e.Result.fail(`ambiguous action on ${resourceName(type)}. Ask the connector owner to resolve the conflicting names.`);
  return e.Result.fromOption(
    e.Array.head(found),
    () => `unknown action "${typed}" for ${resourceName(type)}; available actions: ${candidates(names).join(", ")}`,
  );
}

export function actionLabel(input: {
  readonly catalog: DiscoveredCatalog;
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
}): string {
  const { provider, resource, action } = input;
  const entries = resources(input.catalog).filter((entry) => entry.provider === provider && matches(entry, resource));
  const target = choices(entries);
  const operation = choices(entries.flatMap(({ type }) => actions(type)).filter((name) => matches(name, action)));
  if (target.length > 1 || operation.length > 1) return "action";
  const display = e.Option.match(e.Array.head(target), { onNone: () => resource, onSome: ({ cli }) => cli });
  const verb = e.Option.match(e.Array.head(operation), { onNone: () => action, onSome: ({ cli }) => cli });
  return `${provider}.${display} ${verb}`;
}
