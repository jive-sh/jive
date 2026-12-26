import type { ValidatorJSON } from "convex/values";
import * as e from "effect";
import type {
  DiscoveredCatalog,
  DiscoveredConnection,
  DiscoveredConnector,
  RequestedResource,
  SerializedObjectField,
  SerializedResourceType,
} from "@/modules/jive-server/organization-connectors";

/**
 * Pure parsing, schema resolution, Convex `ValidatorJSON` coercion/validation, and formatting for
 * `jive org <organization> connector list | connect | disconnect | on`.
 */

export const STANDARD_CRUD_ACTIONS = ["create", "get", "list", "remove", "update"] as const;
export const SERVER_RESERVED_FIELDS: ReadonlySet<string> = new Set(["connection", "caller"]);

const PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const RESOURCE_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}$/;
const ACTION_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,60}$/;
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONNECTOR_PACKAGE_PREFIX = "jive-connector-";

export interface ResourceTarget {
  readonly provider: string;
  readonly resource: string;
}

export function parseResourceTarget(value: string): e.Result.Result<ResourceTarget, string> {
  const dot = value.indexOf(".");
  if (dot <= 0 || dot >= value.length - 1 || value.includes(".", dot + 1)) {
    return e.Result.fail(`expected <resource-provider>.<resource>, got "${value}"`);
  }
  const provider = value.slice(0, dot);
  const resource = value.slice(dot + 1);
  if (!PROVIDER_PATTERN.test(provider) || !RESOURCE_PATTERN.test(resource)) {
    return e.Result.fail(`expected <resource-provider>.<resource> with a lowercase provider kind and valid resource type name, got "${value}"`);
  }
  return e.Result.succeed({ provider, resource });
}

export interface ParsedConnectArgs {
  readonly connector: string;
  readonly id?: string;
  readonly inputs: Readonly<Record<string, string>>;
  readonly requested: ReadonlyArray<RequestedResource>;
  readonly blob?: string;
  readonly reach: ReadonlyArray<string>;
}

export function parseConnectArgs(args: ReadonlyArray<string>): e.Result.Result<ParsedConnectArgs, string> {
  const positionals: Array<string> = [];
  const inputs: Record<string, string> = {};
  const requested: Array<RequestedResource> = [];
  const reach: Array<string> = [];
  let blob: string | undefined;

  const takeValue = (index: number, flagName: string, inline: string | undefined): e.Result.Result<{ readonly value: string; readonly nextIndex: number }, string> => {
    if (inline !== undefined) return e.Result.succeed({ value: inline, nextIndex: index });
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
      return e.Result.fail(`--${flagName} requires a value`);
    }
    return e.Result.succeed({ value: next, nextIndex: index + 1 });
  };

  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (!word.startsWith("-")) {
      positionals.push(word);
      continue;
    }
    if (!word.startsWith("--")) {
      return e.Result.fail(`unknown flag "${word}"`);
    }
    const eq = word.indexOf("=");
    const name = eq === -1 ? word.slice(2) : word.slice(2, eq);
    const inline = eq === -1 ? undefined : word.slice(eq + 1);
    if (name === "input") {
      const taken = takeValue(i, name, inline);
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      i = taken.success.nextIndex;
      const pair = taken.success.value;
      const sep = pair.indexOf("=");
      if (sep <= 0) return e.Result.fail(`--input expects <key>=<value>, got "${pair}"`);
      const key = pair.slice(0, sep);
      if (Object.hasOwn(inputs, key)) return e.Result.fail(`--input key "${key}" was passed more than once`);
      inputs[key] = pair.slice(sep + 1);
      continue;
    }
    if (name === "resource") {
      const taken = takeValue(i, name, inline);
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      i = taken.success.nextIndex;
      const parsed = parseResourceTarget(taken.success.value);
      if (e.Result.isFailure(parsed)) return e.Result.fail(`--resource: ${parsed.failure}`);
      requested.push({ provider: parsed.success.provider, resourceType: parsed.success.resource });
      continue;
    }
    if (name === "blob") {
      if (blob !== undefined) return e.Result.fail("--blob was passed more than once");
      const taken = takeValue(i, name, inline);
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      i = taken.success.nextIndex;
      blob = taken.success.value;
      continue;
    }
    if (name === "reach") {
      const taken = takeValue(i, name, inline);
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      i = taken.success.nextIndex;
      reach.push(taken.success.value);
      continue;
    }
    return e.Result.fail(`unknown flag "--${name}" (supported: --input, --resource)`);
  }

  const [connector, id, ...extra] = positionals;
  if (connector === undefined) {
    return e.Result.fail("give a connector name: `jive org <organization> connect <connector> [<id>]`");
  }
  if (extra.length > 0) {
    return e.Result.fail(`unexpected extra argument "${extra[0]}"`);
  }
  if (id !== undefined && !ALIAS_PATTERN.test(id)) {
    return e.Result.fail(`connection id "${id}" must start with a letter or digit and use only letters, digits, hyphens, and underscores`);
  }
  return e.Result.succeed({
    connector,
    ...(id === undefined ? {} : { id }),
    inputs,
    requested,
    ...(blob === undefined ? {} : { blob }),
    reach,
  });
}

