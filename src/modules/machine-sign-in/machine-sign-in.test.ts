import { BunServices } from "@effect/platform-bun";
import { beforeEach, expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, SignInClaim, type OpenedSignInRequest, type Session } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { SignInFailed } from "@/modules/session/interface";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { MachineSignInImpl } from "./impl";
import type { IMachineSignIn } from "./interface";

/** One sign-in at a time for every program on the machine, against a server and a key made up here. */

const approved: Session = { sessionToken: "approved-session", expiresAt: 4_102_444_800_000 };
const machine = { publicKey: "machine-key", keyStorage: "file", osName: "This computer" } as const;
const server = {
  /** What each request is opened with, and how long it lasts. */
  opened: e.Array.empty<unknown>(),
  lastsMs: 600_000,
  joined: e.Array.empty<unknown>(),
  claimed: e.Array.empty<{ readonly requestId: string; readonly signature: string }>(),
  claims: (): SignInClaim => SignInClaim.Pending(),
  refusal: "",
  adopted: e.Array.empty<Session>(),
};
beforeEach(() => {
  for (const list of [server.opened, server.joined, server.claimed, server.adopted]) list.length = 0;
  Object.assign(server, { lastsMs: 600_000, claims: () => SignInClaim.Pending(), refusal: "" });
});

const layer = e.pipe(
  MachineSignInImpl.Layer,
  e.Layer.provide(
    SessionImpl.mockLayer({
      *lastIssued() {
        return e.Option.some({ sessionToken: "session-before", expiresAt: 1 });
      },
      *current() {
        return e.Option.none();
      },
      *adopt(session) {
        server.adopted.push(session);
      },
    }),
  ),
  e.Layer.provide(
    MachineIdentityImpl.mockLayer({
      *describe() {
        return machine;
      },
      *sign(message) {
        return `signed<${message}>`;
      },
    }),
  ),
  e.Layer.provide(
    JiveServerImpl.mockLayer({
      *openMachineSignInRequest(input) {
        if (server.refusal !== "") return yield* new JiveServerRefused({ call: "POST /sign-in-requests", reason: server.refusal });
        server.opened.push(input);
        const requestId = `r${server.opened.length}`;
        return {
          requestId,
          claimSecret: "secret",
          loginUrl: `https://jive.sh/login?request=${requestId}`,
          expiresAt: Date.now() + server.lastsMs,
          approvalDevices: 0,
        };
      },
      *addSignInCaller({ request, caller }) {
        server.joined.push({ requestId: request.requestId, caller });
        return yield* new JiveServerRefused({ call: "signInRequests:addCaller", reason: "not now" });
      },
      *claimSignInRequest({ request, signature }) {
        server.claimed.push({ requestId: request.requestId, signature });
        return server.claims();
      },
    }),
  ),
);
/** What `use` gives with a sign-in module of its own. */
const withSignIn = <A, E>(use: (signIn: IMachineSignIn) => EffectGen<A, E>) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const signIn = yield* modules.machineSignIn;
        const outcome = yield* e.Effect.result(e.Effect.gen(() => use(signIn)));
        // A sign-in left waiting would go on claiming while the next test runs.
        yield* signIn.cancel();
        return outcome;
      }),
      e.Effect.provide(layer),
    ),
  );
const jive = { executableNames: ["zsh", "jive"] };
const git = { executableNames: ["zsh", "git"] };
const idOf = ({ requestId }: OpenedSignInRequest): string => requestId;
const failsWith = (reason: string) => e.Result.fail(new SignInFailed({ reason }));

test("a request names the machine and the session before it, both signed for by the machine's key", async () => {
  await withSignIn(function* (signIn) {
    yield* signIn.startOrJoin(jive);
  });
  expect(server.opened).toEqual([
    expect.objectContaining({
      machine,
      callers: [jive],
      signedAt: expect.any(Number),
      signature: expect.stringMatching(/^signed<jive-sign-in-open\nmachine-key\n\d{13}>$/),
      maybePreviousSession: e.Option.some({ sessionToken: "session-before", expiresAt: 1 }),
    }),
  ]);
});

test("a program that asks while one waits joins it, though the server can't add its name", async () => {
  const joined = await withSignIn(function* (signIn) {
    const first = yield* signIn.startOrJoin(jive);
    const second = yield* signIn.startOrJoin(git);
    return [idOf(first), idOf(second), e.Option.map(yield* signIn.waiting(), idOf)];
  });
  expect(joined).toEqual(e.Result.succeed(["r1", "r1", e.Option.some("r1")]));
  expect(server.joined).toEqual([{ requestId: "r1", caller: git }]);
});

test("one that expired is waited for by nobody, and the next program opens another", async () => {
  server.lastsMs = 0;
  const opened = await withSignIn(function* (signIn) {
    yield* signIn.startOrJoin(jive);
    const maybeWaiting = yield* signIn.waiting();
    return [maybeWaiting, idOf(yield* signIn.startOrJoin(git))];
  });
  expect(opened).toEqual(e.Result.succeed([e.Option.none(), "r2"]));
});

