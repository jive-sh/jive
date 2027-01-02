import type { ValidatorJSON } from "convex/values";
import * as e from "effect";
import { WordReader, readFlagWord, type FlagWord } from "@/command-words";
import { parseOrganizationDomain } from "@/modules/jive-server/organization-domain";
import type {
  ConnectInputField,
  ConnectOption,
  ConnectRequest,
  DeviceStep,
  DiscoveredBinding,
  DiscoveredCatalog,
  DiscoveredConnection,
  DiscoveredConnector,
  RequestedResource,
  SerializedObjectField,
  SerializedResourceType,
} from "@/modules/jive-server/organization-connectors";
import { actionMetadata, resolveAction, resolveResource, resourceName } from "./cli-names";
import type { OrgCallerKind } from "./interface";

/**
 * Pure parsing, schema resolution, Convex `ValidatorJSON` coercion/validation, and formatting for
 * `jive org <organization> connector list | connect | disconnect | on`.
 */

export { availableTargetsInCatalog, STANDARD_CRUD_ACTIONS } from "./cli-names";
export const SERVER_RESERVED_FIELDS: ReadonlySet<string> = new Set(["connection", "caller"]);

const PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const RESOURCE_PATTERN = /^(?:[A-Za-z_$][A-Za-z0-9_$-]{0,63}|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)$/;
const ACTION_PATTERN = /^(?:[A-Za-z_$][A-Za-z0-9_$]{0,60}|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)$/;
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const METHOD_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CONNECTOR_PACKAGE_PREFIX = "jive-connector-";
export const DISCONNECT_CONNECTOR_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;
export { ALIAS_PATTERN };

const decodeJson = e.Schema.decodeUnknownResult(e.Schema.fromJsonString(e.Schema.Unknown));
/** JSON's null, which a connector's schema may ask for. */
const JSON_NULL: unknown = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown))("null");
const isJsonNull = (value: unknown): boolean => e.Predicate.isNull(value);

/** What `flag` is given: what follows its `=`, or else the next word, unless that is a flag of its own. */
export function takeFlagValue(words: WordReader, flag: FlagWord): e.Option.Option<string> {
  return e.Option.orElse(flag.maybeInlineValue, () => (e.Option.exists(words.peek(), (next) => !next.startsWith("--")) ? words.take() : e.Option.none()));
}

const requireFlagValue = (words: WordReader, flag: FlagWord): e.Result.Result<string, string> =>
  e.Result.fromOption(takeFlagValue(words, flag), () => `--${flag.name} requires a value`);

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

export function parseConnectArgs(args: ReadonlyArray<string>): e.Result.Result<ConnectRequest, string> {
  const positionals: Array<string> = [];
  const inputs: Record<string, string> = {};
  const requested: Array<RequestedResource> = [];
  const reach: Array<string> = [];
  let maybeMethod = e.Option.none<string>();
  let maybeBlob = e.Option.none<string>();

  const words = new WordReader(args);
  for (const word of words.remaining()) {
    if (!word.startsWith("-")) {
      positionals.push(word);
      continue;
    }
    if (!word.startsWith("--")) {
      return e.Result.fail(`unknown flag "${word}"`);
    }
    const flag = readFlagWord(word);
    switch (flag.name) {
      case "method": {
        if (e.Option.isSome(maybeMethod)) return e.Result.fail("--method was passed more than once");
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        if (!METHOD_PATTERN.test(taken.success)) {
          return e.Result.fail(`--method "${taken.success}" must be a lowercase slug (letters, digits, and hyphens)`);
        }
        maybeMethod = e.Option.some(taken.success);
        break;
      }
      case "input": {
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        const pair = taken.success;
        const sep = pair.indexOf("=");
        if (sep <= 0) return e.Result.fail(`--input expects <key>=<value>, got "${pair}"`);
        const key = pair.slice(0, sep);
        if (Object.hasOwn(inputs, key)) return e.Result.fail(`--input key "${key}" was passed more than once`);
        inputs[key] = pair.slice(sep + 1);
        break;
      }
      case "resource": {
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        const parsed = parseResourceTarget(taken.success);
        if (e.Result.isFailure(parsed)) return e.Result.fail(`--resource: ${parsed.failure}`);
        requested.push({ provider: parsed.success.provider, resourceType: parsed.success.resource });
        break;
      }
      case "blob": {
        if (e.Option.isSome(maybeBlob)) return e.Result.fail("--blob was passed more than once");
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        maybeBlob = e.Option.some(taken.success);
        break;
      }
      case "reach": {
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        reach.push(taken.success);
        break;
      }
      default:
        return e.Result.fail(`unknown flag "--${flag.name}" (supported: --method, --input, --resource)`);
    }
  }

  const maybeConnector = e.Array.get(positionals, 0);
  if (e.Option.isNone(maybeConnector)) {
    return e.Result.fail("give a connector name: `jive org <organization> connect <connector> [<id>]`");
  }
  const maybeId = e.Array.get(positionals, 1);
  const maybeExtra = e.Array.get(positionals, 2);
  if (e.Option.isSome(maybeExtra)) {
    return e.Result.fail(`unexpected extra argument "${maybeExtra.value}"`);
  }
  if (e.Option.isSome(maybeId) && !ALIAS_PATTERN.test(maybeId.value)) {
    return e.Result.fail(`connection id "${maybeId.value}" must start with a letter or digit and use only letters, digits, hyphens, and underscores`);
  }
  return e.Result.succeed({ connector: maybeConnector.value, maybeId, maybeMethod, inputs, requested, maybeBlob, reach });
}

/** Finds an installed connector in `catalog` by its system name, `jive-connector-<system>` package name, or mount. */
export function findDiscoveredConnector(catalog: DiscoveredCatalog, name: string): e.Option.Option<DiscoveredConnector> {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  const stripped = lower.startsWith(CONNECTOR_PACKAGE_PREFIX) ? lower.slice(CONNECTOR_PACKAGE_PREFIX.length) : lower;
  return e.Array.findFirst(catalog.connectors, (entry) => entry.connector.toLowerCase() === stripped || entry.mount === trimmed);
}

/** Maximum accepted length in characters for a single `--input` value during `connect` (16 KiB, enough for RSA PEM keys). */
export const CONNECT_INPUT_MAX_LENGTH = 16_384;