export interface ParsedDisconnectArgs {
  readonly target: string;
  readonly forgetUnreadable: boolean;
}

export function parseDisconnectArgs(args: ReadonlyArray<string>): e.Result.Result<ParsedDisconnectArgs, string> {
  const positionals: Array<string> = [];
  let forgetUnreadable = false;
  for (const word of args) {
    if (word === "--forget-unreadable") {
      if (forgetUnreadable) return e.Result.fail("--forget-unreadable was passed more than once");
      forgetUnreadable = true;
      continue;
    }
    if (word.startsWith("-")) {
      return e.Result.fail(`unknown flag "${word}" (supported: --forget-unreadable)`);
    }
    positionals.push(word);
  }
  const [target, ...extra] = positionals;
  if (target === undefined) {
    return e.Result.fail("give a connection to disconnect: `jive org <organization> disconnect <connector>[.<id>]`");
  }
  if (extra.length > 0) {
    return e.Result.fail(`unexpected extra argument "${extra[0]}"`);
  }
  return e.Result.succeed({ target, forgetUnreadable });
}

export function isExplicitConnectionSpecifier(value: string): boolean {
  const colon = value.indexOf(":");
  if (colon > 0 && colon < value.length - 1 && !value.includes(":", colon + 1) && !/\s/.test(value)) return true;
  const dot = value.indexOf(".");
  if (dot > 0 && dot < value.length - 1 && !value.includes(".", dot + 1) && !/\s/.test(value)) return true;
  return false;
}

/**
 * Resolves `<connector>[.<id>]` for `disconnect`: explicit `<connector>.<id>` or `<mount>:<id>` passes straight
 * through; a bare `<connector>` resolves unambiguously when that connector has exactly one active connection, and
 * refuses clearly listing all refs when multiple accounts exist.
 */
export function resolveDisconnectTarget(input: {
  readonly target: string;
  readonly catalog: DiscoveredCatalog;
}): e.Result.Result<string, string> {
  const trimmed = input.target.trim();
  if (isExplicitConnectionSpecifier(trimmed)) {
    return e.Result.succeed(trimmed);
  }
  if (trimmed.includes(".") || trimmed.includes(":")) {
    return e.Result.fail(`invalid connection specifier "${input.target}"; expected <connector> or <connector>.<id>`);
  }
  const lower = trimmed.toLowerCase();
  const stripped = lower.startsWith(CONNECTOR_PACKAGE_PREFIX) ? lower.slice(CONNECTOR_PACKAGE_PREFIX.length) : lower;
  const connector = input.catalog.connectors.find(
    (entry) => entry.connector.toLowerCase() === stripped || entry.mount === trimmed,
  );
  if (connector === undefined || connector.connections.length === 0) {
    return e.Result.fail(`no active connection found for connector "${input.target}"`);
  }
  if (connector.connections.length === 1) {
    return e.Result.succeed(connector.connections[0]!.ref);
  }
  const refs = connector.connections.map((conn) => conn.ref).join(", ");
  return e.Result.fail(`connector "${connector.connector}" has multiple active connections (${refs}); specify one as <connector>.<id>`);
}

export interface RawFlagOccurrence {
  readonly name: string;
  readonly rawValue: string | undefined;
}

export interface ParsedOnRawArgs {
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
  readonly maybeConnector: e.Option.Option<string>;
  readonly maybeWorkflow: e.Option.Option<string>;
  readonly maybeInput: e.Option.Option<string>;
  readonly flags: ReadonlyArray<RawFlagOccurrence>;
}

export function parseOnRawArgs(args: ReadonlyArray<string>): e.Result.Result<ParsedOnRawArgs, string> {
  const [targetWord, actionWord, ...rest] = args;
  if (targetWord === undefined || targetWord.startsWith("-")) {
    return e.Result.fail("give <resource-provider>.<resource> and <action>: `jive org <organization> on <provider>.<resource> <action> [--<field> <value>…]`");
  }
  const parsedTarget = parseResourceTarget(targetWord);
  if (e.Result.isFailure(parsedTarget)) return e.Result.fail(parsedTarget.failure);
  if (actionWord === undefined || actionWord.startsWith("-")) {
    return e.Result.fail(`give an <action> after ${targetWord}`);
  }
  if (!ACTION_PATTERN.test(actionWord)) {
    return e.Result.fail(`invalid action name "${actionWord}"`);
  }

  let maybeConnector = e.Option.none<string>();
  let maybeWorkflow = e.Option.none<string>();
  let maybeInput = e.Option.none<string>();
  const flags: Array<RawFlagOccurrence> = [];

  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (!word.startsWith("--")) {
      return e.Result.fail(`unexpected argument "${word}"; pass action inputs as --<field> <value> or --input -`);
    }
    const eq = word.indexOf("=");
    const name = eq === -1 ? word.slice(2) : word.slice(2, eq);
    if (name.length === 0) return e.Result.fail(`invalid flag "${word}"`);

    if (SERVER_RESERVED_FIELDS.has(name)) {
      return e.Result.fail(`--${name} is reserved by the organization server and cannot be passed; use --connector <connector>.<id> to choose a connection`);
    }

    const inline = eq === -1 ? undefined : word.slice(eq + 1);
    const takeReservedValue = (): e.Result.Result<string, string> => {
      if (inline !== undefined) return e.Result.succeed(inline);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return e.Result.fail(`--${name} requires a value`);
      }
      i += 1;
      return e.Result.succeed(next);
    };

    if (name === "connector") {
      if (e.Option.isSome(maybeConnector)) return e.Result.fail("--connector was passed more than once");
      const taken = takeReservedValue();
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      if (!isExplicitConnectionSpecifier(taken.success)) {
        return e.Result.fail(`--connector expects <connector>.<id>, got "${taken.success}"`);
      }
      maybeConnector = e.Option.some(taken.success);
      continue;
    }
    if (name === "workflow") {
      if (e.Option.isSome(maybeWorkflow)) return e.Result.fail("--workflow was passed more than once");
      const taken = takeReservedValue();
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      maybeWorkflow = e.Option.some(taken.success);
      continue;
    }
    if (name === "input") {
      if (e.Option.isSome(maybeInput)) return e.Result.fail("--input was passed more than once");
      const taken = takeReservedValue();
      if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
      maybeInput = e.Option.some(taken.success);
      continue;
    }

    if (inline !== undefined) {
      flags.push({ name, rawValue: inline });
      continue;
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.push({ name, rawValue: next });
      i += 1;
    } else {
      flags.push({ name, rawValue: undefined });
    }
  }

  return e.Result.succeed({
    provider: parsedTarget.success.provider,
    resource: parsedTarget.success.resource,
    action: actionWord,
    maybeConnector,
    maybeWorkflow,
    maybeInput,
    flags,
  });
}

