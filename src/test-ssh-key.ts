import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { sshString } from "@/modules/signing-agent/protocol";

const algorithm = sshString(new TextEncoder().encode("ssh-ed25519"));

/** For tests: an ed25519 key made here that signs as the server does with a sealed one, in SSH's encoding. */
export async function makeSshKey(comment: string) {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in pair)) throw new Error("ed25519 makes a pair of keys");
  const { publicKey, privateKey } = pair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  const keyBlob = new Uint8Array([...algorithm, ...sshString(raw)]);
  return {
    keyBlob,
    publicKeyLine: `ssh-ed25519 ${Buffer.from(keyBlob).toString("base64")} ${comment}`,
    /** `string "ssh-ed25519" || string <signature>`. */
    *sign(data: Uint8Array): EffectGen<Uint8Array> {
      const signature = yield* e.Effect.promise(() => crypto.subtle.sign("Ed25519", privateKey, Uint8Array.from(data)));
      return new Uint8Array([...algorithm, ...sshString(new Uint8Array(signature))]);
    },
  };
}
