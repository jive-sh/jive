import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { IOSPlatform } from "jive-abstract-library";
import type { ISession } from "./interface";

/** CI markers exclude personal credentials. None of these markers grants a job access. */
export function* isCiContext(os: IOSPlatform, session: Pick<ISession, "currentPipeline">): EffectGen<boolean> {
  return (
    e.Option.contains(yield* os.readEnv("GITHUB_ACTIONS"), "true") ||
    e.Option.isSome(yield* os.readEnv("ACTIONS_ID_TOKEN_REQUEST_URL")) ||
    e.Option.isSome(yield* os.readEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN")) ||
    e.Option.isSome(yield* session.currentPipeline())
  );
}
