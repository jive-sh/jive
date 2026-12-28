import type { EffectGen } from "effective-modules";

/** The signing agent holds only public keys. Each organization signs with its own private key. */
export interface ISigningAgent {
  /** Answers one agent message (without its length prefix). Anything it cannot do is answered with a failure. */
  answer(message: Uint8Array): EffectGen<Uint8Array>;
}
