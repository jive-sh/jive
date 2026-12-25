import { expect, test } from "bun:test";
import { RELAYED_REQUESTS } from "../protocol";
import { relayDecision } from "./relay";

const message = (request: unknown) => JSON.stringify({ protocolVersion: 1, requestId: "r1", request });
const refused = (requestId: string) => ({ _tag: "Refuse", response: { requestId, response: { _tag: "Failed", message: expect.stringContaining("jive-native-host") } } });

test("what the extension sends is relayed as it was", () => {
  for (const _tag of RELAYED_REQUESTS) {
    expect(relayDecision(message({ _tag, challenge: "c" }))).toEqual({ _tag: "Relay", line: message({ _tag, challenge: "c" }) });
  }
});

test("a Provision, a request the extension doesn't send, and an unreadable message are refused and nothing is relayed", () => {
  for (const request of [{ _tag: "WhoAmI" }, { _tag: "Provision", kind: "convex-deployment" }, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, { _tag: "GetOrganizationSshPublicKey", organization: "jive-sh" }, { _tag: "ListCreatablePackages" }, { _tag: ["GetSession"] }, { _tag: " Provision" }, {}, null, "Provision"]) {
    expect(relayDecision(message(request))).toEqual(refused("r1") as never);
  }
  for (const text of ["", "{", "null", "[]", "\"Provision\""]) expect(relayDecision(text)).toEqual(refused("") as never);
});

test("a repeated key, an escaped tag or a line break can't make the daemon read a request this didn't check", () => {
  const repeated = '{"protocolVersion":1,"requestId":"r1","request":{"_tag":"GetSession"},"request":{"_tag":"Provision"}}';
  expect(relayDecision(repeated)).toEqual(refused("r1") as never);
  expect(relayDecision('{"requestId":"r1","request":{"_tag":"GetSession","_tag":"Provision"}}')).toEqual(refused("r1") as never);
  expect(relayDecision('{"requestId":"r1","request":{"_tag":"\\u0050rovision"}}')).toEqual(refused("r1") as never);
  expect(relayDecision('{"requestId":"r1",\n"request":{"_tag":"Provision"}}')).toEqual(refused("r1") as never);
  const twoLines = relayDecision('{"requestId":"r1",\r\n"request":{"_tag":"GetSession","extra":"a\\nb"}}');
  expect(twoLines._tag).toBe("Relay");
  expect(twoLines._tag === "Relay" && twoLines.line.includes("\n")).toBe(false);
  const reversed = relayDecision('{"requestId":"r1","request":{"_tag":"Provision"},"request":{"_tag":"GetSession"}}');
  expect(reversed).toEqual({ _tag: "Relay", line: '{"requestId":"r1","request":{"_tag":"GetSession"}}' });
});
