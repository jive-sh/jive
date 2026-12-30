import type { EffectGen } from "effective-modules";
import type { CompletionIndex } from "@/modules/jive-server/completion";
import type { CompletionRequest, CompletionSnapshot } from "./schema";

export interface ICompletionCache {
  /** Reading for completion never fetches, signs in, renews a session or waits for a refresh. */
  publicIndex(): EffectGen<CompletionIndex>;
  /** Only for the verified CLI. A session mismatch suppresses all private data. */
  snapshot(input: CompletionRequest): EffectGen<CompletionSnapshot>;
  /** Invalidate private data and wake the background refresh on a sign-in or sign-out. */
  sessionChanged(): EffectGen<void>;
  /** Reload the public index from disk at startup. Organization data stays exclusively in memory. */
  watch(): EffectGen<never>;
}