/** Validates `--input key=value` values against a selected connection option and returns any missing inputs to prompt for. */
export function validateConnectInputs(
  option: Pick<ConnectOption, "inputs">,
  given: Readonly<Record<string, string>>,
): e.Result.Result<{ readonly inputs: Record<string, string>; readonly missing: ReadonlyArray<ConnectInputField> }, string> {
  const declared = new Map(option.inputs.map((field) => [field.name, field]));
  const knownNames = option.inputs.map(({ name }) => name);
  for (const key of Object.keys(given)) {
    if (!declared.has(key)) {
      const hint = knownNames.length > 0 ? ` (expected: ${knownNames.join(", ")})` : " (this option takes no inputs)";
      return e.Result.fail(`unknown input "${key}"${hint}`);
    }
  }
  const inputs: Record<string, string> = {};
  const missing: Array<ConnectInputField> = [];
  for (const field of option.inputs) {
    const maybeValue = e.Record.get(given, field.name);
    if (e.Option.isNone(maybeValue)) {
      missing.push(field);
      continue;
    }
    const value = maybeValue.value;
    if (value.length > CONNECT_INPUT_MAX_LENGTH) {
      return e.Result.fail(`--input ${field.name} must be at most ${CONNECT_INPUT_MAX_LENGTH} characters`);
    }
    const isOptional = e.Option.contains(e.Option.fromUndefinedOr(field.optional), true);
    if (isOptional && value.trim().length === 0) {
      continue;
    }
    if (field.input._tag === "Choice") {
      if (!field.input.options.includes(value)) {
        return e.Result.fail(`invalid value "${value}" for --input ${field.name}; expected one of: ${field.input.options.join(", ")}`);
      }
    } else if (value.trim().length === 0) {
      return e.Result.fail(`--input ${field.name} must not be empty`);
    }
    inputs[field.name] = value;
  }
  return e.Result.succeed({ inputs, missing });
}

const ORG_UUID_DOMAIN_PLACEHOLDER = "<org-uuid>.org.jive.sh";
const WEBHOOK_URL_PLACEHOLDER = "{{webhookUrl}}";

/**
 * Renders guided connector setup `instructions` for display in `jive org <org> connect`:
 * when the organization's immutable `<uuid>.org.jive.sh` domain is known (from `organizations:list`), substitutes
 * `<org-uuid>.org.jive.sh` placeholders (and any unrendered `{{webhookUrl}}` token) with the concrete org domain /
 * `https://<uuid>.org.jive.sh/connectors/<mount>/webhook`. Never substitutes `.convex.site` or invalid hostnames;
 * leaves instructions unchanged when no valid `<uuid>.org.jive.sh` domain is available.
 */
export function renderConnectInstructionsForDisplay(input: {
  readonly instructions: string;
  readonly mount: string;
  readonly maybeDomain: e.Option.Option<string>;
}): string {
  const maybeValidDomain = e.Option.flatMap(input.maybeDomain, parseOrganizationDomain);
  if (e.Option.isNone(maybeValidDomain)) {
    return input.instructions;
  }
  const domain = maybeValidDomain.value;
  const webhookUrl = `https://${domain}/connectors/${encodeURIComponent(input.mount)}/webhook`;
  return input.instructions.replaceAll(ORG_UUID_DOMAIN_PLACEHOLDER, domain).replaceAll(WEBHOOK_URL_PLACEHOLDER, webhookUrl);
}

/** Formats the user-facing URL/code prompt for a `device-code` step, omitting code text when `userCode` is empty. */
export function formatDeviceStepInstruction(step: Pick<DeviceStep, "verificationUrl" | "verificationUrlComplete" | "userCode">, verbAndTarget: string): string {
  const { verificationUrl, verificationUrlComplete, userCode } = step;
  const hasCode = userCode.trim().length > 0;
  return e.Option.match(verificationUrlComplete, {
    onNone: () => (hasCode ? `Open ${verificationUrl} and enter code ${userCode} to ${verbAndTarget}.` : `Open ${verificationUrl} to ${verbAndTarget}.`),
    onSome: (url) => (hasCode ? `Open ${url} (or ${verificationUrl} with code ${userCode}) to ${verbAndTarget}.` : `Open ${url} to ${verbAndTarget}.`),
  });
}

export type ParsedDisconnectArgs = e.Data.TaggedEnum<{
  Account: { readonly connector: string; readonly id: string };
  Connector: { readonly connector: string; readonly yes: boolean };
  ExplicitConnection: { readonly connection: string; readonly forgetUnreadable: boolean };
}>;
export const ParsedDisconnectArgs = e.Data.taggedEnum<ParsedDisconnectArgs>();

export function parseDisconnectArgs(args: ReadonlyArray<string>): e.Result.Result<ParsedDisconnectArgs, string> {
  const positionals: Array<string> = [];
  let yes = false;
  let forgetUnreadable = false;
  for (const word of args) {
    if (word === "--yes") {
      if (yes) return e.Result.fail("--yes was passed more than once");
      yes = true;
      continue;
    }
    if (word === "--forget-unreadable") {
      if (forgetUnreadable) return e.Result.fail("--forget-unreadable was passed more than once");
      forgetUnreadable = true;
      continue;
    }
    if (word.startsWith("-")) {
      return e.Result.fail(`unknown flag "${word}". See \`jive org <organization> disconnect --help\` for options`);
    }
    positionals.push(word);
  }
  const maybeTarget = e.Array.get(positionals, 0);
  if (e.Option.isNone(maybeTarget)) {
    return e.Result.fail("give a connector name and, for one account, its nickname. See `jive org <organization> disconnect --help` for usage");
  }
  const target = maybeTarget.value;
  const maybeId = e.Array.get(positionals, 1);
  const maybeExtra = e.Array.get(positionals, 2);
  if (e.Option.isSome(maybeExtra)) {
    return e.Result.fail(`unexpected extra argument "${maybeExtra.value}"`);
  }
  const explicit = target.includes(".") || target.includes(":");
  if (yes && (e.Option.isSome(maybeId) || explicit)) {
    return e.Result.fail("--yes is only for uninstalling a connector. Omit it to disconnect one account");
  }
  if (explicit) {
    if (!isExplicitConnectionSpecifier(target) || (target.includes(".") && target.includes(":"))) {
      return e.Result.fail(`invalid connection "${target}". Use <connector>.<id> or <mount>:<id>`);
    }
    if (e.Option.isSome(maybeId)) return e.Result.fail(`unexpected extra argument "${maybeId.value}"`);
    return e.Result.succeed(ParsedDisconnectArgs.ExplicitConnection({ connection: target, forgetUnreadable }));
  }
  if (!DISCONNECT_CONNECTOR_PATTERN.test(target)) {
    return e.Result.fail(`invalid connector "${target}". Give the connector name shown by the connectors command`);
  }
  if (forgetUnreadable) return e.Result.fail("--forget-unreadable requires an explicit <connector>.<id> or <mount>:<id>");
  if (e.Option.isNone(maybeId)) return e.Result.succeed(ParsedDisconnectArgs.Connector({ connector: target, yes }));
  if (!ALIAS_PATTERN.test(maybeId.value)) {
    return e.Result.fail("give an account nickname of 1 to 64 letters, digits, hyphens or underscores, starting with a letter or digit");
  }
  return e.Result.succeed(ParsedDisconnectArgs.Account({ connector: target, id: maybeId.value }));
}