export type ActionInputSchema =
  | {
    readonly mode: "flat";
    readonly fields: Readonly<Record<string, SerializedObjectField>>;
  }
  | {
    readonly mode: "wrapped";
    readonly wrapperKey: "spec" | "parent" | "changes";
    readonly wrapperValidator: ValidatorJSON;
    readonly fields: Readonly<Record<string, SerializedObjectField>>;
    readonly hasId: boolean;
  }
  | {
    readonly mode: "null-wrapper";
    readonly wrapperKey: "parent";
    readonly wrapperValidator: ValidatorJSON;
    readonly fields: Readonly<Record<string, SerializedObjectField>>;
    readonly hasId: false;
  };

export interface ResolvedActionSchema {
  readonly connector: DiscoveredConnector;
  readonly resourceType: SerializedResourceType;
  readonly action: string;
  readonly input: ActionInputSchema;
}

export function isValidatorJson(value: unknown): value is ValidatorJSON {
  return typeof value === "object" && value !== null && "type" in value && typeof (value as { type: unknown }).type === "string";
}

function asObjectFields(validator: unknown): Readonly<Record<string, SerializedObjectField>> | undefined {
  if (!isValidatorJson(validator) || validator.type !== "object") return undefined;
  return validator.value as unknown as Readonly<Record<string, SerializedObjectField>>;
}

export function actionInputSchemaOf(resourceType: SerializedResourceType, action: string): e.Result.Result<ActionInputSchema, string> {
  if (action === "get" || action === "remove") {
    return e.Result.succeed({
      mode: "flat",
      fields: { id: { fieldType: { type: "string" }, optional: false } },
    });
  }
  if (action === "list") {
    if (isValidatorJson(resourceType.parent) && resourceType.parent.type === "null") {
      return e.Result.succeed({
        mode: "null-wrapper",
        wrapperKey: "parent",
        wrapperValidator: resourceType.parent,
        fields: {},
        hasId: false,
      });
    }
    const objectFields = asObjectFields(resourceType.parent);
    if (objectFields !== undefined && isValidatorJson(resourceType.parent)) {
      return e.Result.succeed({
        mode: "wrapped",
        wrapperKey: "parent",
        wrapperValidator: resourceType.parent,
        fields: objectFields,
        hasId: false,
      });
    }
    return e.Result.succeed({
      mode: "flat",
      fields: { parent: { fieldType: resourceType.parent ?? { type: "any" }, optional: false } },
    });
  }
  if (action === "create") {
    const objectFields = asObjectFields(resourceType.spec);
    if (objectFields !== undefined && isValidatorJson(resourceType.spec)) {
      return e.Result.succeed({
        mode: "wrapped",
        wrapperKey: "spec",
        wrapperValidator: resourceType.spec,
        fields: objectFields,
        hasId: false,
      });
    }
    return e.Result.succeed({
      mode: "flat",
      fields: { spec: { fieldType: resourceType.spec ?? { type: "any" }, optional: false } },
    });
  }
  if (action === "update") {
    const objectFields = asObjectFields(resourceType.changes);
    if (objectFields !== undefined && isValidatorJson(resourceType.changes)) {
      return e.Result.succeed({
        mode: "wrapped",
        wrapperKey: "changes",
        wrapperValidator: resourceType.changes,
        fields: objectFields,
        hasId: true,
      });
    }
    return e.Result.succeed({
      mode: "flat",
      fields: {
        id: { fieldType: { type: "string" }, optional: false },
        changes: { fieldType: resourceType.changes ?? { type: "any" }, optional: false },
      },
    });
  }
  const operation = resourceType.operations.find((op) => op.name === action);
  if (operation === undefined) {
    const available = [...STANDARD_CRUD_ACTIONS, ...resourceType.operations.map((op) => op.name)].sort();
    return e.Result.fail(`unknown action "${action}" for ${resourceType.name}; available actions: ${available.join(", ")}`);
  }
  return e.Result.succeed({
    mode: "flat",
    fields: {
      id: { fieldType: { type: "string" }, optional: false },
      ...operation.args,
    },
  });
}

