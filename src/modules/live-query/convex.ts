import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { LiveQueryFailed, type ILiveQuery } from "./interface";

/** What a subscription tells its watcher: each answer, as JSON, and a failure that ends it. */
export interface Watcher {
  readonly onAnswer: (json: string) => void;
  readonly onFailure: (reason: string) => void;
}
/** Starts one subscription, answering how to end it. */
export type Subscribe = (watcher: Watcher) => () => void;

/**
 * The first answer of the subscription `subscribe` starts that differs from `maybeSkipJson`. The subscription ends as
 * soon as that answer or a failure arrives, or the wait is interrupted, and an answer equal to the skipped one is
 * dropped as it arrives, so nothing but the subscription itself is held while it runs.
 */
export const nextDifferentAnswer = (subscribe: Subscribe, maybeSkipJson: e.Option.Option<string>): e.Effect.Effect<string, LiveQueryFailed> =>
  e.Effect.callback<string, LiveQueryFailed>((resume) => {
    let isDone = false;
    let unsubscribe = (): void => {};
    const finish = (result: e.Effect.Effect<string, LiveQueryFailed>): void => {
      if (isDone) return;
      isDone = true;
      unsubscribe();
      resume(result);
    };
    const end = subscribe({
      onAnswer: (json) => {
        if (!e.Option.contains(maybeSkipJson, json)) finish(e.Effect.succeed(json));
      },
      onFailure: (reason) => finish(e.Effect.fail(new LiveQueryFailed({ reason }))),
    });
    unsubscribe = end;
    // A subscription can answer before it hands back how to end it.
    if (isDone) end();
    return e.Effect.sync(() => {
      isDone = true;
      end();
    });
  });

/** An answer as JSON, or none for one JSON can't hold. */
const encodeAnswer = e.Schema.encodeOption(e.Schema.fromJsonString(e.Schema.Unknown));

/** A deployment can echo request data in any error field. Only a known tag selects local wording. */
const WorkerRefusal = e.Schema.Struct({ data: e.Schema.Struct({ tag: e.Schema.Literal("WorkerRefused") }) });
export const liveQueryFailureReason = (error: Error): string =>
  e.Option.match(e.Schema.decodeUnknownOption(WorkerRefusal)(error), {
    onNone: () => "The live worker query failed. Check the organization server and retry.",
    onSome: () => "WorkerRefused: The organization refused the live query. Check worker access and support for live queries.",
  });

/** A live query over Convex's WebSocket client: one client per wait, closed with it. */
export class ConvexLiveQueryImpl extends implementing(modules.liveQuery) implements ILiveQuery {
  *nextDifferent({ url, path, args, maybeSkipJson, untilMs }: Parameters<ILiveQuery["nextDifferent"]>[0]): EffectGen<e.Option.Option<string>, LiveQueryFailed> {
    const now = yield* e.Clock.currentTimeMillis;
    const query = makeFunctionReference<"query">(path);
    return yield* e.Effect.scoped(
      e.Effect.gen(function* () {
        const client = yield* e.Effect.acquireRelease(
          e.Effect.sync(() => new ConvexClient(url, { logger: false, unsavedChangesWarning: false })),
          (opened) => e.Effect.promise(() => opened.close()),
        );
        const subscribe: Subscribe = ({ onAnswer, onFailure }) =>
          client.onUpdate(
            query,
            args,
            (value: unknown) =>
              e.Option.match(encodeAnswer(value), {
                onNone: () => onFailure(`${path} answered what is no JSON`),
                onSome: onAnswer,
              }),
            (error) => onFailure(liveQueryFailureReason(error)),
          );
        return yield* e.Effect.timeoutOption(nextDifferentAnswer(subscribe, maybeSkipJson), e.Duration.millis(Math.max(0, untilMs - now)));
      }),
    );
  }
}
