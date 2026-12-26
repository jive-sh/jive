import * as e from "effect";
import type { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import {
  actionInputSchemaOf,
  availableTargetsInCatalog,
  connectorProvidesResource,
  isValidatorJson,
  parseResourceTarget,
  SERVER_RESERVED_FIELDS,
  STANDARD_CRUD_ACTIONS,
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
  const { catalog, typed } = input;

  // Position 0: `<resource-provider>.<resource>`
  if (typed.length === 0) {
    return availableTargetsInCatalog(catalog);
  }

  const parsedTarget = parseResourceTarget(typed[0]!);
  if (e.Result.isFailure(parsedTarget)) return [];
  const { provider, resource } = parsedTarget.success;

  // Position 1: `<action>` (CRUD + declared operations)
  if (typed.length === 1) {
    const actions = new Set<string>(STANDARD_CRUD_ACTIONS);
    let found = false;
    for (const connector of catalog.connectors) {
      const rt = connectorProvidesResource(connector, provider, resource);
      if (rt === undefined) continue;
      found = true;
      for (const op of rt.operations) actions.add(op.name);
    }
    return found ? [...actions].sort() : [];
  }

  const action = typed[1]!;
  const flagWords = typed.slice(2);

  // Track flags already given, and find `--connector` value if already chosen so schema lookup uses that connector.
  const givenFlags = new Set<string>();
  let explicitConnector: string | undefined;
  let pendingFlag: string | undefined;

  for (let i = 0; i < flagWords.length; i++) {
    const word = flagWords[i]!;
    if (!word.startsWith("--")) {
      pendingFlag = undefined;
      continue;
    }
    const eq = word.indexOf("=");
    const name = eq === -1 ? word.slice(2) : word.slice(2, eq);
    givenFlags.add(name);
    if (eq !== -1) {
      if (name === "connector") explicitConnector = word.slice(eq + 1);
      pendingFlag = undefined;
      continue;
    }
    if (i === flagWords.length - 1) {
      pendingFlag = name;
      break;
    }
    const next = flagWords[i + 1]!;
    if (!next.startsWith("--")) {
      if (name === "connector") explicitConnector = next;
      i += 1;
    }
    pendingFlag = undefined;
  }

  // Completing the value of `--connector`: filter strictly to active connections implementing `<resource-provider>`.
  if (pendingFlag === "connector") {
    const candidates = new Set<string>();
    for (const connector of catalog.connectors) {
      if (!connector.providers.some((entry) => entry.provider === provider)) continue;
      for (const conn of connector.connections) candidates.add(conn.ref);
    }
    return [...candidates].sort();
  }

  if (pendingFlag === "workflow") {
    const workflows = new Set<string>();
    for (const binding of catalog.bindings) {
      if (binding.scopeKind === "workflow" && binding.provider === provider) workflows.add(binding.scopeId);
    }
    return [...workflows].sort();
  }

  if (pendingFlag === "input") {
    return ["-"];
  }

  // Find resource schema for completing dynamic field names and field values.
  const connectorForSchema = findConnectorForCompletion({ catalog, provider, resource, explicitConnector });
  const resourceType = connectorForSchema !== undefined
    ? connectorProvidesResource(connectorForSchema, provider, resource)
    : undefined;
  const maybeActionSchema = resourceType !== undefined ? actionInputSchemaOf(resourceType, action) : undefined;

  if (pendingFlag !== undefined) {
    if (maybeActionSchema === undefined || e.Result.isFailure(maybeActionSchema)) return [];
    const fieldValidator = fieldValidatorForCompletion(maybeActionSchema.success, pendingFlag);
    if (fieldValidator === undefined) return [];
    return valueCandidatesForValidator(fieldValidator);
  }

  // Completing flag names (`--<field>`, `--connector`, `--workflow`, `--input`).
  const candidates = new Set<string>();
  if (!givenFlags.has("connector")) candidates.add("--connector");
  if (!givenFlags.has("workflow")) candidates.add("--workflow");
  if (!givenFlags.has("input")) candidates.add("--input");

  if (maybeActionSchema !== undefined && e.Result.isSuccess(maybeActionSchema)) {
    const schema = maybeActionSchema.success;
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

function findConnectorForCompletion(input: {
  readonly catalog: DiscoveredCatalog;
  readonly provider: string;
  readonly resource: string;
  readonly explicitConnector: string | undefined;
}) {
  const { catalog, provider, resource, explicitConnector } = input;
  if (explicitConnector !== undefined) {
    for (const connector of catalog.connectors) {
      if (connector.connections.some((conn) => conn.ref === explicitConnector || conn.connectionId === explicitConnector)) {
        return connector;
      }
    }
  }
  const providerDefault = catalog.defaults[provider];
  if (providerDefault !== undefined) {
    const found = catalog.connectors.find((conn) =>
      conn.connections.some((c) => c.connectionId === providerDefault.connectionId) &&
      connectorProvidesResource(conn, provider, resource) !== undefined,
    );
    if (found !== undefined) return found;
  }
  return (
    catalog.connectors.find((conn) => conn.connections.length > 0 && connectorProvidesResource(conn, provider, resource) !== undefined) ??
    catalog.connectors.find((conn) => connectorProvidesResource(conn, provider, resource) !== undefined)
  );
}

function fieldValidatorForCompletion(
  schema: ReturnType<typeof actionInputSchemaOf> extends e.Result.Result<infer A, string> ? A : never,
  fieldName: string,
): unknown {
  if (schema.mode === "null-wrapper") return undefined;
  if (schema.mode === "wrapped" && schema.hasId && fieldName === "id") {
    return { type: "string" };
  }
  return schema.fields[fieldName]?.fieldType;
}

function valueCandidatesForValidator(validator: unknown): ReadonlyArray<string> {
  if (!isValidatorJson(validator)) return [];
  if (validator.type === "boolean") return ["false", "true"];
  if (validator.type === "literal") return [String(validator.value)];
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
  if (typed.length === 0) {
    return [...new Set(catalog.connectors.map((c) => c.connector))].sort();
  }
  const connectorName = typed[0]!;
  const connector = catalog.connectors.find((c) => c.connector === connectorName || c.mount === connectorName);
  const last = typed.at(-1);
  if (last === "--resource") {
    if (connector === undefined) return [];
    const offers = connector.offers.length > 0
      ? connector.offers.map((o) => `${o.provider}.${o.resourceType}`)
      : connector.providers.flatMap((p) => p.resourceTypes.map((rt) => `${p.provider}.${rt.name}`));
    return [...new Set(offers)].sort();
  }
  if (last === "--input") {
    if (connector?.connect === null || connector === undefined) return [];
    return connector.connect.inputs.map((field) => `${field.name}=`).sort();
  }
  return ["--input", "--resource"];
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