function findConnectionInCatalog(
  catalog: DiscoveredCatalog,
  specifier: string,
): { readonly connector: DiscoveredConnector; readonly connection: DiscoveredConnection } | undefined {
  for (const connector of catalog.connectors) {
    for (const connection of connector.connections) {
      if (connection.ref === specifier || connection.connectionId === specifier) {
        return { connector, connection };
      }
      const dot = specifier.indexOf(".");
      if (dot > 0) {
        const left = specifier.slice(0, dot);
        const right = specifier.slice(dot + 1);
        if (
          (connector.connector.toLowerCase() === left.toLowerCase() || connector.mount === left) &&
          (connection.id === right || connection.connectionId === `${connector.mount}:${right}`)
        ) {
          return { connector, connection };
        }
      }
    }
  }
  return undefined;
}

export function connectorProvidesResource(
  connector: DiscoveredConnector,
  provider: string,
  resource: string,
): SerializedResourceType | undefined {
  const providerSchema = connector.providers.find((entry) => entry.provider === provider);
  return providerSchema?.resourceTypes.find((rt) => rt.name === resource);
}

export function availableTargetsInCatalog(catalog: DiscoveredCatalog): ReadonlyArray<string> {
  const targets = new Set<string>();
  for (const connector of catalog.connectors) {
    for (const provider of connector.providers) {
      for (const rt of provider.resourceTypes) {
        targets.add(`${provider.provider}.${rt.name}`);
      }
    }
  }
  return [...targets].sort();
}

export function resolveActionSchema(input: {
  readonly catalog: DiscoveredCatalog;
  readonly provider: string;
  readonly resource: string;
  readonly action: string;
  readonly maybeConnector: e.Option.Option<string>;
}): e.Result.Result<ResolvedActionSchema, string> {
  const { catalog, provider, resource, action, maybeConnector } = input;
  let chosenConnector: DiscoveredConnector | undefined;

  if (e.Option.isSome(maybeConnector)) {
    const match = findConnectionInCatalog(catalog, maybeConnector.value);
    if (match === undefined) {
      const matchingRefs = catalog.connectors
        .filter((conn) => conn.providers.some((p) => p.provider === provider))
        .flatMap((conn) => conn.connections.map((c) => c.ref));
      const hint = matchingRefs.length > 0 ? `; active connections for ${provider}: ${matchingRefs.join(", ")}` : "";
      return e.Result.fail(`connection "${maybeConnector.value}" is not active on ${catalog.organization}${hint}`);
    }
    if (connectorProvidesResource(match.connector, provider, resource) === undefined) {
      return e.Result.fail(`connection "${match.connection.ref}" does not provide ${provider}.${resource}`);
    }
    chosenConnector = match.connector;
  } else {
    const providerDefault = catalog.defaults[provider];
    if (providerDefault !== undefined) {
      const defaultMatch = findConnectionInCatalog(catalog, providerDefault.connectionId);
      if (defaultMatch !== undefined && connectorProvidesResource(defaultMatch.connector, provider, resource) !== undefined) {
        chosenConnector = defaultMatch.connector;
      }
    }
    if (chosenConnector === undefined) {
      chosenConnector = catalog.connectors.find(
        (conn) => conn.connections.length > 0 && connectorProvidesResource(conn, provider, resource) !== undefined,
      );
    }
    if (chosenConnector === undefined) {
      const installedMatch = catalog.connectors.find((conn) => connectorProvidesResource(conn, provider, resource) !== undefined);
      if (installedMatch !== undefined) {
        return e.Result.fail(`no active connection provides ${provider}.${resource} on ${catalog.organization}; connect ${installedMatch.connector} first`);
      }
      const available = availableTargetsInCatalog(catalog);
      const hint = available.length > 0 ? `; available targets: ${available.join(", ")}` : "";
      return e.Result.fail(`no connector on ${catalog.organization} provides ${provider}.${resource}${hint}`);
    }
  }

  if (!chosenConnector.schemaAvailable) {
    return e.Result.fail(`connector "${chosenConnector.connector}" does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later`);
  }
  const resourceType = connectorProvidesResource(chosenConnector, provider, resource);
  if (resourceType === undefined) {
    return e.Result.fail(`connector "${chosenConnector.connector}" does not provide ${provider}.${resource}`);
  }
  const inputSchema = actionInputSchemaOf(resourceType, action);
  if (e.Result.isFailure(inputSchema)) return e.Result.fail(inputSchema.failure);
  return e.Result.succeed({
    connector: chosenConnector,
    resourceType,
    action,
    input: inputSchema.success,
  });
}

