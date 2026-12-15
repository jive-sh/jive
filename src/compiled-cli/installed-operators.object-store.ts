import * as e from "effect";
import { bucketId, objectStore, type ListObjectsResult } from "jive-abstract-resource-provider-object-store";
import { strict as assert } from "node:assert";
import { OperatorFixture } from "@/modules/jive-server/operator-fixture";
import type { ResourceIndex } from "@/modules/organizations/resource-directory";

export const spec = { account: "acme", location: "default", name: "artifacts" };
const bucket = bucketId.ofParts(spec);
assert(bucket);
export const binding = {
  provider: objectStore.kind, type: "bucket", name: "build-artifacts", connection: "store:second", instance: bucket.id,
};
const enabled = [{ provider: binding.provider, resourceType: binding.type }];
const groups = { categories: [{ kind: binding.provider, connectors: [{
  mount: "store", resourceTypes: [binding.type], connections: [
    { connectionId: "store:first", enabled }, { connectionId: binding.connection, enabled },
  ],
}] }] };

export const firstPage = {
  status: "listed", objects: [{ key: "releases/one.zip", size: 1234 }, { key: "releases/empty", size: 0 }],
  cursor: "opaque+/next%2Fpage==",
} satisfies ListObjectsResult;
export const lastPage = {
  status: "listed", objects: [{ key: "releases/two.zip", size: 5678 }], cursor: null,
} satisfies ListObjectsResult;

const successfulAction = e.Schema.is(e.Schema.Struct({
  status: e.Schema.Literal("success"), value: e.Schema.Struct({ status: e.Schema.Literal("ok") }),
}));
const ok = (value: object) => Response.json({ status: "success", value: { status: "ok", value } });

export class ObjectStoreFixture extends OperatorFixture {
  registered = true;
  malformed = false;

  // Keep the existing credential checks, membership challenges, probes and refusals. Only replace
  // successful tenant data for the serial requests from the installed CLI.
  readonly fetchBucket: typeof globalThis.fetch = Object.assign(async (...args: Parameters<typeof globalThis.fetch>) => {
    const next = this.calls.length;
    const response = await this.fetch(...args);
    const call = this.calls[next];
    if (!call || call.request["_tag"] === "Support" || !successfulAction(await response.clone().json())) return response;
    if (call.path === "namedResources:index" && call.request["_tag"] === "Index") {
      return ok({ organization: "acme", bindings: this.registered ? [binding] : [], groups } satisfies ResourceIndex);
    }
    if (call.path !== "namedResources:call" || call.request["_tag"] !== "Operation" ||
        call.request["operation"] !== "listObjects" || !this.registered || !e.Equal.equals(call.request["binding"], binding)) {
      this.violations.push("unexpected bucket operation");
      return response;
    }
    if (this.malformed) {
      const url = "https://private-download.invalid/one.zip?X-Amz-Signature=fixture-private-signature";
      return ok({ ...firstPage, objects: [{ key: "releases/private.zip", size: 1, url }] });
    }
    const input = call.request["input"];
    if (e.Equal.equals(input, { prefix: "releases/" })) return ok(firstPage);
    if (e.Equal.equals(input, { prefix: "releases/", cursor: firstPage.cursor })) return ok(lastPage);
    this.violations.push("unexpected listObjects input");
    return Response.json({ status: "success", value: { status: "refused" } });
  }, { preconnect() {} });
}
