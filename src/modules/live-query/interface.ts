import * as e from "effect";
import type { EffectGen } from "effective-modules";

/** Why a live query gave no answer: the deployment's refusal or error, in words that carry no credential. */
export class LiveQueryFailed extends e.Data.TaggedError("LiveQueryFailed")<{ readonly reason: string }> {}

/**
 * A query on a Convex deployment, watched live for one caller's wait: `jive-daemon` holds one while the installed
 * skill-sync waits for its next task (`AwaitOrganizationWorkerQuery`), so the worker needn't ask on a timer.
 */
export interface ILiveQuery {
  /**
   * The query's first answer, as JSON, that differs from `maybeSkipJson`, or none once the clock reaches `untilMs`. The
   * subscription lives only as long as the call: it ends when the call returns, fails or is interrupted, and only the
   * newest answer is ever held. `args` are plain JSON, as a worker sends them.
   */
  nextDifferent(input: {
    readonly url: string;
    readonly path: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly maybeSkipJson: e.Option.Option<string>;
    readonly untilMs: number;
  }): EffectGen<e.Option.Option<string>, LiveQueryFailed>;
}