function validatorAcceptsBoolean(validator: unknown): boolean {
  if (!isValidatorJson(validator)) return false;
  if (validator.type === "boolean") return true;
  if (validator.type === "union") return validator.value.some((member) => validatorAcceptsBoolean(member));
  return false;
}

function validatorAcceptsArray(validator: unknown): ValidatorJSON | undefined {
  if (!isValidatorJson(validator)) return undefined;
  if (validator.type === "array") return validator.value;
  if (validator.type === "union") {
    for (const member of validator.value) {
      const found = validatorAcceptsArray(member);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function validatorExpectsRawString(validator: unknown): boolean {
  if (!isValidatorJson(validator)) return false;
  return validator.type === "string" || validator.type === "id";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates an already-parsed JSON value against a Convex `ValidatorJSON`. */
export function validateValueAgainstValidator(
  value: unknown,
  validator: unknown,
  fieldPath: string,
): e.Result.Result<unknown, string> {
  if (!isValidatorJson(validator)) return e.Result.succeed(value);
  switch (validator.type) {
    case "any":
      return e.Result.succeed(value);
    case "null":
      return value === null ? e.Result.succeed(null) : e.Result.fail(`${fieldPath}: expected null`);
    case "string":
    case "id":
      return typeof value === "string" ? e.Result.succeed(value) : e.Result.fail(`${fieldPath}: expected a string`);
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? e.Result.succeed(value)
        : e.Result.fail(`${fieldPath}: expected a finite number`);
    case "bigint":
    case "commitTs":
      if (typeof value === "bigint") return e.Result.succeed(value);
      if (typeof value === "number" && Number.isInteger(value)) return e.Result.succeed(value);
      return e.Result.fail(`${fieldPath}: expected an integer`);
    case "boolean":
      return typeof value === "boolean" ? e.Result.succeed(value) : e.Result.fail(`${fieldPath}: expected a boolean`);
    case "literal":
      return value === validator.value
        ? e.Result.succeed(value)
        : e.Result.fail(`${fieldPath}: expected ${JSON.stringify(validator.value)}`);
    case "bytes":
      return value instanceof Uint8Array || value instanceof ArrayBuffer || typeof value === "string"
        ? e.Result.succeed(value)
        : e.Result.fail(`${fieldPath}: expected bytes or base64 string`);
    case "array": {
      if (!Array.isArray(value)) return e.Result.fail(`${fieldPath}: expected an array`);
      const validated: Array<unknown> = [];
      for (let i = 0; i < value.length; i++) {
        const item = validateValueAgainstValidator(value[i], validator.value, `${fieldPath}[${i}]`);
        if (e.Result.isFailure(item)) return item;
        validated.push(item.success);
      }
      return e.Result.succeed(validated);
    }
    case "object": {
      if (!isPlainRecord(value)) return e.Result.fail(`${fieldPath}: expected a JSON object`);
      const result: Record<string, unknown> = {};
      const declared = validator.value;
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(declared, key)) {
          return e.Result.fail(`${fieldPath}.${key}: unknown field (expected one of ${Object.keys(declared).join(", ") || "none"})`);
        }
      }
      for (const [key, field] of Object.entries(declared)) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) {
          if (!field.optional) return e.Result.fail(`${fieldPath}.${key}: missing required field`);
          continue;
        }
        const checked = validateValueAgainstValidator(value[key], field.fieldType, `${fieldPath}.${key}`);
        if (e.Result.isFailure(checked)) return e.Result.fail(checked.failure);
        result[key] = checked.success;
      }
      return e.Result.succeed(result);
    }
    case "record": {
      if (!isPlainRecord(value)) return e.Result.fail(`${fieldPath}: expected a JSON object`);
      const result: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const checked = validateValueAgainstValidator(entry, validator.values.fieldType, `${fieldPath}.${key}`);
        if (e.Result.isFailure(checked)) return e.Result.fail(checked.failure);
        result[key] = checked.success;
      }
      return e.Result.succeed(result);
    }
    case "union": {
      for (const member of validator.value) {
        const checked = validateValueAgainstValidator(value, member, fieldPath);
        if (e.Result.isSuccess(checked)) return checked;
      }
      return e.Result.fail(`${fieldPath}: value does not match any allowed type in union`);
    }
    case "function":
      return typeof value === "string" ? e.Result.succeed(value) : e.Result.fail(`${fieldPath}: expected a function handle string`);
  }
}