export function isExplicitConnectionSpecifier(value: string): boolean {
  const colon = value.indexOf(":");
  if (colon > 0 && colon < value.length - 1 && !value.includes(":", colon + 1) && !/\s/.test(value)) return true;
  const dot = value.indexOf(".");
  if (dot > 0 && dot < value.length - 1 && !value.includes(".", dot + 1) && !/\s/.test(value)) return true;
  return false;
}

export interface RawFlagOccurrence {
  readonly name: string;
  /** None for a flag given alone, as a boolean field's can be. */
  readonly maybeRawValue: e.Option.Option<string>;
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
  const words = new WordReader(args);
  const isNoFlag = (word: string) => !word.startsWith("-");
  const maybeTarget = e.Option.filter(words.take(), isNoFlag);
  if (e.Option.isNone(maybeTarget)) {
    return e.Result.fail("give <resource-provider>.<resource> and <action>: `jive org <organization> on <provider>.<resource> <action> [--<field> <value>…]`");
  }
  const parsedTarget = parseResourceTarget(maybeTarget.value);
  if (e.Result.isFailure(parsedTarget)) return e.Result.fail(parsedTarget.failure);
  const maybeAction = e.Option.filter(words.take(), isNoFlag);
  if (e.Option.isNone(maybeAction)) {
    return e.Result.fail(`give an <action> after ${maybeTarget.value}`);
  }
  const action = maybeAction.value;
  if (!ACTION_PATTERN.test(action)) {
    return e.Result.fail(`invalid action name "${action}"`);
  }

  let maybeConnector = e.Option.none<string>();
  let maybeWorkflow = e.Option.none<string>();
  let maybeInput = e.Option.none<string>();
  const flags: Array<RawFlagOccurrence> = [];

  for (const word of words.remaining()) {
    if (!word.startsWith("--")) {
      return e.Result.fail(`unexpected argument "${word}"; pass action inputs as --<field> <value> or --input -`);
    }
    const flag = readFlagWord(word);
    const { name } = flag;
    if (name.length === 0) return e.Result.fail(`invalid flag "${word}"`);

    if (SERVER_RESERVED_FIELDS.has(name)) {
      return e.Result.fail(`--${name} is reserved by the organization server and cannot be passed; use --connector <connector>.<id> to choose a connection`);
    }

    switch (name) {
      case "connector": {
        if (e.Option.isSome(maybeConnector)) return e.Result.fail("--connector was passed more than once");
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        if (!isExplicitConnectionSpecifier(taken.success)) {
          return e.Result.fail(`--connector expects <connector>.<id>, got "${taken.success}"`);
        }
        maybeConnector = e.Option.some(taken.success);
        break;
      }
      case "workflow": {
        if (e.Option.isSome(maybeWorkflow)) return e.Result.fail("--workflow was passed more than once");
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        maybeWorkflow = e.Option.some(taken.success);
        break;
      }
      case "input": {
        if (e.Option.isSome(maybeInput)) return e.Result.fail("--input was passed more than once");
        const taken = requireFlagValue(words, flag);
        if (e.Result.isFailure(taken)) return e.Result.fail(taken.failure);
        maybeInput = e.Option.some(taken.success);
        break;
      }
      default:
        flags.push({ name, maybeRawValue: takeFlagValue(words, flag) });
    }
  }

  return e.Result.succeed({
    provider: parsedTarget.success.provider,
    resource: parsedTarget.success.resource,
    action,
    maybeConnector,
    maybeWorkflow,
    maybeInput,
    flags,
  });
}

type ObjectFields = Readonly<Record<string, SerializedObjectField>>;

type ActionShape =
  | {
      readonly mode: "flat";
      readonly fields: ObjectFields;
    }
  | {
      readonly mode: "wrapped";
      readonly wrapperKey: "spec" | "parent" | "changes";
      readonly wrapperValidator: ValidatorJSON;
      readonly fields: ObjectFields;
      readonly hasId: boolean;
    }
  | {
      readonly mode: "null-wrapper";
      readonly wrapperKey: "parent";
      readonly wrapperValidator: ValidatorJSON;
      readonly fields: ObjectFields;
      readonly hasId: false;
    };

interface FieldName {
  readonly wire: string;
  readonly cli: string;
  readonly negated: boolean;
  readonly field: SerializedObjectField;
}

export type ActionInputSchema = ActionShape & {
  readonly action: string;
  readonly flags: ReadonlyMap<string, FieldName>;
  readonly workflowInSpec: boolean;
};

const ROUTING_FLAGS = new Set(["connector", "workflow", "input", ...SERVER_RESERVED_FIELDS]);

