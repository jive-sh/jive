import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { liveQueryFailureReason, nextDifferentAnswer, type Subscribe, type Watcher } from "./convex";
import { LiveQueryFailed } from "./interface";

/** A subscription the test drives: the watcher it was given, and whether it is still open. */
const driven = () => {
  const state = { maybeWatcher: e.Option.none<Watcher>(), open: false, starts: 0 };
  const subscribe: Subscribe = (watcher) => {
    state.maybeWatcher = e.Option.some(watcher);
    state.open = true;
    state.starts += 1;
    return () => {
      state.open = false;
    };
  };
  const watcher = () => e.Option.getOrThrow(state.maybeWatcher);
  return { state, subscribe, watcher };
};

test("a live worker refusal uses only a known tag and never repeats the deployment's text", () => {
  const error = (tag: string) => Object.assign(new Error("private request"), { data: { tag, message: "private detail", extra: "private response" } });
  expect(liveQueryFailureReason(error("WorkerRefused"))).toBe(
    "WorkerRefused: The organization refused the live query. Check worker access and support for live queries.",
  );
  const fallback = "The live worker query failed. Check the organization server and retry.";
  expect(liveQueryFailureReason(error("private tag"))).toBe(fallback);
  expect(liveQueryFailureReason(new Error("private request"))).toBe(fallback);
});

describe("the next answer of a live query", () => {
  test("is the first that differs from the one skipped, and the subscription ends with it", async () => {
    const { state, subscribe, watcher } = driven();
    const answer = e.Effect.runPromise(nextDifferentAnswer(subscribe, e.Option.some("[]")));
    await Bun.sleep(0);
    watcher().onAnswer("[]");
    watcher().onAnswer('["f1"]');
    watcher().onAnswer('["f2"]');
    expect(await answer).toBe('["f1"]');
    expect(state).toMatchObject({ open: false, starts: 1 });
  });

  test("is the first answer at all when none is skipped", async () => {
    const { subscribe, watcher } = driven();
    const answer = e.Effect.runPromise(nextDifferentAnswer(subscribe, e.Option.none()));
    await Bun.sleep(0);
    watcher().onAnswer("[]");
    expect(await answer).toBe("[]");
  });

  test("is an answer given while the subscription was still starting", async () => {
    let open = false;
    const subscribe: Subscribe = (watcher) => {
      open = true;
      watcher.onAnswer('["f1"]');
      return () => {
        open = false;
      };
    };
    expect(await e.Effect.runPromise(nextDifferentAnswer(subscribe, e.Option.none()))).toBe('["f1"]');
    expect(open).toBe(false);
  });

  test("fails with the deployment's reason, and the subscription ends", async () => {
    const { state, subscribe, watcher } = driven();
    const answer = e.Effect.runPromise(e.Effect.flip(nextDifferentAnswer(subscribe, e.Option.none())));
    await Bun.sleep(0);
    watcher().onFailure("WorkerRefused: no");
    expect(await answer).toEqual(new LiveQueryFailed({ reason: "WorkerRefused: no" }));
    expect(state.open).toBe(false);
  });

  test("ends its subscription when the wait is interrupted", async () => {
    const { state, subscribe } = driven();
    const fiber = e.Effect.runFork(nextDifferentAnswer(subscribe, e.Option.none()));
    await Bun.sleep(0);
    expect(state.open).toBe(true);
    await e.Effect.runPromise(e.Fiber.interrupt(fiber));
    expect(state.open).toBe(false);
  });
});