test("an approved one is claimed with the machine's key, stored, and over", { timeout: 20_000 }, async () => {
  server.claims = () => (server.claimed.length < 2 ? SignInClaim.Pending() : SignInClaim.Approved({ session: approved }));
  const ended = await withSignIn(function* (signIn) {
    yield* signIn.startOrJoin(jive);
    const session = yield* signIn.awaitEnd();
    return [session, yield* signIn.waiting(), idOf(yield* signIn.startOrJoin(git))];
  });
  expect(ended).toEqual(e.Result.succeed([approved, e.Option.none(), "r2"]));
  expect(server.adopted.slice(0, 1)).toEqual([approved]);
  expect(server.claimed.slice(0, 2)).toEqual([1, 2].map(() => ({ requestId: "r1", signature: "signed<jive-sign-in-claim\nr1>" })));
});

test("one that is gone fails whoever waits for it, and nothing is stored", { timeout: 20_000 }, async () => {
  server.claims = () => SignInClaim.Gone();
  const ended = await withSignIn(function* (signIn) {
    yield* signIn.startOrJoin(jive);
    return yield* signIn.awaitEnd();
  });
  expect(ended).toEqual(failsWith("the sign-in request expired or was already used; sign in again"));
  expect(server.adopted).toEqual([]);
});

test("one nobody approves ends when it expires", { timeout: 20_000 }, async () => {
  server.lastsMs = 500;
  const ended = await withSignIn(function* (signIn) {
    yield* signIn.startOrJoin(jive);
    return yield* signIn.awaitEnd();
  });
  expect(ended).toEqual(failsWith("nobody approved the sign-in before it expired; sign in again"));
  expect(server.claimed).toHaveLength(1);
});

test("cancelling fails whoever waits for it, and leaves none to wait for", async () => {
  const ended = await withSignIn(function* (signIn) {
    yield* signIn.startOrJoin(jive);
    const waiting = yield* e.Effect.forkChild(e.Effect.result(e.Effect.gen(() => signIn.awaitEnd())));
    yield* e.Effect.yieldNow;
    yield* signIn.cancel();
    yield* signIn.cancel();
    return [yield* e.Fiber.join(waiting), yield* signIn.waiting(), yield* e.Effect.result(e.Effect.gen(() => signIn.awaitEnd()))];
  });
  expect(ended).toEqual(e.Result.succeed([failsWith("the sign-in was cancelled"), e.Option.none(), failsWith("no sign-in is under way; start one first")]));
});

test("a server that won't open one says why", async () => {
  server.refusal = "too many";
  expect(await withSignIn((signIn) => signIn.startOrJoin(jive))).toEqual(failsWith("could not open a sign-in request: too many"));
});

test("opening a sign-in request never passes a live or expired legacy pipeline token, while keeping ended personal tokens", async () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "msi-")));
  const { sessionFile } = jiveHomePaths(home);
  const openedPrevious = e.Array.empty<e.Option.Option<Session>>();
  const realSessionLayer = e.pipe(
    MachineSignInImpl.Layer,
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(
      MachineIdentityImpl.mockLayer({
        *describe() {
          return machine;
        },
        *sign(message) {
          return `signed<${message}>`;
        },
      }),
    ),
    e.Layer.provideMerge(
      JiveServerImpl.mockLayer({
        *openMachineSignInRequest(input) {
          openedPrevious.push(input.maybePreviousSession);
          const requestId = `r${openedPrevious.length}`;
          return {
            requestId,
            claimSecret: "secret",
            loginUrl: `https://jive.sh/login?request=${requestId}`,
            expiresAt: Date.now() + 600_000,
            approvalDevices: 0,
          };
        },
        *claimSignInRequest() {
          return SignInClaim.Pending();
        },
      }),
    ),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );
  try {
    mkdirSync(path.dirname(sessionFile), { recursive: true, mode: 0o700 });
    const cases: ReadonlyArray<{ readonly stored: string; readonly expected: e.Option.Option<Session> }> = [
      {
        stored: JSON.stringify({ sessionToken: "job-live-token", expiresAt: Date.now() + 60_000, pipeline: true, fromALaterJive: true }) + "\n",
        expected: e.Option.none(),
      },
      {
        stored: JSON.stringify({ sessionToken: "job-expired-token", expiresAt: 1, pipeline: true }) + "\n",
        expected: e.Option.none(),
      },
      {
        stored: JSON.stringify({ sessionToken: "ended-person-token", expiresAt: 1, endedByServer: true }) + "\n",
        expected: e.Option.some({ sessionToken: "ended-person-token", expiresAt: 1 }),
      },
    ];
    for (const { stored, expected } of cases) {
      openedPrevious.length = 0;
      writeFileSync(sessionFile, stored, { mode: 0o600 });
      await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const signIn = yield* modules.machineSignIn;
            yield* signIn.startOrJoin(jive);
            yield* signIn.cancel();
          }),
          e.Effect.provide(realSessionLayer),
        ),
      );
      expect(openedPrevious).toEqual([expected]);
      expect(readFileSync(sessionFile, "utf8")).toBe(stored);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