export function actionInputSchemaOf(input: {
  readonly provider: string;
  readonly resourceType: SerializedResourceType;
  readonly action: string;
}): e.Result.Result<ActionInputSchema, string> {
  const { provider, resourceType } = input;
  const resolved = resolveAction(resourceType, input.action);
  if (e.Result.isFailure(resolved)) return e.Result.fail(resolved.failure);
  const { wire: action, cli } = resolved.success;
  const shape = actionShapeOf(resourceType, action);
  if (e.Result.isFailure(shape)) return e.Result.fail(shape.failure);
  const schema = shape.success;
  const maybeMetadata = actionMetadata(resourceType, action);
  const invalid = () => e.Result.fail(`Incomplete or ambiguous flags for ${resourceName(resourceType)} ${cli}. Ask the connector owner to update its schema.`);
  if (e.Option.isSome(e.Option.fromUndefinedOr(resourceType.cli)) && e.Option.isNone(maybeMetadata)) return invalid();

  // Workpool owns spec.workflow. The command's --workflow selects a binding independently.
  const workflowInSpec =
    provider === "workpool" && resourceType.name === "task" && action === "create" && schema.mode === "wrapped" && Object.hasOwn(schema.fields, "workflow");
  const flags = new Map<string, FieldName>();
  const wrappedId = schema.mode === "wrapped" && schema.hasId;
  const names = new Set(Object.keys(schema.fields));
  if (workflowInSpec) names.delete("workflow");
  if (wrappedId) names.add("id");
  if (e.Option.isSome(maybeMetadata)) {
    const { args } = maybeMetadata.value;
    if (Object.keys(args).length !== names.size || [...names].some((name) => !Object.hasOwn(args, name))) return invalid();
    if (names.has("id") && !e.Option.contains(e.Record.get(args, "id"), "id")) return invalid();
    if (wrappedId && Object.hasOwn(schema.fields, "id")) return invalid();
  }

  for (const [wire, field] of Object.entries(schema.fields)) {
    if (workflowInSpec && wire === "workflow") continue;
    const cliName = e.Option.getOrElse(
      e.Option.flatMap(maybeMetadata, ({ args }) => e.Record.get(args, wire)),
      () => wire,
    );
    for (const spelling of new Set([wire, cliName])) {
      const reserved =
        ROUTING_FLAGS.has(spelling) ||
        (schema.mode === "wrapped" && ((spelling === schema.wrapperKey && wire !== schema.wrapperKey) || (schema.hasId && spelling === "id")));
      if (reserved && e.Option.isSome(maybeMetadata)) return invalid();
      if (flags.has(spelling)) return invalid();
      flags.set(spelling, { wire, cli: cliName, negated: false, field });
      if (validatorAcceptsBoolean(field.fieldType)) {
        const negative = `no-${spelling}`;
        if (flags.has(negative)) return invalid();
        flags.set(negative, { wire, cli: cliName, negated: true, field });
      }
    }
  }
  return e.Result.succeed({ ...schema, action, flags, workflowInSpec });
}

export function findFieldFlag(schema: ActionInputSchema, name: string): e.Option.Option<FieldName> {
  return e.Option.fromUndefinedOr(schema.flags.get(name));
}

export function flagLabel(schema: ActionInputSchema, name: string): string {
  return e.Option.match(findFieldFlag(schema, name), {
    onNone: () => `--${name}`,
    onSome: ({ cli, negated }) => (negated ? `--no-${cli}` : `--${cli}`),
  });
}

export interface ResolvedActionSchema {
  readonly connector: DiscoveredConnector;
  readonly resourceType: SerializedResourceType;
  readonly action: string;
  readonly input: ActionInputSchema;
}

export function isValidatorJson(value: unknown): value is ValidatorJSON {
  return e.Predicate.hasProperty(value, "type") && typeof value.type === "string";
}

const ID_FIELD: ObjectFields = { id: { fieldType: { type: "string" }, optional: false } };

/**
 * The input of an action that takes one value named `wrapperKey`: that value's own fields when it is an object, so each
 * is a flag, and otherwise the value itself, any when the connector doesn't say.
 */
function wrapperInputSchema({
  wrapperKey,
  validator,
  hasId,
}: {
  readonly wrapperKey: "spec" | "parent" | "changes";
  readonly validator: unknown;
  readonly hasId: boolean;
}): ActionShape {
  if (isValidatorJson(validator) && validator.type === "object") {
    return { mode: "wrapped", wrapperKey, wrapperValidator: validator, fields: validator.value, hasId };
  }
  const fieldType = e.Option.getOrElse(e.Option.fromNullishOr(validator), () => ({ type: "any" }));
  return { mode: "flat", fields: { ...(hasId ? ID_FIELD : {}), [wrapperKey]: { fieldType, optional: false } } };
}

function actionShapeOf(resourceType: SerializedResourceType, action: string): e.Result.Result<ActionShape, string> {
  switch (action) {
    case "get":
    case "remove":
      return e.Result.succeed({ mode: "flat", fields: ID_FIELD });
    case "list":
      if (isValidatorJson(resourceType.parent) && resourceType.parent.type === "null") {
        return e.Result.succeed({ mode: "null-wrapper", wrapperKey: "parent", wrapperValidator: resourceType.parent, fields: {}, hasId: false });
      }
      return e.Result.succeed(wrapperInputSchema({ wrapperKey: "parent", validator: resourceType.parent, hasId: false }));
    case "create":
      return e.Result.succeed(wrapperInputSchema({ wrapperKey: "spec", validator: resourceType.spec, hasId: false }));
    case "update":
      return e.Result.succeed(wrapperInputSchema({ wrapperKey: "changes", validator: resourceType.changes, hasId: true }));
  }
  const maybeOperation = e.Array.findFirst(resourceType.operations, (op) => op.name === action);
  if (e.Option.isNone(maybeOperation)) {
    return e.Result.fail(`No operation schema for ${resourceName(resourceType)}. Ask the connector owner to update its schema.`);
  }
  if (e.Option.isSome(e.Option.fromUndefinedOr(resourceType.cli)) && Object.hasOwn(maybeOperation.value.args, "id")) {
    return e.Result.fail("Ambiguous --id flag. Ask the connector owner to remove the duplicate argument.");
  }
  return e.Result.succeed({ mode: "flat", fields: { ...ID_FIELD, ...maybeOperation.value.args } });
}

function findConnectionInCatalog(
  catalog: DiscoveredCatalog,
  specifier: string,
): e.Option.Option<{ readonly connector: DiscoveredConnector; readonly connection: DiscoveredConnection }> {
  for (const connector of catalog.connectors) {
    for (const connection of connector.connections) {
      if (connection.ref === specifier || connection.connectionId === specifier) {
        return e.Option.some({ connector, connection });
      }
      const dot = specifier.indexOf(".");
      if (dot > 0) {
        const left = specifier.slice(0, dot);
        const right = specifier.slice(dot + 1);
        if (
          (connector.connector.toLowerCase() === left.toLowerCase() || connector.mount === left) &&
          (connection.id === right || connection.connectionId === `${connector.mount}:${right}`)
        ) {
          return e.Option.some({ connector, connection });
        }
      }
    }
  }
  return e.Option.none();
}

