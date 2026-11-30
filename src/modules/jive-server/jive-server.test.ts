import { expect, test } from "bun:test";
import * as e from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import { version } from "../../../package.json";
import { modules } from "@/modules";
import { JiveServerImpl } from "./impl";

test("a machine's sign-in request says which version of jive makes it", async () => {
  const sent: Array<unknown> = [];
  const server = e.Layer.succeed(HttpClient.HttpClient, HttpClient.make((request) => {
    if (request.body._tag === "Uint8Array") sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));
    const opened = { requestId: "r", claimSecret: "c", loginUrl: "https://jive.sh/login?request=r", expiresAt: 1, approvalDevices: 0 };
    return e.Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ status: "opened", request: opened })));
  }));
  await e.Effect.runPromise(e.pipe(
    effunct(function* () {
      const jiveServer = yield* modules.jiveServer;
      return yield* jiveServer.openMachineSignInRequest({
        previousSession: e.Option.none(),
        machine: { publicKey: "key", osName: "This computer", keyStorage: "file" },
        signedAt: 1,
        signature: "signature",
        callers: [{ programs: ["jive login"] }],
      });
    })(),
    e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provide(server))),
  ));
  expect(sent).toEqual([{
    machine: { publicKey: "key", osName: "This computer", keyStorage: "file" },
    signedAt: 1,
    signature: "signature",
    callers: [{ programs: ["jive login"] }],
    jiveVersion: version,
  }]);
});
