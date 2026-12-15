import { expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { v } from "convex/values";
import * as e from "effect";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { JIVE_API_AUDIENCE, JiveServerRefused } from "@/modules/jive-server/interface";
import { ManagedOperators } from "@/modules/jive-server/operator";
import { installedOperators } from "@/modules/jive-server/operator-client";
import type { OperatorCall } from "@/modules/jive-server/operator-membership";
import { OperatorRequest, type OperatorReply } from "@/modules/jive-server/operator-protocol";
import type { ResourceIndex } from "./resource-directory";
import type { ResourceCall } from "./resource-protocol";

const organization = "acme";
const binding = { provider: "object-store", type: "bucket", name: "artifacts", connection: "store:second", instance: "assets" };
const provision = {
  idempotent: true, args: { region: v.string() }, requires: "administer",
  returns: v.object({ status: v.literal("ready"), resource: v.object({ id: v.string() }) }),
};
const provider = {
  kind: binding.provider, resourceTypes: { bucket: {
    ...gitHost.resourceTypes.organization, module: "buckets", operations: { provision },
  } },
};
const index: ResourceIndex = {
  organization, bindings: [binding], groups: { categories: [{ kind: binding.provider, connectors: [{
    mount: "store", resourceTypes: [binding.type], connections: [{
      connectionId: binding.connection, enabled: [{ provider: binding.provider, resourceType: binding.type }],
    }],
  }] }] },
};
const request: ResourceCall = { _tag: "Provision", binding, input: { region: "west" } };
const ready = { status: "ready" as const, resource: { id: binding.instance } };
const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");
const argsOf = e.Schema.decodeUnknownSync(e.Schema.JsonObject);
const actionOf = e.Schema.decodeUnknownSync(e.Schema.Struct({ request: e.Schema.JsonObject }));

function fixture(fault = "") {
  const daemon = new ManagedOperators([provider]);
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 600;
  const expiresAt = exp * 1000;
  const url = "https://acme.convex.cloud";
  const session = { sessionToken: "fixture-session", generation: 1, expiresAt };
  const header = encode({ alg: "ES256", typ: "jive-organization-access+jwt", kid: "fixture" });
  const payload = encode({
    iss: JIVE_API_AUDIENCE, aud: "jive-organization-access:" + organization, sub: "account-1", iat, exp,
    membershipExpiresAt: expiresAt, membershipCheck: "A".repeat(43), organization, organizationId: "org-1",
    role: "member", deployment: url,
  });
  const access = { url, expiresAt, bearer: e.Option.some([header, payload, "B".repeat(86)].join(".")) };
  let live = true;
  let reads = 0;
  const dispatched: e.Schema.JsonObject[] = [];
  const probes: string[] = [];
  const call: OperatorCall = function* ({ fn, args }) {
    const path = getFunctionName(fn);
    if (path === "organizations:currentMember") {
      const { membershipCheck, ...current } = argsOf(args);
      return live && membershipCheck === "A".repeat(43) ? current : null;
    }
    const { request: action } = actionOf(args);
    if (action["_tag"] === "Support") {
      const operation = action["operation"];
      probes.push(path + "/" + operation);
      if (fault === "unsupported" && operation === "Provision") return { status: "unsupported" };
      return { status: "supported", version: 1, operation };
    }
    if (path === "namedResources:index" && action["_tag"] === "Index") {
      reads++;
      const changed = (fault === "rebound" && reads > 1) || (fault === "removed" && dispatched.length > 0);
      return { status: "ok", value: changed ? { ...index, bindings: [] } : index };
    }
    if (path !== "namedResources:call") return { status: "refused" };
    dispatched.push(action);
    if (fault === "lost") return yield* new JiveServerRefused({ call: path, reason: "private diagnostic" });
    if (fault === "revoked") live = false;
    if (fault === "wrong") return { status: "ok", value: { ...ready, resource: { id: "elsewhere" } } };
    if (fault === "extra") return { status: "ok", value: { ...ready, token: "private diagnostic" } };
    if (action["_tag"] === "Operation") return { status: "ok", value: { ...ready, status: "found" } };
    return { status: "ok", value: ready };
  };
  const sent: OperatorRequest[] = [];
  const operate = function* (operation: OperatorRequest) {
    sent.push(operation);
    const result = yield* e.Effect.result(e.Effect.gen(() => daemon.execute({
      operation, call, session, access, *isCurrent() { return true; },
    })));
    return e.Result.isSuccess(result) ? result.success : { _tag: "Failure" as const, reason: result.failure };
  };
  const directory = e.Option.getOrThrow(installedOperators({ operate }).maybeResourceDirectory);
  const send = (operation: OperatorRequest): Promise<OperatorReply> => e.Effect.runPromise(e.Effect.gen(() => operate(operation)));
  const select = async () => {
    const reply = await send({ _tag: "ResourceIndex", name: organization });
    if (reply._tag !== "ResourceIndex") throw new Error("Fixture selection failed");
    return { _tag: "CallResource" as const, name: organization, binding: reply.binding, request };
  };
  return { directory, select, session, send, sent, dispatched, probes };
}

test("installed resource operations spend one daemon selection and use the mounted action", async () => {
  const { directory, dispatched, probes, sent } = fixture();
  const call = directory.call!.bind(directory);
  const read: ResourceCall = { _tag: "Operation", operation: "get", binding, input: {} };
  await e.Effect.runPromise(e.Effect.gen(function* () {
    yield* directory.index(organization);
    expect(yield* call({ organization, request })).toEqual(ready);
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => call({ organization, request }))))).toBe(true);
    yield* directory.index(organization);
    expect(yield* call({ organization, request: read })).toEqual({ ...ready, status: "found" });
  }));
  expect(dispatched).toEqual([request, read]);
  expect(probes.filter((path) => path.startsWith("namedResources:call/")))
    .toEqual(["namedResources:call/Provision", "namedResources:call/Operation"]);
  expect(sent.map(({ _tag }) => _tag)).toEqual(["ResourceIndex", "CallResource", "ResourceIndex", "CallResource"]);
  const wire = e.Schema.fromJsonString(OperatorRequest);
  for (const operation of sent) expect(e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(operation))).toEqual(operation);
});

test.each([
  { fault: "new login", calls: 0 }, { fault: "rebound", calls: 0 }, { fault: "forged", calls: 0 },
  { fault: "unsupported", calls: 0 }, { fault: "removed", calls: 1 }, { fault: "lost", calls: 1 },
  { fault: "revoked", calls: 1 }, { fault: "wrong", calls: 1 }, { fault: "extra", calls: 1 },
])("the daemon withholds the result on $fault and cannot replay the same request", async ({ fault, calls }) => {
  const { select, send, session, dispatched } = fixture(fault);
  const selected = await select();
  if (fault === "new login") session.generation++;
  const operation = fault === "forged"
    ? { ...selected, request: { ...request, binding: { ...binding, connection: "store:first" } } } : selected;
  const answer = await send(operation);
  expect(answer._tag).toBe("Failure");
  expect(JSON.stringify(answer)).not.toContain("private diagnostic");
  expect((await send(operation))._tag).toBe("Failure");
  expect(dispatched).toHaveLength(calls);
});