/** `resource` as `connector` provides it for `provider`; none when it doesn't. */
export function resourceTypeOf(connector: DiscoveredConnector, provider: string, resource: string): e.Option.Option<SerializedResourceType> {
  return e.pipe(
    e.Array.findFirst(connector.providers, (entry) => entry.provider === provider),
    e.Option.flatMap(({ resourceTypes }) => e.Array.findFirst(resourceTypes, (rt) => rt.name === resource)),
  );
}

interface ActionTarget extends ResourceTarget {
  readonly catalog: DiscoveredCatalog;
}

interface ResolvedTarget extends ActionTarget {
  readonly display: string;
}

export type BindingScope = { readonly kind: "workflow"; readonly workflow: string } | { readonly kind: "repository" };

/**
 * Selects the unique highest-precedence binding in `catalog.bindings` matching `scope`, mirroring `app/connectors/on.ts`:
 * exact `<resource>` beats provider-wide (`resource` omitted), and for CI repository scopes an immutable repository ID
 * (no `/`) beats `owner/name`. Returns `none` when no binding matches or when multiple distinct connections tie at the
 * highest precedence.
 */
export function findMatchingBinding(input: ActionTarget & { readonly scope: BindingScope }): e.Option.Option<DiscoveredBinding> {
  const { catalog, provider, resource, scope } = input;
  const isExactResource = (binding: DiscoveredBinding): boolean => e.Option.contains(binding.resource, resource);
  const matches = catalog.bindings.filter((binding) => {
    if (binding.provider !== provider) return false;
    if (e.Option.isSome(binding.resource) && !isExactResource(binding)) return false;
    if (scope.kind === "workflow") return binding.scopeKind === "workflow" && binding.scopeId === scope.workflow;
    return binding.scopeKind === "repository";
  });
  const rankOf = (binding: DiscoveredBinding): number => {
    const resourcePenalty = isExactResource(binding) ? 0 : 1;
    return scope.kind === "repository" ? (binding.scopeId.includes("/") ? 2 : 0) + resourcePenalty : resourcePenalty;
  };
  const ranked = e.Array.sortWith(matches, rankOf, e.Order.Number);
  const maybeBest = e.Array.head(ranked);
  if (e.Option.isNone(maybeBest)) return e.Option.none();
  const bestRank = rankOf(maybeBest.value);
  const tiedConnectionIds = new Set(ranked.filter((binding) => rankOf(binding) === bestRank).map((binding) => binding.connectionId));
  return tiedConnectionIds.size === 1 ? maybeBest : e.Option.none();
}

/** The connector of the connection a person named, when it provides the resource. */
function connectorOfConnection({ catalog, provider, resource, display }: ResolvedTarget, specifier: string): e.Result.Result<DiscoveredConnector, string> {
  const maybeMatch = findConnectionInCatalog(catalog, specifier);
  if (e.Option.isNone(maybeMatch)) {
    const matchingRefs = catalog.connectors
      .filter((conn) => conn.providers.some((p) => p.provider === provider))
      .flatMap((conn) => conn.connections.map((c) => c.ref));
    const hint = matchingRefs.length > 0 ? `; active connections for ${provider}: ${matchingRefs.join(", ")}` : "";
    return e.Result.fail(`connection "${specifier}" is not active on ${catalog.organization}${hint}`);
  }
  const { connector, connection } = maybeMatch.value;
  return e.Option.isSome(resourceTypeOf(connector, provider, resource))
    ? e.Result.succeed(connector)
    : e.Result.fail(`connection "${connection.ref}" does not provide ${display}`);
}

/** The connector of a matching repository or workflow binding, when its connection is active and provides the resource. */
function connectorByBinding(
  { catalog, provider, resource, display }: ResolvedTarget,
  binding: DiscoveredBinding,
): e.Result.Result<DiscoveredConnector, string> {
  // A nickname can be reused after disconnection. Only the original connection ID satisfies the binding.
  const maybeConnector = e.Array.findFirst(catalog.connectors, ({ connections }) => connections.some((c) => c.connectionId === binding.connectionId));
  if (e.Option.isSome(e.Option.fromUndefinedOr(binding.unavailable)) || e.Option.isNone(maybeConnector)) {
    return e.Result.fail(`bound connection "${binding.ref}" for ${binding.scopeKind} "${binding.scopeId}" is not active on ${catalog.organization}`);
  }
  return e.Option.isSome(resourceTypeOf(maybeConnector.value, provider, resource))
    ? e.Result.succeed(maybeConnector.value)
    : e.Result.fail(`bound connection "${binding.ref}" does not provide ${display}`);
}

/** The connector an action goes to when no connection is named: the provider's default, or else the first connected one that provides the resource. */
function connectorByDefault({ catalog, provider, resource, display }: ResolvedTarget): e.Result.Result<DiscoveredConnector, string> {
  const provides = (connector: DiscoveredConnector) => e.Option.isSome(resourceTypeOf(connector, provider, resource));
  const maybeChosen = e.pipe(
    e.Record.get(catalog.defaults, provider),
    e.Option.flatMap(({ connectionId }) => findConnectionInCatalog(catalog, connectionId)),
    e.Option.map(({ connector }) => connector),
    e.Option.filter(provides),
    e.Option.orElse(() => e.Array.findFirst(catalog.connectors, (connector) => connector.connections.length > 0 && provides(connector))),
  );
  if (e.Option.isSome(maybeChosen)) return e.Result.succeed(maybeChosen.value);
  const maybeInstalled = e.Array.findFirst(catalog.connectors, provides);
  if (e.Option.isSome(maybeInstalled)) {
    return e.Result.fail(`no active connection provides ${display} on ${catalog.organization}; connect ${maybeInstalled.value.connector} first`);
  }
  return e.Result.fail(`no connector on ${catalog.organization} provides ${display}`);
}