/** Coerces a CLI string value according to a Convex `ValidatorJSON` schema. */
export function coerceValueForValidator(
  raw: string,
  validator: unknown,
  fieldPath: string,
): e.Result.Result<unknown, string> {
  if (!isValidatorJson(validator)) return e.Result.succeed(raw);
  switch (validator.type) {
    case "string":
    case "id":
    case "function":
      return e.Result.succeed(raw);
    case "number": {
      const trimmed = raw.trim();
      if (trimmed === "") return e.Result.fail(`${fieldPath}: expected a number, got empty string`);
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) return e.Result.fail(`${fieldPath}: expected a finite number, got "${raw}"`);
      return e.Result.succeed(parsed);
    }
    case "bigint":
    case "commitTs": {
      const trimmed = raw.trim();
      if (!/^-?\d+$/.test(trimmed)) return e.Result.fail(`${fieldPath}: expected an integer, got "${raw}"`);
      const asNum = Number(trimmed);
      return Number.isSafeInteger(asNum) ? e.Result.succeed(asNum) : e.Result.fail(`${fieldPath}: integer "${raw}" is out of safe JSON range`);
    }
    case "boolean": {
      const lower = raw.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") return e.Result.succeed(true);
      if (lower === "false" || lower === "0" || lower === "no") return e.Result.succeed(false);
      return e.Result.fail(`${fieldPath}: expected boolean (true or false), got "${raw}"`);
    }
    case "null":
      return raw.trim() === "null" ? e.Result.succeed(null) : e.Result.fail(`${fieldPath}: expected null, got "${raw}"`);
    case "literal": {
      if (typeof validator.value === "string") {
        return raw === validator.value
          ? e.Result.succeed(validator.value)
          : e.Result.fail(`${fieldPath}: expected "${validator.value}", got "${raw}"`);
      }
      if (typeof validator.value === "number") {
        const num = coerceValueForValidator(raw, { type: "number" }, fieldPath);
        if (e.Result.isSuccess(num) && num.success === validator.value) return e.Result.succeed(validator.value);
        return e.Result.fail(`${fieldPath}: expected ${validator.value}, got "${raw}"`);
      }
      if (typeof validator.value === "boolean") {
        const bool = coerceValueForValidator(raw, { type: "boolean" }, fieldPath);
        if (e.Result.isSuccess(bool) && bool.success === validator.value) return e.Result.succeed(validator.value);
        return e.Result.fail(`${fieldPath}: expected ${validator.value}, got "${raw}"`);
      }
      if (validator.value === null && raw.trim() === "null") return e.Result.succeed(null);
      return e.Result.fail(`${fieldPath}: expected ${JSON.stringify(validator.value)}, got "${raw}"`);
    }
    case "object":
    case "record":
    case "array": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return e.Result.fail(`${fieldPath}: expected valid JSON ${validator.type}`);
      }
      return validateValueAgainstValidator(parsed, validator, fieldPath);
    }
    case "bytes":
      return e.Result.succeed(raw);
    case "any": {
      const trimmed = raw.trim();
      if (
        trimmed === "true" ||
        trimmed === "false" ||
        trimmed === "null" ||
        trimmed.startsWith("{") ||
        trimmed.startsWith("[") ||
        trimmed.startsWith('"') ||
        /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)
      ) {
        try {
          return e.Result.succeed(JSON.parse(trimmed));
        } catch {
          return e.Result.succeed(raw);
        }
      }
      return e.Result.succeed(raw);
    }
    case "union": {
      // Try narrower typed members before generic string/any so e.g. `number | string` coerces "42" predictably.
      const sorted = [...validator.value].sort((a, b) => unionPriority(a) - unionPriority(b));
      for (const member of sorted) {
        const coerced = coerceValueForValidator(raw, member, fieldPath);
        if (e.Result.isSuccess(coerced)) return coerced;
      }
      return e.Result.fail(`${fieldPath}: "${raw}" does not match any allowed type in union`);
    }
  }
}

function unionPriority(validator: ValidatorJSON): number {
  switch (validator.type) {
    case "literal": return 0;
    case "null": return 1;
    case "boolean": return 2;
    case "number":
    case "bigint":
    case "commitTs": return 3;
    case "object":
    case "record":
    case "array": return 4;
    case "string":
    case "id":
    case "bytes":
    case "function": return 5;
    case "union": return 6;
    case "any": return 7;
  }
}

export interface ResolvedFlagOccurrence {
  readonly name: string;
  readonly rawValue: string | undefined;
  readonly fromFileOrStdin: boolean;
}

/**
 * Validates and merges `--input` JSON (when provided) with dynamic `--<field>` flags against `actionSchema`,
 * rejecting reserved `connection`/`caller` keys and producing the exact payload for `connectors:on` / `/ci/connectors/on`.
 */
