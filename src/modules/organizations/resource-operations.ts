import type { GenericValidator, PropertyValidators } from "convex/values";
import * as e from "effect";
import type { OperationDefinition, ResourceTypeDefinition } from "jive-abstract-connector";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { objectStore } from "jive-abstract-resource-provider-object-store";
import { validResourceFunction } from "./resource-input";
import type { ResolvedResource } from "./resource-directory";
import { listingInput, type ResourceCall } from "./resource-protocol";

type ProviderOperation = Pick<OperationDefinition, "args" | "requires">;

/** Discovery describes the provider interface. A declared permission is never evidence that the caller holds it. */
export function resourceOperations(type: ResourceTypeDefinition): ReadonlyMap<string, ProviderOperation> {
  const standard = {
    create: { spec: type.spec },
    get: {},
    list: { parent: type.parent },
    update: { changes: type.changes },
    remove: {},
  } satisfies Record<keyof ResourceTypeDefinition["requires"], PropertyValidators>;
  const operations = new Map<string, ProviderOperation>();
  for (const name of e.Struct.keys(standard)) {
    const requires = type.requires[name];
    if (!Object.hasOwn(type.operations, name) && type.permissions.includes(requires)) {
      operations.set(name, { args: standard[name], requires });
    }
  }
  for (const [name, operation] of Object.entries(type.operations)) {
    // The same text can identify an instance and a creation parent. A binding names only the instance.
    if ("authorizeAt" in operation && operation.authorizeAt === "createdIn") continue;
    if (!Object.hasOwn(standard, name) && validResourceFunction(name) && type.permissions.includes(operation.requires)) {
      operations.set(name, operation);
    }
  }
  return operations;
}

/** Proposal. The provider must distinguish repeatable provisioning from an ordinary create. */
export const idempotentProvision = (operation: ProviderOperation) =>
  Object.hasOwn(operation, "idempotent") && Reflect.get(operation, "idempotent") === true;

export function callableOperation({ selected, operation }: {
  readonly selected: ResolvedResource;
  readonly operation: string;
}) {
  const { provider, type, repository } = selected.binding;
  return allowedOperation({ provider, type, module: selected.type.module, repository: !!repository, operation });
}

function allowedOperation({ provider, type, module, repository, operation }: {
  readonly provider: string;
  readonly type: string;
  readonly module: string;
  readonly repository: boolean;
  readonly operation: string;
}) {
  // The bucket provider also maps mutations and signed downloads to read.
  if (provider === objectStore.kind) {
    return type === "bucket" && module === objectStore.resourceTypes.bucket.module &&
      operation === "listObjects";
  }
  if (repository) return operation === "get";
  if (operation === "list" || (module === "sites" && (operation === "publish" || operation === "publication"))) {
    return false;
  }
  return true;
}

/** Offline help has a provider and its possible types, but no organization's binding or grants. */
export function operationsForType({ provider, type, definition }: {
  readonly provider: string;
  readonly type: string;
  readonly definition: ResourceTypeDefinition;
}) {
  const repository = provider === gitHost.kind && type === "repository";
  return new Map([...resourceOperations(definition)].filter(([operation, declared]) =>
    allowedOperation({ provider, type, module: definition.module, repository, operation }) &&
    (operation !== "provision" || idempotentProvision(declared))));
}

/** Match the provider contract before sending a request. The organization repeats these checks on its own definitions. */
export function boundResourceCall({ selected, operation, input }: {
  readonly selected: ResolvedResource;
  readonly operation: string;
  readonly input: e.Schema.JsonObject;
}): e.Option.Option<ResourceCall> {
  const { binding, type } = selected;
  if (binding.repository || !callableOperation({ selected, operation })) return e.Option.none();
  if (binding.provider === objectStore.kind && e.Option.isNone(listingInput(input))) return e.Option.none();
  const declared = resourceOperations(type).get(operation);
  if (!declared || !validResourceArguments({ args: declared.args, input })) return e.Option.none();
  if (operation === "provision") {
    if (!idempotentProvision(declared)) return e.Option.none();
    return e.Option.some({ _tag: "Provision", binding, input });
  }
  return e.Option.some({ _tag: "Operation", binding, operation, input });
}

const object = e.Schema.is(e.Schema.JsonObject);

/** Check only JSON arguments here. Convex and the connector still own ID validation, grants and reach. */
export function validResourceArguments({ args, input }: {
  readonly args: PropertyValidators;
  readonly input: e.Schema.JsonObject;
}): boolean {
  return Object.keys(input).every((key) => Object.hasOwn(args, key)) &&
    Object.entries(args).every(([key, validator]) => Object.hasOwn(input, key)
      ? matches({ validator, value: input[key]! })
      : validator.isOptional === "optional");
}

function matches({ validator, value }: { readonly validator: GenericValidator; readonly value: e.Schema.Json }): boolean {
  switch (validator.kind) {
    case "string": return typeof value === "string";
    case "boolean": return typeof value === "boolean";
    case "float64": return typeof value === "number" && Number.isFinite(value);
    case "null": return value === null;
    case "literal": return value === validator.value;
    case "union": return validator.members.some((member) => matches({ validator: member, value }));
    case "array": return Array.isArray(value) && value.every((entry) => matches({ validator: validator.element, value: entry }));
    case "object": return object(value) && validResourceArguments({ args: validator.fields, input: value });
    case "record": return object(value) && Object.entries(value).every(([key, entry]) =>
      matches({ validator: validator.key, value: key }) && matches({ validator: validator.value, value: entry }));
    case "any": return true;
    default: return false;
  }
}