export function resolveActionSchema(
  input: ActionTarget & {
    readonly action: string;
    readonly maybeConnector: e.Option.Option<string>;
    readonly maybeWorkflow: e.Option.Option<string>;
    readonly callerKind: OrgCallerKind;
  },
): e.Result.Result<ResolvedActionSchema, string> {
  const { catalog, provider, action, maybeConnector, maybeWorkflow, callerKind } = input;
  const name = resolveResource({ catalog, provider, resource: input.resource });
  if (e.Result.isFailure(name)) return e.Result.fail(name.failure);
  const resource = name.success.wire;
  const target = { catalog, provider, resource, display: `${provider}.${name.success.cli}` };
  const maybeScope: e.Option.Option<BindingScope> =
    callerKind === "ci"
      ? e.Option.some({ kind: "repository" as const })
      : e.Option.map(maybeWorkflow, (workflow): BindingScope => ({ kind: "workflow", workflow }));
  const maybeBinding = e.Option.flatMap(maybeScope, (scope) => findMatchingBinding({ catalog, provider, resource, scope }));
  const chosen = e.Option.match(maybeConnector, {
    onSome: (specifier) => connectorOfConnection(target, specifier),
    onNone: () =>
      e.Option.match(maybeBinding, {
        onSome: (binding) => connectorByBinding(target, binding),
        onNone: () => connectorByDefault(target),
      }),
  });
  if (e.Result.isFailure(chosen)) return e.Result.fail(chosen.failure);
  const connector = chosen.success;

  if (!connector.schemaAvailable) {
    return e.Result.fail(`connector "${connector.connector}" does not expose connection.schema; upgrade it to jive-abstract-connector 0.12.0 or later`);
  }
  const maybeResourceType = resourceTypeOf(connector, provider, resource);
  if (e.Option.isNone(maybeResourceType)) {
    return e.Result.fail(`connector "${connector.connector}" does not provide ${target.display}`);
  }
  const resourceType = maybeResourceType.value;
  const inputSchema = actionInputSchemaOf({ provider, resourceType, action });
  if (e.Result.isFailure(inputSchema)) return e.Result.fail(inputSchema.failure);
  return e.Result.succeed({ connector, resourceType, action: inputSchema.success.action, input: inputSchema.success });
}

function validatorAcceptsBoolean(validator: unknown): boolean {
  if (!isValidatorJson(validator)) return false;
  if (validator.type === "boolean") return true;
  if (validator.type === "union") return validator.value.some((member) => validatorAcceptsBoolean(member));
  return false;
}

/** What each item of the array `validator` accepts must be, a union's first array included; none when it accepts no array. */
function arrayElementOf(validator: unknown): e.Option.Option<ValidatorJSON> {
  if (!isValidatorJson(validator)) return e.Option.none();
  if (validator.type === "array") return e.Option.some(validator.value);
  return validator.type === "union" ? e.Array.findFirst(validator.value, (member) => arrayElementOf(member)) : e.Option.none();
}

function validatorExpectsRawString(validator: unknown): boolean {
  if (!isValidatorJson(validator)) return false;
  return validator.type === "string" || validator.type === "id";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return e.Predicate.isObject(value);
}

/** Validates an already-parsed JSON value against a Convex `ValidatorJSON`. */
export function validateValueAgainstValidator(value: unknown, validator: unknown, fieldPath: string): e.Result.Result<unknown, string> {
  if (!isValidatorJson(validator)) return e.Result.succeed(value);
  const accept = (accepted: boolean, expected: string): e.Result.Result<unknown, string> =>
    accepted ? e.Result.succeed(value) : e.Result.fail(`${fieldPath}: expected ${expected}`);
  switch (validator.type) {
    case "any":
      return e.Result.succeed(value);
    case "null":
      return accept(isJsonNull(value), "null");
    case "string":
    case "id":
      return accept(typeof value === "string", "a string");
    case "number":
      return accept(typeof value === "number" && Number.isFinite(value), "a finite number");
    case "bigint":
    case "commitTs":
      return accept(typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value)), "an integer");
    case "boolean":
      return accept(typeof value === "boolean", "a boolean");
    case "literal":
      return e.Option.match(e.Option.fromNullOr(validator.value), {
        onNone: () => accept(isJsonNull(value), "null"),
        onSome: (expected) => accept(value === expected, JSON.stringify(expected)),
      });
    case "bytes":
      return accept(value instanceof Uint8Array || value instanceof ArrayBuffer || typeof value === "string", "bytes or base64 string");
    case "array": {
      if (!Array.isArray(value)) return e.Result.fail(`${fieldPath}: expected an array`);
      const items: ReadonlyArray<unknown> = value;
      const validated: Array<unknown> = [];
      for (const [i, entry] of items.entries()) {
        const item = validateValueAgainstValidator(entry, validator.value, `${fieldPath}[${i}]`);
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
        const maybeEntry = e.Record.get(value, key);
        if (e.Option.isNone(maybeEntry)) {
          if (!field.optional) return e.Result.fail(`${fieldPath}.${key}: missing required field`);
          continue;
        }
        const checked = validateValueAgainstValidator(maybeEntry.value, field.fieldType, `${fieldPath}.${key}`);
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
      return accept(typeof value === "string", "a function handle string");
  }
}

/** Coerces a CLI string value according to a Convex `ValidatorJSON` schema. */
export function coerceValueForValidator(raw: string, validator: unknown, fieldPath: string): e.Result.Result<unknown, string> {
  if (!isValidatorJson(validator)) return e.Result.succeed(raw);
  const coerceNull = () => (raw.trim() === "null" ? e.Result.succeed(JSON_NULL) : e.Result.fail(`${fieldPath}: expected null, got "${raw}"`));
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
      return coerceNull();
    case "literal": {
      const maybeExpected = e.Option.fromNullOr(validator.value);
      if (e.Option.isNone(maybeExpected)) return coerceNull();
      const expected = maybeExpected.value;
      if (typeof expected === "string") {
        return raw === expected ? e.Result.succeed(expected) : e.Result.fail(`${fieldPath}: expected "${expected}", got "${raw}"`);
      }
      if (typeof expected === "number" || typeof expected === "boolean") {
        const type = typeof expected === "number" ? "number" : "boolean";
        const coerced = coerceValueForValidator(raw, { type }, fieldPath);
        if (e.Result.isSuccess(coerced) && coerced.success === expected) return e.Result.succeed(expected);
        return e.Result.fail(`${fieldPath}: expected ${expected}, got "${raw}"`);
      }
      return e.Result.fail(`${fieldPath}: expected ${JSON.stringify(expected)}, got "${raw}"`);
    }
    case "object":
    case "record":
    case "array": {
      const parsed = decodeJson(raw);
      if (e.Result.isFailure(parsed)) return e.Result.fail(`${fieldPath}: expected valid JSON ${validator.type}`);
      return validateValueAgainstValidator(parsed.success, validator, fieldPath);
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
        return e.Result.orElse(decodeJson(trimmed), () => e.Result.succeed(raw));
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
    case "literal":
      return 0;
    case "null":
      return 1;
    case "boolean":
      return 2;
    case "number":
    case "bigint":
    case "commitTs":
      return 3;
    case "object":
    case "record":
    case "array":
      return 4;
    case "string":
    case "id":
    case "bytes":
    case "function":
      return 5;
    case "union":
      return 6;
    case "any":
      return 7;
  }
}

