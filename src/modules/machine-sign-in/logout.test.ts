import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { SignInClaim } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { MachineSignInImpl } from "./impl";

test("logout waits for an approved claim's rename, fails its waiter and removes the result", async () => {
  const home = mkdtempSync(path.join(process.env["HOME"]!, "claim-"));
  const { sessionFile } = jiveHomePaths(home);
  const writing = e.Deferred.makeUnsafe<void>();
  const resume = e.Deferred.makeUnsafe<void>();
  const layer = e.pipe(
    MachineSignInImpl.Layer,
    e.Layer.provideMerge(MachineIdentityImpl.mockLayer({
      *describe() { return { publicKey: "fixture", keyStorage: "file" as const, osName: "fixture" }; },
      *sign() { return "fixture-signature"; },
    })),
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({
      *openMachineSignInRequest() {
        return { requestId: "fixture", claimSecret: "fixture", loginUrl: "https://example.invalid", expiresAt: Date.now() + 60_000, approvalDevices: 0 };
      },
      *claimSignInRequest() {
        return SignInClaim.Approved({ session: { sessionToken: "fixture", expiresAt: Date.now() + 60_000 } });
      },
    })),
    e.Layer.provideMerge(platformWithHome(home)),
  );

  let renamed = false;
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const machine = yield* modules.machineSignIn;
      yield* machine.startOrJoin({ programs: ["fixture"] });
      yield* e.Deferred.await(writing);
      const waiter = yield* e.Effect.forkChild(e.Effect.result(e.Effect.gen(() => machine.awaitEnd())), { startImmediately: true });
      const logout = yield* e.Effect.forkChild(e.Effect.gen(() => machine.signOut()), { startImmediately: true });
      const result = yield* e.Fiber.join(waiter);
      const stillWaiting = logout.pollUnsafe() === undefined;
      yield* e.Deferred.succeed(resume, undefined);
      yield* e.Fiber.join(logout);
      expect(e.Result.isFailure(result) && result.failure.reason).toBe("the sign-in was cancelled");
      expect(stillWaiting).toBe(true);
      expect(renamed).toBe(true);
      expect(existsSync(sessionFile)).toBe(false);
      expect(yield* machine.waiting()).toEqual(e.Option.none());
    }),
    e.Effect.provide(layer),
    e.Effect.updateService(e.FileSystem.FileSystem, (fs) => ({
      ...fs,
      rename: (from, to) => e.Effect.gen(function* () {
        yield* e.Deferred.succeed(writing, undefined);
        yield* e.Deferred.await(resume);
        yield* fs.rename(from, to);
        renamed = true;
      }),
    })),
    e.Effect.provide(BunServices.layer),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
});

test.each([
  { stage: "open" }, { stage: "join" }, { stage: "claim" },
])("logout removes the session before a stalled $stage can finish", async ({ stage }) => {
  const home = mkdtempSync(path.join(process.env["HOME"]!, "cancel-"));
  const { sessionFile } = jiveHomePaths(home);
  const paused = e.Deferred.makeUnsafe<void>();
  const resume = e.Deferred.makeUnsafe<void>();
  const finished = e.Deferred.makeUnsafe<void>();
  const entered = e.Deferred.makeUnsafe<void>();
  const opens: string[] = [];
  const joins: string[] = [];
  let claims = 0;
  // Even a transport that cannot abort must not keep logout waiting for a server response.
  const stall = e.Effect.uninterruptible(e.Effect.gen(function* () {
    yield* e.Deferred.succeed(paused, undefined);
    yield* e.Deferred.await(resume);
    yield* e.Deferred.succeed(finished, undefined);
  }));
  const layer = e.pipe(
    MachineSignInImpl.Layer,
    e.Layer.provideMerge(MachineIdentityImpl.mockLayer({
      *describe() { return { publicKey: "fixture", keyStorage: "file" as const, osName: "fixture" }; },
      *sign() { return "fixture-signature"; },
    })),
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({
      *openMachineSignInRequest({ callers }) {
        opens.push(...callers.flatMap(({ programs }) => programs));
        if (stage === "open") yield* stall;
        return { requestId: "fixture", claimSecret: "fixture", loginUrl: "https://example.invalid", expiresAt: Date.now() + 60_000, approvalDevices: 0 };
      },
      *addSignInCaller({ caller }) {
        joins.push(...caller.programs);
        if (stage === "join") yield* stall;
        return true;
      },
      *claimSignInRequest() {
        claims++;
        yield* e.Deferred.succeed(entered, undefined);
        if (stage !== "claim") return yield* e.Effect.never;
        yield* stall;
        return SignInClaim.Approved({ session: { sessionToken: "late-claim", expiresAt: Date.now() + 60_000 } });
      },
    })),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const sessions = yield* modules.session;
      const machine = yield* modules.machineSignIn;
      yield* sessions.adopt({ sessionToken: "existing", expiresAt: 1 });
      const start = (program: string) => e.Effect.result(e.Effect.gen(() => machine.startOrJoin({ programs: [program] })));
      const first = yield* e.Effect.forkChild(start("first"), { startImmediately: true });
      if (stage === "open") yield* e.Deferred.await(paused);
      else {
        yield* e.Deferred.await(entered);
        expect(e.Result.isSuccess(yield* e.Fiber.join(first))).toBe(true);
      }
      const second = yield* e.Effect.forkChild(start("second"), { startImmediately: true });
      if (stage === "claim") expect(e.Result.isSuccess(yield* e.Fiber.join(second))).toBe(true);
      yield* e.Deferred.await(paused);
      const waiter = yield* e.Effect.forkChild(e.Effect.result(e.Effect.gen(() => machine.awaitEnd())), { startImmediately: true });
      yield* machine.signOut();
      const cancelled = yield* e.Fiber.join(waiter);
      expect(e.Result.isFailure(cancelled) && cancelled.failure.reason).toBe("the sign-in was cancelled");
      expect(existsSync(sessionFile)).toBe(false);
      expect(e.Option.isNone(yield* machine.waiting())).toBe(true);
      expect(yield* e.Deferred.isDone(finished)).toBe(false);
      // The next login may start before the cancelled transport returns.
      yield* sessions.adopt({ sessionToken: "replacement", expiresAt: 2 });
      yield* e.Deferred.succeed(resume, undefined);
      yield* e.Deferred.await(finished);
      const opened = yield* e.Fiber.join(first);
      const joined = yield* e.Fiber.join(second);
      expect(e.Result.isFailure(opened)).toBe(stage === "open");
      expect(e.Result.isFailure(joined)).toBe(stage !== "claim");
      expect(opens).toEqual(["first"]);
      expect(joins).toEqual(stage === "open" ? [] : ["second"]);
      expect(claims).toBe(stage === "open" ? 0 : 1);
      expect(e.Option.exists(yield* sessions.current(), (current) => current.sessionToken === "replacement")).toBe(true);
    }),
    e.Effect.provide(layer),
    e.Effect.ensuring(e.Effect.asVoid(e.Deferred.succeed(resume, undefined))),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
});
