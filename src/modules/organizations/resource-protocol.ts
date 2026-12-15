import * as e from "effect";

// Proposal. The daemon compares this observation with its session-bound index before issuing a call.
// The organization resolves the target again. Neither endpoint accepts a destination or caller.
const Binding = e.Schema.Struct({
  provider: e.Schema.NonEmptyString, name: e.Schema.NonEmptyString, type: e.Schema.NonEmptyString,
  instance: e.Schema.NonEmptyString, connection: e.Schema.NonEmptyString,
});
const reserved = new Set([
  "caller", "connection", "connectionId", "id", "parts", "ctx", "immutableIds", "token", "sessionToken", "accessToken",
  "module", "function", "__proto__", "constructor", "prototype",
]);
export const ResourceArguments = e.Schema.JsonObject.check(
  e.Schema.makeFilter((input) => Object.keys(input).every((key) => !reserved.has(key))),
);
export const ResourceFunction = e.Schema.String.check(
  e.Schema.isPattern(/^[A-Za-z][A-Za-z0-9]{0,60}$/),
  e.Schema.makeFilter((word) => !Object.hasOwn(Object.prototype, word)),
);
export const ResourceCall = e.Schema.Union([
  e.Schema.TaggedStruct("Operation", {
    binding: Binding, input: ResourceArguments,
    operation: ResourceFunction.check(e.Schema.makeFilter((word) => word !== "provision" && word !== "list")),
  }),
  e.Schema.TaggedStruct("Provision", { binding: Binding, input: ResourceArguments }),
]);
export type ResourceCall = typeof ResourceCall.Type;

const objectText = e.Schema.String.check(e.Schema.makeFilter((text) =>
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|https?:\/\//iu.test(text)));
const cursor = objectText.check(e.Schema.makeFilter((text) => text.trim().length > 0));
export const listingInput = e.Schema.decodeUnknownOption(e.Schema.Struct({
  prefix: objectText, cursor: e.Schema.optionalKey(cursor),
}), { onExcessProperty: "error" });
const ObjectListing = e.Schema.Struct({
  status: e.Schema.Literal("listed"),
  objects: e.Schema.Array(e.Schema.Struct({ key: objectText.check(e.Schema.isNonEmpty()), size: e.Schema.Natural })),
  cursor: e.Schema.NullOr(cursor),
});
export const ResourceResult = e.Schema.Union([
  // Encode the complete page before considering the status-only result of other providers.
  ObjectListing,
  e.Schema.Struct({
    status: e.Schema.Literals(["ready", "found"]),
    resource: e.Schema.optionalKey(e.Schema.Struct({ id: e.Schema.NonEmptyString })),
  }),
  e.Schema.Struct({ status: e.Schema.Literals(["listed", "missing", "removed"]) }),
  e.Schema.Struct({ status: e.Schema.Literal("inProgress"), retryAfterSeconds: e.Schema.Finite.check(e.Schema.isGreaterThanOrEqualTo(0)) }),
]);
export type ResourceResult = typeof ResourceResult.Type;
const decode = e.Schema.decodeUnknownOption(ResourceResult, { onExcessProperty: "error" });

/** Never print provider diagnostics or accept a successful result for a different resource. */
export function resourceResult({ request, value }: { readonly request: ResourceCall; readonly value: unknown }) {
  return e.Option.filter(decode(value), (reply) => {
    const operation = request._tag === "Provision" ? "provision" : request.operation;
    if (request.binding.provider === "object-store") {
      const input = listingInput(request.input);
      if (e.Option.isNone(input)) return false;
      const { prefix, cursor } = input.value;
      return request.binding.type === "bucket" && operation === "listObjects" && "objects" in reply &&
        reply.cursor !== cursor && reply.objects.every(({ key }) => key.startsWith(prefix));
    }
    if ("objects" in reply) return false;
    if (reply.status === "missing") return operation !== "provision" && operation !== "create";
    if (reply.status === "inProgress") return operation !== "get" && operation !== "remove";
    if (operation === "remove") return reply.status === "removed";
    if (operation === "get") return reply.status === "found" && reply.resource?.id === request.binding.instance;
    if (operation === "create" || operation === "update" || operation === "provision") {
      return reply.status === "ready" && reply.resource?.id === request.binding.instance;
    }
    return reply.status === "listed" || ((reply.status === "found" || reply.status === "ready") && !reply.resource);
  });
}