export interface ResolvedFlagOccurrence extends RawFlagOccurrence {
  readonly fromFileOrStdin: boolean;
}

/**
 * Validates and merges `--input` JSON (when provided) with dynamic `--<field>` flags against `actionSchema`,
 * rejecting reserved `connection`/`caller` keys and producing the exact payload for `connectors:on`.
 */
export function buildOnPayload(input: {
  readonly actionSchema: ActionInputSchema;
  readonly maybeBaseInput: e.Option.Option<unknown>;
  readonly flags: ReadonlyArray<ResolvedFlagOccurrence>;
}): e.Result.Result<Record<string, unknown>, string> {
  const { actionSchema, maybeBaseInput, flags } = input;

  let baseObject: Record<string, unknown> = {};
  if (e.Option.isSome(maybeBaseInput)) {
    if (!isPlainRecord(maybeBaseInput.value)) {
      return e.Result.fail("--input must be a JSON object");
    }
    for (const reserved of SERVER_RESERVED_FIELDS) {
      if (Object.hasOwn(maybeBaseInput.value, reserved)) {
        return e.Result.fail(`--input cannot contain reserved field "${reserved}"`);
      }
    }
    baseObject = { ...maybeBaseInput.value };
  }

  if (actionSchema.mode === "null-wrapper") {
    const maybeFirst = e.Array.head(flags);
    if (e.Option.isSome(maybeFirst)) {
      const { name, maybeRawValue } = maybeFirst.value;
      const onlyParent = flags.length === 1 && name === "parent" && e.Option.exists(maybeRawValue, (value) => value.trim() === "null");
      if (!onlyParent) {
        return e.Result.fail(`unknown flag "--${name}"; this action takes no arguments`);
      }
    }
    const keyCount = Object.keys(baseObject).length;
    if (keyCount > 0 && !(keyCount === 1 && e.Option.exists(e.Record.get(baseObject, "parent"), isJsonNull))) {
      return e.Result.fail("this action takes no arguments");
    }
    return e.Result.succeed({ parent: JSON_NULL });
  }

  if (actionSchema.mode === "flat") {
    return mergeFieldsWithFlags({ actionSchema, base: baseObject, flags });
  }

  // Wrapped mode: `create` ({ spec }), `list` ({ parent }), or `update` ({ id, changes }).
  const { wrapperKey, wrapperValidator, fields, hasId } = actionSchema;
  let maybeBaseId = e.Option.none<unknown>();
  let baseWrapper: Record<string, unknown> = {};

  if (e.Option.isSome(maybeBaseInput)) {
    const hasWrapperKey = Object.hasOwn(baseObject, wrapperKey) && !Object.hasOwn(fields, wrapperKey);
    const allowedTopKeys = hasId ? new Set(["id", wrapperKey]) : new Set([wrapperKey]);
    if (hasWrapperKey && Object.keys(baseObject).every((k) => allowedTopKeys.has(k))) {
      if (hasId) maybeBaseId = e.Record.get(baseObject, "id");
      const rawWrapped = baseObject[wrapperKey];
      if (!isPlainRecord(rawWrapped)) {
        return e.Result.fail(`--input.${wrapperKey} must be a JSON object`);
      }
      baseWrapper = { ...rawWrapped };
    } else if (hasId && !Object.hasOwn(fields, "id")) {
      maybeBaseId = e.Record.get(baseObject, "id");
      baseWrapper = e.Record.remove(baseObject, "id");
    } else {
      baseWrapper = { ...baseObject };
    }
  }

  // Separate top-level `--id` and `--<wrapperKey>` from flattened inner fields.
  let maybeExplicitId = e.Option.none<string>();
  let maybeExplicitWrapper = e.Option.none<Record<string, unknown>>();
  const innerFlags: Array<ResolvedFlagOccurrence> = [];

  for (const occurrence of flags) {
    const { name, maybeRawValue } = occurrence;
    if (SERVER_RESERVED_FIELDS.has(name)) {
      return e.Result.fail(`--${name} is reserved by the organization server and cannot be passed`);
    }
    if (hasId && name === "id") {
      if (e.Option.isSome(maybeExplicitId)) return e.Result.fail("--id was passed more than once");
      if (e.Option.isNone(maybeRawValue)) return e.Result.fail("--id requires a value");
      maybeExplicitId = maybeRawValue;
      continue;
    }
    if (name === wrapperKey && !Object.hasOwn(fields, wrapperKey)) {
      if (e.Option.isSome(maybeExplicitWrapper)) return e.Result.fail(`--${wrapperKey} was passed more than once`);
      if (e.Option.isNone(maybeRawValue)) return e.Result.fail(`--${wrapperKey} requires a JSON object value`);
      const parsed = decodeJson(maybeRawValue.value);
      if (e.Result.isFailure(parsed)) return e.Result.fail(`--${wrapperKey} must be valid JSON`);
      if (!isPlainRecord(parsed.success)) return e.Result.fail(`--${wrapperKey} must be a JSON object`);
      maybeExplicitWrapper = e.Option.some(parsed.success);
      continue;
    }
    innerFlags.push(occurrence);
  }

  const mergedInner = mergeFieldsWithFlags({
    actionSchema,
    base: { ...baseWrapper, ...e.Option.getOrElse(maybeExplicitWrapper, () => ({})) },
    flags: innerFlags,
  });
  if (e.Result.isFailure(mergedInner)) return mergedInner;

  const validatedWrapper = validateValueAgainstValidator(mergedInner.success, wrapperValidator, wrapperKey);
  if (e.Result.isFailure(validatedWrapper)) return e.Result.fail(validatedWrapper.failure);

  if (hasId) {
    const maybeId = e.Option.orElse(maybeExplicitId, () => maybeBaseId);
    if (e.Option.isNone(maybeId)) return e.Result.fail("missing required flag --id");
    const id = maybeId.value;
    if (typeof id !== "string" || id.length === 0) return e.Result.fail("--id must be a non-empty string");
    return e.Result.succeed({ id, [wrapperKey]: validatedWrapper.success });
  }
  return e.Result.succeed({ [wrapperKey]: validatedWrapper.success });
}

