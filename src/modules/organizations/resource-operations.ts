import type { GenericValidator, PropertyValidators } from "convex/values";
import * as e from "effect";
import type { OperationDefinition, ResourceTypeDefinition } from "jive-abstract-connector";
import { validResourceFunction } from "./resource-input";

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
    if (!Object.hasOwn(standard, name) && validResourceFunction(name) && type.permissions.includes(operation.requires)) {
      operations.set(name, operation);
    }
  }
  return operations;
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
