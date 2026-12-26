import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { CredentialRefused, type INpmCredentialPoster } from "./interface";

const REASON = "Jive can't accept npm credentials on the daemon socket yet: which Jive service takes them is still being decided";

/** The daemon's poster until that decision: never posts, and reports why it is not ready. */
export class NpmCredentialPosterNotDecidedImpl extends implementing(modules.npmCredentialPoster) implements INpmCredentialPoster {
  *unavailableBecause(): EffectGen<e.Option.Option<string>> {
    return e.Option.some(REASON);
  }

  *postNpmCredential(): EffectGen<void, CredentialRefused> {
    return yield* new CredentialRefused({ reason: REASON });
  }
}