/** A flag with the field it sets. */
interface FieldFlag extends FieldName {
  readonly occurrence: ResolvedFlagOccurrence;
}

/** The value the flags naming one field give it: one flag's, or for an array field the values of several. */
function valueOfFieldFlags(flags: e.Array.NonEmptyReadonlyArray<FieldFlag>): e.Result.Result<unknown, string> {
  const {
    cli: fieldName,
    field: { fieldType },
    negated,
    occurrence: { maybeRawValue, fromFileOrStdin },
  } = flags[0];
  const requiresValue = () => e.Result.fail(`--${fieldName} requires a value`);

  if (flags.length > 1) {
    if (flags.some(({ occurrence }) => occurrence.name !== flags[0].occurrence.name)) return e.Result.fail(`--${fieldName} was passed more than once`);
    const maybeElement = arrayElementOf(fieldType);
    if (e.Option.isNone(maybeElement)) return e.Result.fail(`--${fieldName} was passed more than once`);
    const items: Array<unknown> = [];
    for (const { occurrence } of flags) {
      if (e.Option.isNone(occurrence.maybeRawValue)) return requiresValue();
      const coerced = coerceValueForValidator(occurrence.maybeRawValue.value, maybeElement.value, `--${fieldName}`);
      if (e.Result.isFailure(coerced)) return coerced;
      items.push(coerced.success);
    }
    return e.Result.succeed(items);
  }

  if (negated) {
    return e.Option.isSome(maybeRawValue) ? e.Result.fail(`--no-${fieldName} takes no value`) : e.Result.succeed(false);
  }
  if (e.Option.isNone(maybeRawValue)) {
    return validatorAcceptsBoolean(fieldType) ? e.Result.succeed(true) : requiresValue();
  }
  return fromFileOrStdin && validatorExpectsRawString(fieldType)
    ? e.Result.succeed(maybeRawValue.value)
    : coerceValueForValidator(maybeRawValue.value, fieldType, `--${fieldName}`);
}

function mergeFieldsWithFlags(input: {
  readonly actionSchema: ActionInputSchema;
  readonly base: Readonly<Record<string, unknown>>;
  readonly flags: ReadonlyArray<ResolvedFlagOccurrence>;
}): e.Result.Result<Record<string, unknown>, string> {
  const { actionSchema, base, flags } = input;
  const { fields } = actionSchema;
  const knownNames = e.Array.getSomes(Object.keys(fields).map((wire) => findFieldFlag(actionSchema, wire))).map(({ cli }) => cli);
  const valid = (kind: "fields" | "flags") => (knownNames.length > 0 ? `; valid ${kind}: ${knownNames.map((n) => `--${n}`).join(", ")}` : "");
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(base)) {
    if (SERVER_RESERVED_FIELDS.has(key)) {
      return e.Result.fail(`reserved field "${key}" cannot be passed`);
    }
    const maybeField = e.Record.get(fields, key);
    if (e.Option.isNone(maybeField)) return e.Result.fail(`unknown field "${key}"${valid("fields")}`);
    const checked = validateValueAgainstValidator(value, maybeField.value.fieldType, key);
    if (e.Result.isFailure(checked)) return e.Result.fail(checked.failure);
    result[key] = checked.success;
  }

  const fieldFlags: Array<FieldFlag> = [];
  for (const occurrence of flags) {
    if (SERVER_RESERVED_FIELDS.has(occurrence.name)) {
      return e.Result.fail(`--${occurrence.name} is reserved by the organization server and cannot be passed`);
    }
    const maybeFlag = findFieldFlag(actionSchema, occurrence.name);
    if (e.Option.isNone(maybeFlag)) return e.Result.fail(`unknown flag "--${occurrence.name}"${valid("flags")}`);
    fieldFlags.push({ ...maybeFlag.value, occurrence });
  }

  // By field, so repeated array flags work and duplicates on scalars fail.
  for (const [fieldName, group] of Object.entries(e.Array.groupBy(fieldFlags, (flag) => flag.wire))) {
    const value = valueOfFieldFlags(group);
    if (e.Result.isFailure(value)) return e.Result.fail(value.failure);
    result[fieldName] = value.success;
  }

  for (const [fieldName, field] of Object.entries(fields)) {
    if (!Object.hasOwn(result, fieldName) && !field.optional) {
      if (fieldName === "workflow" && actionSchema.workflowInSpec) {
        return e.Result.fail('Missing spec.workflow. Set "workflow" in --spec JSON or inside "spec" in --input JSON. --workflow selects a binding.');
      }
      return e.Result.fail(`missing required flag ${flagLabel(actionSchema, fieldName)}`);
    }
  }

  return e.Result.succeed(result);
}

/** Formats `jive org <organization> connector list` for humans. */
export function formatConnectorList(catalog: DiscoveredCatalog): string {
  if (catalog.connectors.length === 0) {
    return `No connectors installed on ${catalog.organization}.`;
  }
  const defaults = Object.entries(catalog.defaults);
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
      const enabled = connection.enabled.map(({ provider, resourceType }) => {
        const maybeType = resourceTypeOf(connector, provider, resourceType);
        return `${provider}.${e.Option.match(maybeType, { onNone: () => resourceType, onSome: resourceName })}`;
      });
      const enabledText = enabled.length > 0 ? ` (${enabled.join(", ")})` : "";
      const defaultFor = defaults.filter(([, entry]) => entry.connectionId === connection.connectionId).map(([provider]) => provider);
      const defaultText = defaultFor.length > 0 ? ` [default: ${defaultFor.join(", ")}]` : "";
      lines.push(`  ${connection.ref} — ${connection.account.name}${enabledText}${defaultText}`);
    }
  }
  return lines.join("\n");
}
