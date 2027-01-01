import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import * as e from "effect";
import { WordReader, readFlagWord } from "@/command-words";
import { fieldValues } from "@/completion-words";
import type { CompletionField, CompletionIndex } from "@/modules/jive-server/completion";
import { discoveredConnectOptionsOf, type DiscoveredCatalog, type DiscoveredConnector } from "@/modules/jive-server/organization-connectors";
import { availableActions, availableTargetsInCatalog, resolveResource } from "./cli-names";
import {
  ALIAS_PATTERN,
  CONNECTOR_PACKAGE_PREFIX,
  DISCONNECT_CONNECTOR_PATTERN,
  actionInputSchemaOf,
  findDiscoveredConnector,
  findFieldFlag,
  findMatchingBinding,
  isValidatorJson,
  parseDisconnectArgs,
  parseResourceTarget,
  resourceTypeOf,
  SERVER_RESERVED_FIELDS,
  takeFlagValue,
  type ActionInputSchema,
} from "./schema-args";

/**
 * Tab reads only the daemon snapshot. Public connectors can be installed with connect, but on and disconnect
 * operate only on the connectors already installed in this organization.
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
  const { provider } = parsedTarget.success;
  const target = resolveResource({ catalog, ...parsedTarget.success });
  const resource = e.Result.isSuccess(target) ? target.success.wire : parsedTarget.success.resource;

  // Position 1: `<action>` (CRUD + declared operations)
  const maybeAction = words.take();
  if (e.Option.isNone(maybeAction)) {
    if (e.Result.isFailure(target)) return [];
    return availableActions(e.Array.getSomes(catalog.connectors.map((connector) => resourceTypeOf(connector, provider, resource))));
  }

  // Track flags already given, and find `--connector` or `--workflow` if already chosen so schema lookup uses that connector.
  const givenFlags = new Set<string>();
  let maybeExplicitConnector = e.Option.none<string>();
  let maybeWorkflow = e.Option.none<string>();
  // The flag whose value is being typed: the last word, when it is a flag given without a value.
  let maybePendingFlag = e.Option.none<string>();

  for (const word of words.remaining()) {
    if (!word.startsWith("--")) continue;
    const flag = readFlagWord(word);
    givenFlags.add(flag.name);
    if (e.Option.isNone(flag.maybeInlineValue) && e.Option.isNone(words.peek())) maybePendingFlag = e.Option.some(flag.name);
    const maybeValue = takeFlagValue(words, flag);
    if (flag.name === "connector" && e.Option.isSome(maybeValue)) maybeExplicitConnector = maybeValue;
    if (flag.name === "workflow" && e.Option.isSome(maybeValue)) maybeWorkflow = maybeValue;
  }
  const maybeInlineFlag =
    input.current.startsWith("--") && input.current.includes("=") ? e.Option.some(readFlagWord(input.current).name) : e.Option.none<string>();
  if (e.Option.isSome(maybeInlineFlag)) maybePendingFlag = maybeInlineFlag;
  const withPrefix = (value: string) => e.Option.match(maybeInlineFlag, { onNone: () => value, onSome: (name) => `--${name}=${value}` });

  // Completing the value of `--connector`: filter strictly to active connections implementing `<resource-provider>`.
  if (e.Option.contains(maybePendingFlag, "connector")) {
    const candidates = new Set<string>();
    for (const connector of catalog.connectors) {
      if (!connector.providers.some((entry) => entry.provider === provider)) continue;
      for (const conn of connector.connections) candidates.add(conn.ref);
    }
    return [...candidates].sort().map(withPrefix);
  }

  if (e.Option.contains(maybePendingFlag, "workflow")) {
    const workflows = new Set<string>();
    for (const binding of catalog.bindings) {
      if (binding.scopeKind === "workflow" && binding.provider === provider) workflows.add(binding.scopeId);
    }
    return [...workflows].sort().map(withPrefix);
  }

  if (e.Option.contains(maybePendingFlag, "input")) {
    return [withPrefix("-")];
  }

  // Find resource schema for completing dynamic field names and field values.
  const maybeActionSchema = e.pipe(
    e.Result.getSuccess(target),
    e.Option.flatMap(() => connectorForCompletion({ catalog, provider, resource, maybeExplicitConnector, maybeWorkflow })),
    e.Option.flatMap((connector) => resourceTypeOf(connector, provider, resource)),
    e.Option.flatMap((resourceType) => e.Result.getSuccess(actionInputSchemaOf({ provider, resourceType, action: maybeAction.value }))),
  );

  if (e.Option.isSome(maybePendingFlag)) {
    const name = maybePendingFlag.value;
    return e
      .pipe(
        maybeActionSchema,
        e.Option.flatMap((schema) => fieldValidatorForCompletion(schema, name)),
        e.Option.match({ onNone: () => [], onSome: valueCandidatesForValidator }),
      )
      .map(withPrefix);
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
    if (schema.workflowInSpec && !givenFlags.has("spec")) candidates.add("--spec");
    const used = new Set(e.Array.getSomes([...givenFlags].map((name) => findFieldFlag(schema, name))).map(({ wire }) => wire));
    for (const { wire, cli, negated } of schema.flags.values()) {
      if (negated || SERVER_RESERVED_FIELDS.has(wire) || used.has(wire)) continue;
      candidates.add(`--${cli}`);
    }
  }
  return [...candidates].sort();
}

/** The connector named, or else a matching workflow binding, the provider's default, a connected one or any that provides the resource, in that order. */
function connectorForCompletion(input: {
  readonly catalog: DiscoveredCatalog;
  readonly provider: string;
  readonly resource: string;
  readonly maybeExplicitConnector: e.Option.Option<string>;
  readonly maybeWorkflow: e.Option.Option<string>;
}): e.Option.Option<DiscoveredConnector> {
  const { catalog, provider, resource, maybeExplicitConnector, maybeWorkflow } = input;
  const { connectors, defaults } = catalog;
  const provides = (connector: DiscoveredConnector) => e.Option.isSome(resourceTypeOf(connector, provider, resource));
  const byConnection = (connectionId: string) =>
    e.Array.findFirst(connectors, (connector) => connector.connections.some((conn) => conn.connectionId === connectionId) && provides(connector));
  return e.pipe(
    maybeExplicitConnector,
    e.Option.flatMap((named) =>
      e.Array.findFirst(connectors, ({ connections }) => connections.some((conn) => conn.ref === named || conn.connectionId === named)),
    ),
    e.Option.orElse(() =>
      e.pipe(
        maybeWorkflow,
        e.Option.flatMap((workflow) => findMatchingBinding({ catalog, provider, resource, scope: { kind: "workflow", workflow } })),
        e.Option.flatMap(({ connectionId }) => byConnection(connectionId)),
      ),
    ),
    e.Option.orElse(() => e.Option.flatMap(e.Record.get(defaults, provider), ({ connectionId }) => byConnection(connectionId))),
    e.Option.orElse(() => e.Array.findFirst(connectors, (connector) => connector.connections.length > 0 && provides(connector))),
    e.Option.orElse(() => e.Array.findFirst(connectors, provides)),
  );
}

