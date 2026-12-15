import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { OSPlatformImpl } from "jive-abstract-library";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "./impl";
import { InsideDaemonSignInRouteImpl } from "./sign-in-route";

// The socket tests close stdin to release the writer. The only byte sent to the test is the barrier.
const pauseAt = e.Schema.decodeUnknownSync(e.Schema.Literals(["refresh", "pipeline", "rename", "renamed", "removed", "lock-retry"]))(process.argv[2]);
const pause = e.Effect.promise(async () => {
  await Bun.write(Bun.stdout, "!");
  await Bun.stdin.text();
});

const layer = e.pipe(
  SessionImpl.Layer,
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({ *idToken() { return "fixture-identity"; } })),
  e.Layer.provideMerge(JiveServerImpl.mockLayer({
    *accountOf() {
      if (pauseAt === "refresh") yield* pause;
      return e.Option.some({ username: "tester", sessionExpiresAt: Date.now() + 60_000 });
    },
    *signInPipeline() {
      yield* pause;
      return { sessionToken: "fixture-pipeline", expiresAt: Date.now() + 60_000 };
    },
  })),
  e.Layer.provideMerge(OSPlatformImpl.Layer),
);

const expectedOutcome = await e.Effect.runPromise(e.pipe(
  e.Effect.gen(function* () {
    const session = yield* modules.session;
    if (pauseAt === "lock-retry") {
      const current = yield* e.pipe(
        e.Effect.gen(() => session.readCurrent()),
        e.Effect.updateService(e.Clock.Clock, (clock) => ({
          ...clock,
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: () => pause,
        })),
      );
      return e.Option.exists(current, (stored) => stored.expiresAt === 1);
    }
    if (pauseAt === "renamed") {
      yield* session.adopt({ sessionToken: "unpublished", expiresAt: 2 });
      return false;
    }
    if (pauseAt === "removed") {
      yield* session.forget();
      return false;
    }
    if (pauseAt === "pipeline") {
      const result = yield* e.Effect.result(e.Effect.gen(() => session.signInAsPipeline()));
      return e.Result.isFailure(result) && result.failure.reason.includes("session changed");
    }
    const account = yield* session.whoIsSignedIn({ renew: true });
    return account._tag === (pauseAt === "rename" ? "Confirmed" : "SignedOut");
  }),
  e.Effect.provide(layer),
  e.Effect.updateService(e.FileSystem.FileSystem, (fs) => ({
    ...fs,
    rename: (from, to) => {
      const rename = fs.rename(from, to);
      if (pauseAt === "rename") return e.Effect.andThen(pause, rename);
      return pauseAt === "renamed" ? e.Effect.andThen(rename, pause) : rename;
    },
    remove: (file, options) => {
      const remove = fs.remove(file, options);
      return pauseAt === "removed" && file.endsWith("session.json") ? e.Effect.andThen(remove, pause) : remove;
    },
  })),
  e.Effect.provide(BunServices.layer),
));
if (!expectedOutcome) process.exitCode = 1;
