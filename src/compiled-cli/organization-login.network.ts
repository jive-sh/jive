import { convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { strict as assert } from "node:assert";
import { WhoamiNetwork } from "@/modules/extension-daemon/installed-whoami.network";
import type { OpenedSignInRequest } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { sshString } from "@/modules/signing-agent/protocol";

const machine = { publicKey: "fixture-machine", osName: "fixture", keyStorage: "file" } as const;
const signature = (message: string) => "fixture-signature-" + Buffer.from(message).toString("base64url");
export const identity = MachineIdentityImpl.mockLayer({
  *describe() { return machine; },
  *sign(message) { return signature(message); },
});

const decodeOpen = e.Schema.decodeUnknownSync(e.Schema.Struct({
  machine: e.Schema.JsonObject, signedAt: e.Schema.Int, signature: e.Schema.String,
  previousSessionToken: e.Schema.optionalKey(e.Schema.String),
}));
const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(Buffer.from("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");

export class LoginNetwork extends WhoamiNetwork {
  override keys = [
    { organization: "studio", organizationId: "org-1", publicKey: publicKey(1) },
    { organization: "dance", organizationId: "org-2", publicKey: publicKey(2) },
  ];
  readonly loginUrl = "https://fixture.invalid/login";
  private pending = e.Option.none<OpenedSignInRequest>();

  // Approve only a claim signed for the request the daemon just opened. All subsequent requests
  // go through the same core and tenant credential checks as the installed whoami test.
  readonly fetchLogin: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "error");
    if (request.url === convexSiteUrl + "/sign-in-requests") {
      assert(e.Option.isNone(this.pending));
      assert(!request.headers.has("authorization"));
      const body = decodeOpen(await request.json());
      assert.deepEqual(body.machine, machine);
      assert.equal(body.previousSessionToken, undefined);
      assert.equal(body.signature, signature("jive-sign-in-open\n" + machine.publicKey + "\n" + body.signedAt));
      const opened = {
        requestId: crypto.randomUUID(), claimSecret: "fixture-claim-" + crypto.randomUUID(),
        loginUrl: this.loginUrl, expiresAt: Date.now() + 60_000, approvalDevices: 0,
      };
      this.pending = e.Option.some(opened);
      this.calls.push("open");
      return Response.json({ status: "opened", request: opened });
    }
    if (e.Option.isSome(this.pending)) {
      const { requestId, claimSecret } = this.pending.value;
      assert.equal(request.url, convexUrl + "/api/action");
      assert(!request.headers.has("authorization"));
      assert.deepEqual(await request.json(), {
        path: "signInRequests:claim", format: "convex_encoded_json",
        args: { requestId, claimSecret, signature: signature("jive-sign-in-claim\n" + requestId) },
      });
      this.pending = e.Option.none();
      this.calls.push("signInRequests:claim");
      return Response.json({ status: "success", value: { status: "approved", ...this.login } });
    }
    return this.fetch(request);
  }, { preconnect() {} });
}