export function buildOnPayload(input: {
  readonly actionSchema: ActionInputSchema;
  readonly baseInput: e.Option.Option<unknown>;
  readonly flags: ReadonlyArray<ResolvedFlagOccurrence>;
}): e.Result.Result<Record<string, unknown>, string> {
  const { actionSchema, baseInput, flags } = input;

  let baseObject: Record<string, unknown> = {};
  if (e.Option.isSome(baseInput)) {
    if (!isPlainRecord(baseInput.value)) {
      return e.Result.fail("--input must be a JSON object");
    }
    for (const reserved of SERVER_RESERVED_FIELDS) {
      if (Object.hasOwn(baseInput.value, reserved)) {
        return e.Result.fail(`--input cannot contain reserved field "${reserved}"`);
      }
    }
    baseObject = { ...baseInput.value };
  }

  if (actionSchema.mode === "null-wrapper") {
    if (flags.length > 0) {
      const onlyParent = flags.length === 1 && flags[0]!.name === "parent" && flags[0]!.rawValue?.trim() === "null";
      if (!onlyParent) {
        return e.Result.fail(`unknown flag "--${flags[0]!.name}"; this action takes no arguments`);
      }
    }
    if (Object.keys(baseObject).length > 0) {
      const keys = Object.keys(baseObject);
      if (!(keys.length === 1 && keys[0] === "parent" && baseObject["parent"] === null)) {
        return e.Result.fail("this action takes no arguments");
      }
    }
    return e.Result.succeed({ parent: null });
  }

  if (actionSchema.mode === "flat") {
    const merged = mergeFieldsWithFlags({
      fields: actionSchema.fields,
      base: baseObject,
      flags,
    });
    if (e.Result.isFailure(merged)) return merged;
    return e.Result.succeed(merged.success);
  }

  // Wrapped mode: `create` ({ spec }), `list` ({ parent }), or `update` ({ id, changes }).
  const { wrapperKey, wrapperValidator, fields, hasId } = actionSchema;
  let baseId: unknown = undefined;
  let baseWrapper: Record<string, unknown> = {};

  if (e.Option.isSome(baseInput)) {
    const keys = Object.keys(baseObject);
    const hasWrapperKey = Object.hasOwn(baseObject, wrapperKey) && !Object.hasOwn(fields, wrapperKey);
    const allowedTopKeys = hasId ? new Set(["id", wrapperKey]) : new Set([wrapperKey]);
    if (hasWrapperKey && keys.every((k) => allowedTopKeys.has(k))) {
      if (hasId && Object.hasOwn(baseObject, "id")) baseId = baseObject["id"];
      const rawWrapped = baseObject[wrapperKey];
      if (!isPlainRecord(rawWrapped)) {
        return e.Result.fail(`--input.${wrapperKey} must be a JSON object`);
      }
      baseWrapper = { ...rawWrapped };
    } else {
      if (hasId && Object.hasOwn(baseObject, "id") && !Object.hasOwn(fields, "id")) {
        baseId = baseObject["id"];
        const rest = { ...baseObject };
        delete rest["id"];
        baseWrapper = rest;
      } else {
        baseWrapper = { ...baseObject };
      }
    }
  }

  // Separate top-level `--id` and `--<wrapperKey>` from flattened inner fields.
  let explicitId: string | undefined;
  let explicitWrapperObject: Record<string, unknown> | undefined;
  const innerFlags: Array<ResolvedFlagOccurrence> = [];

  for (const occurrence of flags) {
    if (SERVER_RESERVED_FIELDS.has(occurrence.name)) {
      return e.Result.fail(`--${occurrence.name} is reserved by the organization server and cannot be passed`);
    }
    if (hasId && occurrence.name === "id") {
      if (explicitId !== undefined) return e.Result.fail("--id was passed more than once");
      if (occurrence.rawValue === undefined) return e.Result.fail("--id requires a value");
      explicitId = occurrence.rawValue;
      continue;
    }
    if (occurrence.name === wrapperKey && !Object.hasOwn(fields, wrapperKey)) {
      if (explicitWrapperObject !== undefined) return e.Result.fail(`--${wrapperKey} was passed more than once`);
      if (occurrence.rawValue === undefined) return e.Result.fail(`--${wrapperKey} requires a JSON object value`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(occurrence.rawValue);
      } catch {
        return e.Result.fail(`--${wrapperKey} must be valid JSON`);
      }
      if (!isPlainRecord(parsed)) return e.Result.fail(`--${wrapperKey} must be a JSON object`);
      explicitWrapperObject = parsed;
      continue;
    }
    innerFlags.push(occurrence);
  }

  const combinedWrapperBase = explicitWrapperObject !== undefined
    ? { ...baseWrapper, ...explicitWrapperObject }
    : baseWrapper;

  const mergedInner = mergeFieldsWithFlags({
    fields,
    base: combinedWrapperBase,
    flags: innerFlags,
  });
  if (e.Result.isFailure(mergedInner)) return mergedInner;

  const validatedWrapper = validateValueAgainstValidator(mergedInner.success, wrapperValidator, wrapperKey);
  if (e.Result.isFailure(validatedWrapper)) return e.Result.fail(validatedWrapper.failure);

  if (hasId) {
    const finalId = explicitId ?? baseId;
    if (finalId === undefined) return e.Result.fail("missing required flag --id");
    if (typeof finalId !== "string" || finalId.length === 0) return e.Result.fail("--id must be a non-empty string");
    return e.Result.succeed({ id: finalId, [wrapperKey]: validatedWrapper.success });
  }
  return e.Result.succeed({ [wrapperKey]: validatedWrapper.success });
}

