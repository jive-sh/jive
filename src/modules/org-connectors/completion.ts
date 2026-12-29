import * as e from "effect";
import { WordReader, readFlagWord } from "@/command-words";
import { discoveredConnectOptionsOf, type DiscoveredCatalog, type DiscoveredConnector } from "@/modules/jive-server/organization-connectors";
import {
  actionInputSchemaOf,
  availableTargetsInCatalog,
  findDiscoveredConnector,
  isValidatorJson,
  parseResourceTarget,
  resourceTypeOf,
  SERVER_RESERVED_FIELDS,
  STANDARD_CRUD_ACTIONS,
  takeFlagValue,
  type ActionInputSchema,
} from "./schema-args";

/**
 * Dynamic Tab completion candidates for `jive org <organization> on | connect | disconnect`. Pure: the caller
 * fetches the live `DiscoveredCatalog` from the organization's server.
 */

export function completeOnWords(input: {
  readonly catalog: DiscoveredCatalog;
  readonly typed: ReadonlyArray<string>;
  readonly current: string;
}): ReadonlyArray<string> {
  const { catalog } = input;
  const words = new WordReader(input.typed);

  // Position 0: `<resource-provider>.<resource>`
  const maybeTarget = words.take();
  if (e.Option.isNone(maybeTarget)) {
    return availableTargetsInCatalog(catalog);
  }

  const parsedTarget = parseResourceTarget(maybeTarget.value);
  if (e.Result.isFailure(parsedTarget)) return [];
  const { provider, resource } = parsedTarget.success;

  // Position 1: `<action>` (CRUD + declared operations)
  const maybeAction = words.take();
  if (e.Option.isNone(maybeAction)) {
    const resourceTypes = e.Array.getSomes(catalog.connectors.map((connector) => resourceTypeOf(connector, provider, resource)));
    if (resourceTypes.length === 0) return [];
    return [...new Set([...STANDARD_CRUD_ACTIONS, ...resourceTypes.flatMap(({ operations }) => operations.map(({ name }) => name))])].sort();
  }

  // Track flags already given, and find `--connector` value if already chosen so schema lookup uses that connector.
  const givenFlags = new Set<string>();
  let maybeExplicitConnector = e.Option.none<string>();
  // The flag whose value is being typed: the last word, when it is a flag given without a value.
  let maybePendingFlag = e.Option.none<string>();

  for (const word of words.remaining()) {
    if (!word.startsWith("--")) continue;
    const flag = readFlagWord(word);
    givenFlags.add(flag.name);
    if (e.Option.isNone(flag.maybeInlineValue) && e.Option.isNone(words.peek())) maybePendingFlag = e.Option.some(flag.name);
    const maybeValue = takeFlagValue(words, flag);
    if (flag.name === "connector" && e.Option.isSome(maybeValue)) maybeExplicitConnector = maybeValue;
  }

  // Completing the value of `--connector`: filter strictly to active connections implementing `<resource-provider>`.
  if (e.Option.contains(maybePendingFlag, "connector")) {
    const candidates = new Set<string>();
    for (const connector of catalog.connectors) {
      if (!connector.providers.some((entry) => entry.provider === provider)) continue;
      for (const conn of connector.connections) candidates.add(conn.ref);
    }
    return [...candidates].sort();
  }

  if (e.Option.contains(maybePendingFlag, "workflow")) {
    const workflows = new Set<string>();
    for (const binding of catalog.bindings) {
      if (binding.scopeKind === "workflow" && binding.provider === provider) workflows.add(binding.scopeId);
    }
    return [...workflows].sort();
  }

  if (e.Option.contains(maybePendingFlag, "input")) {
    return ["-"];
  }

  // Find resource schema for completing dynamic field names and field values.
  const maybeActionSchema = e.pipe(
    connectorForCompletion({ catalog, provider, resource, maybeExplicitConnector }),
    e.Option.flatMap((connector) => resourceTypeOf(connector, provider, resource)),
    e.Option.flatMap((resourceType) => e.Result.getSuccess(actionInputSchemaOf(resourceType, maybeAction.value))),
  );

  if (e.Option.isSome(maybePendingFlag)) {
    const name = maybePendingFlag.value;
    return e.pipe(
      maybeActionSchema,
      e.Option.flatMap((schema) => fieldValidatorForCompletion(schema, name)),
      e.Option.match({ onNone: () => [], onSome: valueCandidatesForValidator }),
    );
  }

  // Completing flag names (`--<field>`, `--connector`, `--workflow`, `--input`).
  const candidates = new Set<string>();
  if (!givenFlags.has("connector")) candidates.add("--connector");
  if (!givenFlags.has("workflow")) candidates.add("--workflow");
  if (!givenFlags.has("input")) candidates.add("--input");

  if (e.Option.isSome(maybeActionSchema)) {
    const schema = maybeActionSchema.value;
    if (schema.mode === "wrapped" && schema.hasId && !givenFlags.has("id")) {
      candidates.add("--id");
    }
    for (const fieldName of Object.keys(schema.fields)) {
      if (SERVER_RESERVED_FIELDS.has(fieldName)) continue;
      if (!givenFlags.has(fieldName)) candidates.add(`--${fieldName}`);
    }
  }
  return [...candidates].sort();
}

