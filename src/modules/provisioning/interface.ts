import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { NamedPipeline } from "@/modules/jive-server/interface";

/**
 * Making sure a resource instance exists, through `@jive-sh/server`'s `provision`: the one way any caller, a deploy
 * hook included, provisions a resource. A deploy job asks with its pipeline session; anywhere else a person asks through
 * `jive-daemon`, which holds their session, naming the pipeline that will use the instance. The caller names the kind (the abstract, e.g. `connector-package-registry`)
 * and the instance; the organization's one configured implementation does the work.
 */

/** Provisioning did not finish; nothing that depends on the instance should run. `reason` never holds a token. */
export class ProvisionFailed extends e.Data.TaggedError("ProvisionFailed")<{ readonly reason: string }> {}

export interface IProvisioning {
  /**
   * Waits while another caller provisions the same instance (as long as the server says, for up to 10 minutes), and
   * fails on a refusal or when the outside system needs a person, naming its page. Answers the instance's id and its
   * outputs, which may be secret and are never logged. A person is refused before anything is asked unless standard
   * output is a pipe, so a credential is made only for a program that reads it.
   */
  ensure(input: {
    readonly kind: string;
    readonly instance: unknown;
    /** The pipeline a person provisions for; a deploy job names none. */
    readonly maybePipeline: e.Option.Option<NamedPipeline>;
  }): EffectGen<{ readonly instanceId: string; readonly outputs: Readonly<Record<string, string>> }, ProvisionFailed>;
}