function mergeFieldsWithFlags(input: {
  readonly fields: Readonly<Record<string, SerializedObjectField>>;
  readonly base: Readonly<Record<string, unknown>>;
  readonly flags: ReadonlyArray<ResolvedFlagOccurrence>;
}): e.Result.Result<Record<string, unknown>, string> {
  const { fields, base, flags } = input;
  const knownNames = Object.keys(fields);
  const result: Record<string, unknown> = {};

  for (const key of Object.keys(base)) {
    if (SERVER_RESERVED_FIELDS.has(key)) {
      return e.Result.fail(`reserved field "${key}" cannot be passed`);
    }
    if (!Object.hasOwn(fields, key)) {
      const hint = knownNames.length > 0 ? `; valid fields: ${knownNames.map((n) => `--${n}`).join(", ")}` : "";
      return e.Result.fail(`unknown field "${key}"${hint}`);
    }
    const checked = validateValueAgainstValidator(base[key], fields[key]!.fieldType, key);
    if (e.Result.isFailure(checked)) return e.Result.fail(checked.failure);
    result[key] = checked.success;
  }

  // Group flag occurrences by canonical field name so repeated array flags work and duplicates on scalars fail.
  const grouped = new Map<string, Array<{ readonly occurrence: ResolvedFlagOccurrence; readonly negatedBoolean: boolean }>>();
  for (const occurrence of flags) {
    if (SERVER_RESERVED_FIELDS.has(occurrence.name)) {
      return e.Result.fail(`--${occurrence.name} is reserved by the organization server and cannot be passed`);
    }
    let fieldName = occurrence.name;
    let negatedBoolean = false;
    if (!Object.hasOwn(fields, fieldName) && fieldName.startsWith("no-")) {
      const positive = fieldName.slice(3);
      if (Object.hasOwn(fields, positive) && validatorAcceptsBoolean(fields[positive]!.fieldType)) {
        fieldName = positive;
        negatedBoolean = true;
      }
    }
    if (!Object.hasOwn(fields, fieldName)) {
      const hint = knownNames.length > 0 ? `; valid flags: ${knownNames.map((n) => `--${n}`).join(", ")}` : "";
      return e.Result.fail(`unknown flag "--${occurrence.name}"${hint}`);
    }
    const list = grouped.get(fieldName) ?? [];
    list.push({ occurrence, negatedBoolean });
    grouped.set(fieldName, list);
  }

  for (const [fieldName, entries] of grouped) {
    const field = fields[fieldName]!;
    const arrayElement = validatorAcceptsArray(field.fieldType);

    if (entries.length > 1) {
      if (arrayElement === undefined) {
        return e.Result.fail(`--${fieldName} was passed more than once`);
      }
      const items: Array<unknown> = [];
      for (const { occurrence } of entries) {
        if (occurrence.rawValue === undefined) {
          return e.Result.fail(`--${fieldName} requires a value`);
        }
        const coerced = coerceValueForValidator(occurrence.rawValue, arrayElement, `--${fieldName}`);
        if (e.Result.isFailure(coerced)) return e.Result.fail(coerced.failure);
        items.push(coerced.success);
      }
      result[fieldName] = items;
      continue;
    }

    const { occurrence, negatedBoolean } = entries[0]!;
    if (negatedBoolean) {
      if (occurrence.rawValue !== undefined) {
        return e.Result.fail(`--no-${fieldName} takes no value`);
      }
      result[fieldName] = false;
      continue;
    }
    if (occurrence.rawValue === undefined) {
      if (validatorAcceptsBoolean(field.fieldType)) {
        result[fieldName] = true;
        continue;
      }
      return e.Result.fail(`--${fieldName} requires a value`);
    }

    if (occurrence.fromFileOrStdin && validatorExpectsRawString(field.fieldType)) {
      result[fieldName] = occurrence.rawValue;
      continue;
    }

    const coerced = coerceValueForValidator(occurrence.rawValue, field.fieldType, `--${fieldName}`);
    if (e.Result.isFailure(coerced)) return e.Result.fail(coerced.failure);
    result[fieldName] = coerced.success;
  }

  for (const [fieldName, field] of Object.entries(fields)) {
    if (!Object.hasOwn(result, fieldName) || result[fieldName] === undefined) {
      if (!field.optional) {
        return e.Result.fail(`missing required flag --${fieldName}`);
      }
    }
  }

  return e.Result.succeed(result);
}

/** Formats `jive org <organization> connector list` for humans. */
export function formatConnectorList(catalog: DiscoveredCatalog): string {
  if (catalog.connectors.length === 0) {
    return `No connectors installed on ${catalog.organization}.`;
  }
  const defaultProvidersByConnectionId = new Map<string, Array<string>>();
  for (const [provider, entry] of Object.entries(catalog.defaults)) {
    const list = defaultProvidersByConnectionId.get(entry.connectionId) ?? [];
    list.push(provider);
    defaultProvidersByConnectionId.set(entry.connectionId, list);
  }
  const lines: Array<string> = [];
  for (const connector of catalog.connectors) {
    const providers = connector.providers.map((p) => p.provider);
    const providerSuffix = providers.length > 0 ? ` [${providers.join(", ")}]` : "";
    lines.push(`${connector.connector} (${connector.name})${providerSuffix}`);
    if (connector.connections.length === 0) {
      lines.push("  (no active connections)");
      continue;
    }
    for (const connection of connector.connections) {
      const enabled = connection.enabled.map((item) => `${item.provider}.${item.resourceType}`);
      const enabledText = enabled.length > 0 ? ` (${enabled.join(", ")})` : "";
      const defaultFor = defaultProvidersByConnectionId.get(connection.connectionId);
      const defaultText = defaultFor !== undefined && defaultFor.length > 0 ? ` [default: ${defaultFor.join(", ")}]` : "";
      lines.push(`  ${connection.ref} — ${connection.account.name}${enabledText}${defaultText}`);
    }
  }
  return lines.join("\n");
}