/** The connector named, or else the provider's default, a connected one or any that provides the resource, in that order. */
function connectorForCompletion(input: {
  readonly catalog: DiscoveredCatalog;
  readonly provider: string;
  readonly resource: string;
  readonly maybeExplicitConnector: e.Option.Option<string>;
}): e.Option.Option<DiscoveredConnector> {
  const {
    catalog: { connectors, defaults },
    provider,
    resource,
    maybeExplicitConnector,
  } = input;
  const provides = (connector: DiscoveredConnector) => e.Option.isSome(resourceTypeOf(connector, provider, resource));
  return e.pipe(
    maybeExplicitConnector,
    e.Option.flatMap((named) =>
      e.Array.findFirst(connectors, ({ connections }) => connections.some((conn) => conn.ref === named || conn.connectionId === named)),
    ),
    e.Option.orElse(() =>
      e.Option.flatMap(e.Record.get(defaults, provider), ({ connectionId }) =>
        e.Array.findFirst(connectors, (connector) => connector.connections.some((conn) => conn.connectionId === connectionId) && provides(connector)),
      ),
    ),
    e.Option.orElse(() => e.Array.findFirst(connectors, (connector) => connector.connections.length > 0 && provides(connector))),
    e.Option.orElse(() => e.Array.findFirst(connectors, provides)),
  );
}

function fieldValidatorForCompletion(schema: ActionInputSchema, fieldName: string): e.Option.Option<unknown> {
  if (schema.mode === "null-wrapper") return e.Option.none();
  if (schema.mode === "wrapped" && schema.hasId && fieldName === "id") {
    return e.Option.some({ type: "string" });
  }
  return e.Option.map(e.Record.get(schema.fields, fieldName), ({ fieldType }) => fieldType);
}

function valueCandidatesForValidator(validator: unknown): ReadonlyArray<string> {
  if (!isValidatorJson(validator)) return [];
  if (validator.type === "boolean") return ["false", "true"];
  if (validator.type === "literal") return [e.Option.match(e.Option.fromNullOr(validator.value), { onNone: () => "null", onSome: String })];
  if (validator.type === "null") return ["null"];
  if (validator.type === "union") {
    const out = new Set<string>();
    for (const member of validator.value) {
      for (const candidate of valueCandidatesForValidator(member)) out.add(candidate);
    }
    return [...out].sort();
  }
  return [];
}

export function completeConnectWords(input: {
  readonly catalog: DiscoveredCatalog;
  readonly typed: ReadonlyArray<string>;
  readonly current: string;
}): ReadonlyArray<string> {
  const { catalog, typed } = input;
  const maybeName = e.Array.head(typed);
  if (e.Option.isNone(maybeName)) {
    return [...new Set(catalog.connectors.map((c) => c.connector))].sort();
  }
  const name = maybeName.value;
  const maybeConnector = findDiscoveredConnector(catalog, name);
  const options = e.Option.match(maybeConnector, { onNone: () => [], onSome: discoveredConnectOptionsOf });

  let maybeChosenMethod = e.Option.none<string>();
  const words = new WordReader(typed.slice(1));
  for (const word of words.remaining()) {
    if (!word.startsWith("--")) continue;
    const flag = readFlagWord(word);
    const maybeValue = takeFlagValue(words, flag);
    if (flag.name === "method" && e.Option.isSome(maybeValue)) {
      maybeChosenMethod = maybeValue;
    }
  }

  const maybeLast = e.Array.last(typed);
  if (e.Option.contains(maybeLast, "--method")) {
    return [...new Set(options.map((option) => option.id))].sort();
  }
  if (e.Option.contains(maybeLast, "--resource")) {
    const resources = e.Option.match(maybeConnector, {
      onNone: () => [],
      onSome: (connector) => connector.providers.flatMap((p) => p.resourceTypes.map((rt) => `${p.provider}.${rt.name}`)),
    });
    return [...new Set(resources)].sort();
  }
  if (e.Option.contains(maybeLast, "--input")) {
    const selectedOptions = e.Option.match(maybeChosenMethod, {
      onSome: (method) => options.filter((option) => option.id === method),
      onNone: () => options,
    });
    return [...new Set(selectedOptions.flatMap((option) => option.inputs.map((field) => `${field.name}=`)))].sort();
  }
  return e.Option.isSome(maybeChosenMethod) ? ["--input", "--resource"] : ["--input", "--method", "--resource"];
}

export function completeDisconnectWords(input: {
  readonly catalog: DiscoveredCatalog;
  readonly typed: ReadonlyArray<string>;
  readonly current: string;
}): ReadonlyArray<string> {
  const { catalog, typed } = input;
  if (typed.length === 0) {
    return catalog.connectors.flatMap((c) => c.connections.map((conn) => conn.ref)).sort();
  }
  if (!typed.includes("--forget-unreadable")) {
    return ["--forget-unreadable"];
  }
  return [];
}