function fieldValidatorForCompletion(schema: ActionInputSchema, fieldName: string): e.Option.Option<unknown> {
  if (schema.mode === "null-wrapper") return e.Option.none();
  if (schema.mode === "wrapped" && schema.hasId && fieldName === "id") {
    return e.Option.some({ type: "string" });
  }
  return e.pipe(
    findFieldFlag(schema, fieldName),
    e.Option.filter(({ negated }) => !negated),
    e.Option.map(({ field }) => field.fieldType),
  );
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

export function completeConnectWords(
  input: Pick<CompletionSnapshot, "catalog"> & {
    readonly typed: ReadonlyArray<string>;
    readonly current: string;
  },
  index: CompletionIndex = { format: 1, packages: [] },
): ReadonlyArray<string> {
  const { typed, current } = input;
  const maybeCatalog = e.Option.fromUndefinedOr(input.catalog);
  const published = index.packages.filter((pkg) => pkg.kind === "connector");
  const maybeName = e.Array.head(typed);
  if (e.Option.isNone(maybeName)) {
    const names = e.Option.match(maybeCatalog, { onNone: () => [], onSome: (catalog) => catalog.connectors.map((entry) => entry.connector) });
    return [...new Set([...names, ...published.map((pkg) => pkg.name.slice(CONNECTOR_PACKAGE_PREFIX.length))])].sort();
  }
  const name = maybeName.value;
  const maybeConnector = e.Option.flatMap(maybeCatalog, (catalog) => findDiscoveredConnector(catalog, name));
  // An installed version can have different methods and choices from the latest public version.
  const options: ReadonlyArray<{ readonly id: string; readonly inputs: ReadonlyArray<CompletionField> }> = e.Option.match(maybeConnector, {
    onNone: () =>
      e.Option.match(
        e.Array.findFirst(published, (pkg) => pkg.name === name || pkg.name === CONNECTOR_PACKAGE_PREFIX + name),
        { onNone: () => [], onSome: (pkg) => pkg.methods },
      ),
    onSome: discoveredConnectOptionsOf,
  });

  let maybeChosenMethod = e.Option.none<string>();
  const given = new Set<string>();
  const requested = new Set<string>();
  const words = new WordReader(typed.slice(1));
  for (const word of words.remaining()) {
    if (!word.startsWith("--")) continue;
    const flag = readFlagWord(word);
    const maybeValue = takeFlagValue(words, flag);
    if (e.Option.isNone(maybeValue)) continue;
    if (flag.name === "method") maybeChosenMethod = maybeValue;
    if (flag.name === "resource" && e.Option.isSome(maybeConnector)) {
      const parsed = parseResourceTarget(maybeValue.value);
      if (e.Result.isSuccess(parsed)) {
        const connector = maybeConnector.value;
        const target = resolveResource({ catalog: connector, ...parsed.success });
        if (e.Result.isSuccess(target)) requested.add(`${parsed.success.provider}.${target.success.cli}`);
      }
    }
    if (flag.name === "input") {
      const equals = maybeValue.value.indexOf("=");
      if (equals > 0) given.add(maybeValue.value.slice(0, equals));
    }
  }

  const maybeLast = e.Array.last(typed);
  const matching = (flag: string) => e.Option.contains(maybeLast, flag) || current.startsWith(flag + "=");
  const prefix = (flag: string) => (current.startsWith(flag + "=") ? flag + "=" : "");
  if (matching("--method")) return [...new Set(options.map((option) => prefix("--method") + option.id))].sort();
  if (matching("--resource")) {
    const resources = e.Option.match(maybeConnector, {
      onNone: () => [],
      onSome: (connector) => availableTargetsInCatalog({ connectors: [connector] }),
    });
    return resources.filter((resource) => !requested.has(resource)).map((resource) => prefix("--resource") + resource);
  }
  if (matching("--input")) {
    const selected = e.Option.match(maybeChosenMethod, {
      onSome: (method) => options.filter((option) => option.id === method),
      onNone: () => options,
    });
    const fields = selected.flatMap((option) => option.inputs).filter((field) => !given.has(field.name));
    const start = prefix("--input");
    const pair = current.slice(start.length);
    const candidates = fields.flatMap((field) => {
      const key = field.name + "=";
      if (!pair.includes("=")) return [start + key];
      return pair.startsWith(key) ? fieldValues(field).map((value) => start + key + value) : [];
    });
    return [...new Set(candidates)].sort();
  }
  return e.Option.isSome(maybeChosenMethod) ? ["--input", "--resource"] : ["--input", "--method", "--resource"];
}

export function completeDisconnectWords(input: {
  readonly catalog: DiscoveredCatalog;
  readonly typed: ReadonlyArray<string>;
  readonly current: string;
}): ReadonlyArray<string> {
  const { catalog, typed } = input;
  if (typed.length === 0 || (typed.length === 1 && typed.includes("--yes"))) {
    const names = catalog.connectors.map(({ connector }) => connector).filter((name) => DISCONNECT_CONNECTOR_PATTERN.test(name));
    return [...new Set(names)].sort();
  }
  if (typed.length !== 1) return [];
  const parsed = parseDisconnectArgs(typed);
  if (e.Result.isFailure(parsed)) return [];
  if (parsed.success._tag === "ExplicitConnection") return ["--forget-unreadable"];
  if (parsed.success._tag !== "Connector") return [];
  const maybeConnector = findDiscoveredConnector(catalog, parsed.success.connector);
  if (e.Option.isNone(maybeConnector)) return [];
  const nicknames = maybeConnector.value.connections.map(({ id }) => id).filter((id) => ALIAS_PATTERN.test(id));
  return [...new Set(["--yes", ...nicknames])].sort();
}
