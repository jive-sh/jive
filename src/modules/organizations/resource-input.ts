import * as e from "effect";
import { ABSTRACT_NAME_PREFIX, isAbstractName } from "@/modules/abstracts/new-package";
import { MemberOrganizationName } from "./repository";

export const validResourceOrganization = e.Schema.is(MemberOrganizationName.check(e.Schema.isTrimmed()));
export const ResourceName = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/));
export const ProviderName = e.Schema.NonEmptyString.check(e.Schema.makeFilter((word) =>
  !word.startsWith(ABSTRACT_NAME_PREFIX) && !word.startsWith("resource-provider-") && !word.startsWith("jive-resource-provider-") &&
  isAbstractName(ABSTRACT_NAME_PREFIX + word)));
const Target = e.Schema.Struct({ provider: ProviderName, name: ResourceName });
export type ResourceTarget = typeof Target.Type;
const decodeTarget = e.Schema.decodeUnknownOption(Target);

export function resourceTarget(word: string): e.Option.Option<ResourceTarget> {
  const [provider, name, extra] = word.split(".");
  return extra === undefined ? decodeTarget({ provider, name }) : e.Option.none();
}

// The organization's dispatcher accepts one function name, never a module path.
export const validResourceFunction = e.Schema.is(e.Schema.String.check(
  e.Schema.isPattern(/^[A-Za-z][A-Za-z0-9]{0,60}$/),
  e.Schema.makeFilter((word) => !Object.hasOwn(Object.prototype, word)),
));

const fromJson = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Json));
const object = e.Schema.is(e.Schema.JsonObject);
const reserved = new Set([
  "caller", "connection", "connectionId", "id", "parts", "ctx", "immutableIds", "token", "sessionToken", "accessToken",
  "module", "function", "__proto__", "constructor", "prototype",
]);

/** Keep the raw flag and parser diagnostics out of errors. The binding supplies the instance and connection. */
export function resourceInput(maybeText: e.Option.Option<string>): e.Option.Option<e.Schema.JsonObject> {
  if (e.Option.isNone(maybeText)) return e.Option.some({});
  const maybeInput = fromJson(maybeText.value);
  if (e.Option.isNone(maybeInput) || !object(maybeInput.value) || Object.keys(maybeInput.value).some((key) => reserved.has(key))) {
    return e.Option.none();
  }
  return e.Option.some(maybeInput.value);
}
