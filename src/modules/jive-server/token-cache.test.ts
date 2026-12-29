import { BunServices } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import { PROTOCOL_VERSION, type DaemonRequest } from "@/modules/extension-daemon/protocol";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { convexCall, convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import { effectiveTokenExpiresAt, hashSessionToken, TOKEN_REFRESH_MARGIN_MS, TokenCache, tokenCacheKey } from "./token-cache";

const TEN_MINUTES_MS = 600_000;
const BASE_TIME_MS = Date.UTC(2026, 6, 1, 12, 0, 0);

const makeJwt = (payload: Readonly<Record<string, unknown>>): string => {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
};

const withClock = <A, E>(startMs: number, effect: e.Effect.Effect<A, E>): Promise<A> =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        return yield* effect;
      }),
      e.Effect.provide(TestClock.layer()),
    ),
  );

describe("effectiveTokenExpiresAt", () => {
  const cases = [
    { name: "opaque non-JWT token uses expiresAt", token: "opaque-token", expiresAt: BASE_TIME_MS + 300_000, expected: BASE_TIME_MS + 300_000 },
    {
      name: "JWT with earlier exp tightens expiresAt",
      token: makeJwt({ exp: Math.floor((BASE_TIME_MS + 120_000) / 1000) }),
      expiresAt: BASE_TIME_MS + 600_000,
      expected: BASE_TIME_MS + 120_000,
    },
    {
      name: "JWT with later exp never extends beyond expiresAt",
      token: makeJwt({ exp: Math.floor((BASE_TIME_MS + 900_000) / 1000) }),
      expiresAt: BASE_TIME_MS + 600_000,
      expected: BASE_TIME_MS + 600_000,
    },
    { name: "JWT without exp falls back to expiresAt", token: makeJwt({ sub: "user" }), expiresAt: BASE_TIME_MS + 300_000, expected: BASE_TIME_MS + 300_000 },
    {
      name: "JWT with non-numeric exp falls back to expiresAt",
      token: makeJwt({ exp: "later" }),
      expiresAt: BASE_TIME_MS + 300_000,
      expected: BASE_TIME_MS + 300_000,
    },
    {
      name: "malformed 3-part string falls back to expiresAt",
      token: "not.valid!base64.sig",
      expiresAt: BASE_TIME_MS + 300_000,
      expected: BASE_TIME_MS + 300_000,
    },
  ] as const;

  test.each(cases)("$name", ({ token, expiresAt, expected }) => {
    expect(effectiveTokenExpiresAt({ token, expiresAt })).toBe(expected);
  });
});

describe("injective keys and session hashing", () => {
  test("tokenCacheKey never collides across delimiter or type boundaries", () => {
    const keys = [
      tokenCacheKey(["a,b", "c"]),
      tokenCacheKey(["a", "b,c"]),
      tokenCacheKey(["a:b", "c"]),
      tokenCacheKey(["a", "b:c"]),
      tokenCacheKey(['a","b', "c"]),
      tokenCacheKey(["a", 'b","c']),
      tokenCacheKey(["a", true]),
      tokenCacheKey(["a", "true"]),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("hashSessionToken is deterministic, distinct, and hides the raw token", () => {
    const secret = "jive_session_super_secret_value";
    const hashed = hashSessionToken(secret);
    expect(hashed).toBe(hashSessionToken(secret));
    expect(hashed).not.toBe(hashSessionToken(`${secret}_other`));
    expect(hashed).not.toContain(secret);
  });
});

describe("TokenCache", () => {
  test("hits cache until skew window, refreshes inside skew window, and skips caching already-in-skew tokens", async () => {
    await withClock(
      BASE_TIME_MS,
      e.Effect.gen(function* () {
        const cache = new TokenCache<{ readonly token: string; readonly expiresAt: number }, string>({
          capacity: 8,
          refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
        });
        let mints = 0;
        const mint = (ttlMs: number) =>
          function* () {
            const now = yield* e.Clock.currentTimeMillis;
            mints += 1;
            return { token: `tok-${mints}`, expiresAt: now + ttlMs };
          };
        const key = tokenCacheKey(["s1", "acme"]);

        const first = yield* cache.getOrMint({ key, sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mint(TEN_MINUTES_MS) });
        expect(first).toEqual({ value: { token: "tok-1", expiresAt: BASE_TIME_MS + TEN_MINUTES_MS }, fromCache: false });

        // 1ms before the 60s skew window: still a cache hit.
        yield* TestClock.adjust(TEN_MINUTES_MS - TOKEN_REFRESH_MARGIN_MS - 1);
        const second = yield* cache.getOrMint({ key, sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mint(TEN_MINUTES_MS) });
        expect(second).toEqual({ value: first.value, fromCache: true });
        expect(mints).toBe(1);

        // Exactly at the 60s skew boundary: triggers refresh.
        yield* TestClock.adjust(1);
        const third = yield* cache.getOrMint({ key, sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mint(30_000) });
        expect(third.fromCache).toBe(false);
        expect(third.value.token).toBe("tok-2");
        expect(mints).toBe(2);

        // Token 2 only had 30s remaining (< 60s skew), so it was returned valid but not cached.
        const fourth = yield* cache.getOrMint({ key, sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mint(TEN_MINUTES_MS) });
        expect(fourth.fromCache).toBe(false);
        expect(fourth.value.token).toBe("tok-3");
        expect(mints).toBe(3);
      }),
    );
  });

  test("deduplicates concurrent callers for the same key onto one upstream mint", async () => {
    await withClock(
      BASE_TIME_MS,
      e.Effect.gen(function* () {
        const cache = new TokenCache<{ readonly token: string; readonly expiresAt: number }, string>({
          capacity: 8,
          refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
        });
        const gate = yield* e.Deferred.make<boolean>();
        const started = yield* e.Deferred.make<boolean>();
        let mints = 0;
        const key = tokenCacheKey(["s1", "jive-sh", "work"]);
        const ask = () =>
          e.Effect.gen(function* () {
            return yield* cache.getOrMint({
              key,
              sessionHash: "s1",
              expiresAtOf: effectiveTokenExpiresAt,
              *mint() {
                mints += 1;
                yield* e.Deferred.succeed(started, true);
                yield* e.Deferred.await(gate);
                return { token: `tok-${mints}`, expiresAt: BASE_TIME_MS + TEN_MINUTES_MS };
              },
            });
          });

        const fibers: Array<e.Fiber.Fiber<{ readonly value: { readonly token: string; readonly expiresAt: number }; readonly fromCache: boolean }, string>> =
          [];
        for (let index = 0; index < 6; index += 1) {
          fibers.push(yield* e.Effect.forkChild(ask()));
        }
        yield* e.Deferred.await(started);
        yield* e.Effect.yieldNow;
        yield* e.Deferred.succeed(gate, true);
        const results = yield* e.Effect.all(
          fibers.map((fiber) => e.Fiber.join(fiber)),
          { concurrency: "unbounded" },
        );
        expect(mints).toBe(1);
        for (const result of results) {
          expect(result.value.token).toBe("tok-1");
        }
      }),
    );
  });

  test("never caches upstream errors and retries on the next call", async () => {
    await withClock(
      BASE_TIME_MS,
      e.Effect.gen(function* () {
        const cache = new TokenCache<{ readonly token: string; readonly expiresAt: number }, string>({
          capacity: 8,
          refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
        });
        let attempts = 0;
        const key = tokenCacheKey(["s1", "jive-sh"]);
        const ask = () =>
          e.Effect.result(
            e.Effect.gen(function* () {
              return yield* cache.getOrMint({
                key,
                sessionHash: "s1",
                expiresAtOf: effectiveTokenExpiresAt,
                *mint() {
                  attempts += 1;
                  if (attempts === 1) return yield* e.Effect.fail("upstream boom");
                  return { token: `tok-${attempts}`, expiresAt: BASE_TIME_MS + TEN_MINUTES_MS };
                },
              });
            }),
          );

        expect(yield* ask()).toEqual(e.Result.fail("upstream boom"));
        expect(cache.size()).toBe(0);
        const retried = yield* ask();
        expect(retried).toEqual(e.Result.succeed({ value: { token: "tok-2", expiresAt: BASE_TIME_MS + TEN_MINUTES_MS }, fromCache: false }));
        expect(attempts).toBe(2);
      }),
    );
  });

  test("enforces bounded LRU capacity and evicts stale entries on clear or session change even while a mint is in flight", async () => {
    await withClock(
      BASE_TIME_MS,
      e.Effect.gen(function* () {
        const cache = new TokenCache<{ readonly token: string; readonly expiresAt: number }, string>({
          capacity: 2,
          refreshMarginMs: TOKEN_REFRESH_MARGIN_MS,
        });
        const mintValue = (token: string) =>
          function* () {
            return { token, expiresAt: BASE_TIME_MS + TEN_MINUTES_MS };
          };
        yield* cache.getOrMint({ key: "k1", sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mintValue("t1") });
        yield* cache.getOrMint({ key: "k2", sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mintValue("t2") });
        // Touch k1 so k2 becomes least-recently-used.
        expect((yield* cache.getOrMint({ key: "k1", sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mintValue("t1-new") })).fromCache).toBe(
          true,
        );
        yield* cache.getOrMint({ key: "k3", sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mintValue("t3") });
        expect(cache.size()).toBe(2);
        // k2 was evicted, k1 remains cached.
        expect((yield* cache.getOrMint({ key: "k1", sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mintValue("t1-again") })).fromCache).toBe(
          true,
        );
        expect((yield* cache.getOrMint({ key: "k2", sessionHash: "s1", expiresAtOf: effectiveTokenExpiresAt, mint: mintValue("t2-new") })).fromCache).toBe(
          false,
        );

        // Start a slow in-flight mint for s1, then clear before it resolves: result must not poison the cleared cache.
        const started = yield* e.Deferred.make<boolean>();
        const release = yield* e.Deferred.make<boolean>();
        const slowFiber = yield* e.Effect.forkChild(
          e.Effect.gen(function* () {
            return yield* cache.getOrMint({
              key: "k-slow",
              sessionHash: "s1",
              expiresAtOf: effectiveTokenExpiresAt,
              *mint() {
                yield* e.Deferred.succeed(started, true);
                yield* e.Deferred.await(release);
                return { token: "stale-flight", expiresAt: BASE_TIME_MS + TEN_MINUTES_MS };
              },
            });
          }),
        );
        yield* e.Deferred.await(started);
        cache.clear();
        yield* e.Deferred.succeed(release, true);
        yield* e.Fiber.join(slowFiber);
        expect(cache.size()).toBe(0);
      }),
    );
  });
});

describe("JiveServerImpl org access-token and worker-token caching", () => {
  const defaultDeployment = "https://worker-a.convex.cloud";
  const defaultSite = "https://worker-a.convex.site";

  interface HarnessState {
    accessCalls: number;
    workerCalls: number;
    signCalls: number;
    deployment: string;
    accessTtlMs: number;
    workerTtlMs: number;
    maybeAccessJwtExpMs: e.Option.Option<number>;
    maybeWorkerJwtExpMs: e.Option.Option<number>;
    failNextAccess: boolean;
    failNextWorkerStatus: e.Option.Option<number>;
    maybeAccessGate: e.Option.Option<{ readonly started: e.Deferred.Deferred<boolean>; readonly release: e.Deferred.Deferred<boolean> }>;
    maybeWorkerGate: e.Option.Option<{ readonly started: e.Deferred.Deferred<boolean>; readonly release: e.Deferred.Deferred<boolean> }>;
    readonly accessArgs: Array<Readonly<Record<string, unknown>>>;
    readonly workerPurposes: Array<string>;
  }

  function makeWorkerHarness() {
    const state: HarnessState = {
      accessCalls: 0,
      workerCalls: 0,
      signCalls: 0,
      deployment: defaultDeployment,
      accessTtlMs: TEN_MINUTES_MS,
      workerTtlMs: TEN_MINUTES_MS,
      maybeAccessJwtExpMs: e.Option.none(),
      maybeWorkerJwtExpMs: e.Option.none(),
      failNextAccess: false,
      failNextWorkerStatus: e.Option.none(),
      maybeAccessGate: e.Option.none(),
      maybeWorkerGate: e.Option.none(),
      accessArgs: [],
      workerPurposes: [],
    };
    let clockNow = BASE_TIME_MS;
    let lastAccessExpiresAt = BASE_TIME_MS + TEN_MINUTES_MS;

    const { layer } = fakeServers(async (request) => {
      if (request.url.startsWith(convexUrl)) {
        const { path: fnPath, args } = convexCall(request);
        if (fnPath !== "organizations:accessToken") throw new Error(`Unexpected core call: ${fnPath}`);
        state.accessCalls += 1;
        state.accessArgs.push(args);
        if (e.Option.isSome(state.maybeAccessGate)) {
          const gate = state.maybeAccessGate.value;
          await e.Effect.runPromise(e.Deferred.succeed(gate.started, true));
          await e.Effect.runPromise(e.Deferred.await(gate.release));
        }
        if (state.failNextAccess) {
          state.failNextAccess = false;
          return Response.json({ status: "error", errorMessage: "temporary access failure" });
        }
        const expiresAt = clockNow + state.accessTtlMs;
        lastAccessExpiresAt = expiresAt;
        const token = e.Option.match(state.maybeAccessJwtExpMs, {
          onNone: () => `org-access-${state.accessCalls}`,
          onSome: (expMs) => makeJwt({ sub: "org-access", n: state.accessCalls, exp: Math.floor(expMs / 1000) }),
        });
        return convexSuccess({ workerDeployment: state.deployment, token, expiresAt });
      }
      if (request.url.endsWith("/worker/token")) {
        state.workerCalls += 1;
        const purpose = String(request.body["purpose"]);
        state.workerPurposes.push(purpose);
        if (e.Option.isSome(state.maybeWorkerGate)) {
          const gate = state.maybeWorkerGate.value;
          await e.Effect.runPromise(e.Deferred.succeed(gate.started, true));
          await e.Effect.runPromise(e.Deferred.await(gate.release));
        }
        if (e.Option.isSome(state.failNextWorkerStatus)) {
          const status = state.failNextWorkerStatus.value;
          state.failNextWorkerStatus = e.Option.none();
          return Response.json({ error: "rejected" }, { status });
        }
        const expiresAt = Math.min(clockNow + state.workerTtlMs, lastAccessExpiresAt);
        const token = e.Option.match(state.maybeWorkerJwtExpMs, {
          onNone: () => `worker-${purpose}-${state.workerCalls}`,
          onSome: (expMs) => makeJwt({ sub: purpose, n: state.workerCalls, exp: Math.floor(expMs / 1000) }),
        });
        return Response.json({ token, expiresAt });
      }
      throw new Error(`Unexpected URL: ${request.url}`);
    });

    const sign = function* (message: string) {
      state.signCalls += 1;
      return `sig<${message}>`;
    };

    const setNow = (ms: number) => {
      clockNow = ms;
      return TestClock.setTime(ms);
    };

    return {
      state,
      sign,
      setNow,
      layer: e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer)),
    };
  }

  test("caches both device-bound org access token and worker token, reuses org access token across purposes, and refreshes inside skew window", async () => {
    const { state, sign, setNow, layer } = makeWorkerHarness();
    const session = { sessionToken: "session-1", expiresAt: BASE_TIME_MS + 3_600_000 };

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* setNow(BASE_TIME_MS);
          const server = yield* modules.jiveServer;

          // 1st call ("work"): mints device-bound org access token + "work" worker token.
          const work1 = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect(work1).toEqual({ deployment: defaultDeployment, token: "worker-work-1", expiresAt: BASE_TIME_MS + TEN_MINUTES_MS });
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls, signCalls: state.signCalls }).toEqual({
            accessCalls: 1,
            workerCalls: 1,
            signCalls: 1,
          });

          // 2nd call ("work"): cache hit — 0 upstream calls, 0 sign calls, identical token.
          const work2 = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect(work2).toEqual(work1);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls, signCalls: state.signCalls }).toEqual({
            accessCalls: 1,
            workerCalls: 1,
            signCalls: 1,
          });

          // 3rd call ("intake"): reuses cached device-bound org access token, mints separate "intake" worker token.
          const intake1 = yield* server.workerToken({ session, organization: "jive-sh", purpose: "intake", sign });
          expect(intake1).toEqual({ deployment: defaultDeployment, token: "worker-intake-2", expiresAt: BASE_TIME_MS + TEN_MINUTES_MS });
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls, signCalls: state.signCalls }).toEqual({
            accessCalls: 1,
            workerCalls: 2,
            signCalls: 2,
          });

          // 4th call ("intake"): cache hit; "work" and "intake" stay isolated.
          const intake2 = yield* server.workerToken({ session, organization: "jive-sh", purpose: "intake", sign });
          expect(intake2).toEqual(intake1);
          expect((yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign })).token).toBe("worker-work-1");
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 1, workerCalls: 2 });

          // Advance into 60s skew window -> refreshes both org access token and worker token.
          yield* setNow(BASE_TIME_MS + TEN_MINUTES_MS - TOKEN_REFRESH_MARGIN_MS);
          const work3 = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect(work3.token).toBe("worker-work-3");
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 2, workerCalls: 3 });
        }),
        e.Effect.provide(layer),
        e.Effect.provide(TestClock.layer()),
      ),
    );
  });

  test("refreshes shorter-lived worker token while keeping valid cached device-bound org access token, and honors earlier JWT exp", async () => {
    const { state, sign, setNow, layer } = makeWorkerHarness();
    const session = { sessionToken: "session-jwt", expiresAt: BASE_TIME_MS + 3_600_000 };

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* setNow(BASE_TIME_MS);
          const server = yield* modules.jiveServer;

          // Org access token lasts 10 min, worker token response claims 10 min but JWT exp is 3 min.
          state.accessTtlMs = TEN_MINUTES_MS;
          state.workerTtlMs = TEN_MINUTES_MS;
          state.maybeWorkerJwtExpMs = e.Option.some(BASE_TIME_MS + 180_000);

          const first = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 1, workerCalls: 1 });

          // At +119s (61s before JWT exp): still cached.
          yield* setNow(BASE_TIME_MS + 119_000);
          expect((yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign })).token).toBe(first.token);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 1, workerCalls: 1 });

          // At +120s (60s before JWT exp, still 8 min before org access expiry): refreshes ONLY /worker/token!
          state.maybeWorkerJwtExpMs = e.Option.some(BASE_TIME_MS + 120_000 + 300_000);
          yield* setNow(BASE_TIME_MS + 120_000);
          const second = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect(second.token).not.toBe(first.token);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 1, workerCalls: 2 });
        }),
        e.Effect.provide(layer),
        e.Effect.provide(TestClock.layer()),
      ),
    );
  });

  test("isolates sessions, evicts old session on session change, and clears all layers on clearOrganizationAccessCache", async () => {
    const { state, sign, setNow, layer } = makeWorkerHarness();
    const sessionA = { sessionToken: "session-A", expiresAt: BASE_TIME_MS + 3_600_000 };
    const sessionB = { sessionToken: "session-B", expiresAt: BASE_TIME_MS + 3_600_000 };

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* setNow(BASE_TIME_MS);
          const server = yield* modules.jiveServer;

          const tokA1 = yield* server.workerToken({ session: sessionA, organization: "jive-sh", purpose: "work", sign });
          const tokB1 = yield* server.workerToken({ session: sessionB, organization: "jive-sh", purpose: "work", sign });
          expect(tokB1.token).not.toBe(tokA1.token);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 2, workerCalls: 2 });

          // Switching back to sessionA after sessionB evicted sessionA must refetch (no stale session token kept).
          const tokA2 = yield* server.workerToken({ session: sessionA, organization: "jive-sh", purpose: "work", sign });
          expect(tokA2.token).not.toBe(tokA1.token);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 3, workerCalls: 3 });

          // Explicit clear forces refetch of both layers.
          server.clearOrganizationAccessCache();
          const tokA3 = yield* server.workerToken({ session: sessionA, organization: "jive-sh", purpose: "work", sign });
          expect(tokA3.token).not.toBe(tokA2.token);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 4, workerCalls: 4 });
        }),
        e.Effect.provide(layer),
        e.Effect.provide(TestClock.layer()),
      ),
    );
  });

  test("deduplicates concurrent workerToken calls: same purpose shares both layers, distinct purposes share org access layer", async () => {
    const { state, sign, setNow, layer } = makeWorkerHarness();
    const session = { sessionToken: "session-concurrent", expiresAt: BASE_TIME_MS + 3_600_000 };

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* setNow(BASE_TIME_MS);
          const server = yield* modules.jiveServer;

          const accessStarted = yield* e.Deferred.make<boolean>();
          const accessRelease = yield* e.Deferred.make<boolean>();
          state.maybeAccessGate = e.Option.some({ started: accessStarted, release: accessRelease });

          // Fire 4 concurrent "work" + 2 concurrent "intake" requests on a cold cache.
          const purposes: ReadonlyArray<"work" | "intake"> = ["work", "work", "work", "work", "intake", "intake"];
          const fibers: Array<e.Fiber.Fiber<{ readonly deployment: string; readonly token: string; readonly expiresAt: number }, unknown>> = [];
          for (const purpose of purposes) {
            fibers.push(yield* e.Effect.forkChild(e.Effect.gen(() => server.workerToken({ session, organization: "jive-sh", purpose, sign }))));
          }
          yield* e.Deferred.await(accessStarted);
          // Let all fibers queue behind the single in-flight org access token mint.
          yield* e.Effect.yieldNow;
          state.maybeAccessGate = e.Option.none();
          yield* e.Deferred.succeed(accessRelease, true);

          const results = yield* e.Effect.all(
            fibers.map((fiber) => e.Fiber.join(fiber)),
            { concurrency: "unbounded" },
          );
          // Exactly 1 organizations:accessToken call and 2 /worker/token calls (1 work, 1 intake).
          expect(state.accessCalls).toBe(1);
          expect(state.workerCalls).toBe(2);
          const workTokens = new Set(results.slice(0, 4).map(({ token }) => token));
          const intakeTokens = new Set(results.slice(4).map(({ token }) => token));
          expect(workTokens.size).toBe(1);
          expect(intakeTokens.size).toBe(1);
          expect(e.Array.head([...workTokens])).not.toEqual(e.Array.head([...intakeTokens]));
        }),
        e.Effect.provide(layer),
        e.Effect.provide(TestClock.layer()),
      ),
    );
  });

  test("does not cache upstream access or worker errors and retries once with fresh org access token if cached org access token is rejected with 401", async () => {
    const { state, sign, setNow, layer } = makeWorkerHarness();
    const session = { sessionToken: "session-errors", expiresAt: BASE_TIME_MS + 3_600_000 };

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* setNow(BASE_TIME_MS);
          const server = yield* modules.jiveServer;

          // 1. Access token failure is not cached.
          state.failNextAccess = true;
          const failedAccess = yield* e.Effect.result(e.Effect.gen(() => server.workerToken({ session, organization: "jive-sh", purpose: "work", sign })));
          expect(e.Result.isFailure(failedAccess)).toBe(true);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 1, workerCalls: 0 });

          // 2. Worker endpoint failure on cold access token is not retried and not cached; org access token IS cached.
          state.failNextWorkerStatus = e.Option.some(500);
          const failedWorker = yield* e.Effect.result(e.Effect.gen(() => server.workerToken({ session, organization: "jive-sh", purpose: "work", sign })));
          expect(e.Result.isFailure(failedWorker)).toBe(true);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 2, workerCalls: 1 });

          // 3. Next call succeeds, reusing the cached device-bound org access token.
          const recovered = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect(recovered.token).toBe("worker-work-2");
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 2, workerCalls: 2 });

          // 4. Cached device-bound org access token rejected with 401 when exchanging for "intake" -> evicts, refreshes access token (even to a new deployment), and retries once.
          state.failNextWorkerStatus = e.Option.some(401);
          state.deployment = "https://worker-b.convex.cloud";
          const refreshed = yield* server.workerToken({ session, organization: "jive-sh", purpose: "intake", sign });
          expect(refreshed).toEqual({
            deployment: "https://worker-b.convex.cloud",
            token: "worker-intake-4",
            expiresAt: BASE_TIME_MS + TEN_MINUTES_MS,
          });
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 3, workerCalls: 4 });

          // Verify the retried grant is cached under the NEW deployment key (0 extra calls).
          const cachedNewDeployment = yield* server.workerToken({ session, organization: "jive-sh", purpose: "intake", sign });
          expect(cachedNewDeployment).toEqual(refreshed);
          expect({ accessCalls: state.accessCalls, workerCalls: state.workerCalls }).toEqual({ accessCalls: 3, workerCalls: 4 });
          expect(defaultSite).toBe("https://worker-a.convex.site");
        }),
        e.Effect.provide(layer),
        e.Effect.provide(TestClock.layer()),
      ),
    );
  });

  test("shares standard org access-token cache across callers, deduplicates concurrent org calls, and isolates orgs and deviceBound vs standard tokens", async () => {
    const coreCalls: Array<{ readonly path: string; readonly args: Readonly<Record<string, unknown>> }> = [];
    const orgAuthorizations: Array<{ readonly url: string; readonly maybeAuthorization: e.Option.Option<string> }> = [];
    let standardTokens = 0;
    let deviceBoundTokens = 0;

    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        const { path: fnPath, args } = convexCall(request);
        coreCalls.push({ path: fnPath, args });
        if (fnPath === "organizations:list") {
          return convexSuccess([
            { name: "jive-sh", convexServer: { hosting: "managed", url: "https://jive-sh-org.convex.cloud" } },
            { name: "other-org", convexServer: { hosting: "managed", url: "https://other-org.convex.cloud" } },
          ]);
        }
        if (fnPath === "organizations:requiredResources") {
          return convexSuccess([
            { name: "infrastructureRepository", provider: "git-host", type: "repository", label: "Infrastructure repository", chosen: false },
          ]);
        }
        if (fnPath === "organizations:accessToken") {
          if (args["deviceBound"] === true) {
            deviceBoundTokens += 1;
            return convexSuccess({
              workerDeployment: "https://jive-sh-worker.convex.cloud",
              token: `device-bound-${String(args["organization"])}-${deviceBoundTokens}`,
              expiresAt: BASE_TIME_MS + TEN_MINUTES_MS,
            });
          }
          standardTokens += 1;
          return convexSuccess({
            token: `standard-${String(args["organization"])}-${standardTokens}`,
            expiresAt: BASE_TIME_MS + TEN_MINUTES_MS,
          });
        }
        throw new Error(`Unexpected core call: ${fnPath}`);
      }
      if (request.url.endsWith("/worker/token")) {
        orgAuthorizations.push({ url: request.url, maybeAuthorization: request.maybeAuthorization });
        return Response.json({ token: "worker-jwt-1", expiresAt: BASE_TIME_MS + TEN_MINUTES_MS });
      }
      orgAuthorizations.push({ url: request.url, maybeAuthorization: request.maybeAuthorization });
      const { path: fnPath } = convexCall(request);
      if (fnPath === "keys:sshPublicKey") return convexSuccess({ publicKey: "ssh-ed25519 AAAA jive.sh" });
      if (fnPath === "connectors:groups") return convexSuccess({ canConnect: true, categories: [] });
      throw new Error(`Unexpected org call: ${fnPath}`);
    });

    const session = { sessionToken: "session-shared", expiresAt: BASE_TIME_MS + 3_600_000 };

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* TestClock.setTime(BASE_TIME_MS);
          const server = yield* modules.jiveServer;

          // Concurrent calls to the same org deduplicate to 1 organizations:list + 1 organizations:accessToken.
          const concurrent = yield* e.Effect.all(
            [
              e.Effect.gen(() => server.organizationSshPublicKey({ session, organization: "jive-sh" })),
              e.Effect.gen(() => server.organizationSshPublicKey({ session, organization: "jive-sh" })),
              e.Effect.gen(() => server.organizationSshPublicKey({ session, organization: "jive-sh" })),
            ],
            { concurrency: "unbounded" },
          );
          expect(concurrent).toHaveLength(3);
          expect(standardTokens).toBe(1);

          // Another org gets its own token (never collides with jive-sh).
          yield* server.organizationSshPublicKey({ session, organization: "other-org" });
          expect(standardTokens).toBe(2);

          // chooseOrganizationRepository reuses jive-sh's cached standard org access token (0 new accessToken calls).
          yield* server.chooseOrganizationRepository({ session, name: "jive-sh", repository: { owner: "jive-sh", name: "infra" } });
          expect(standardTokens).toBe(2);

          // workerToken for the SAME org uses a separate deviceBound: true access token (never reuses non-device-bound token).
          yield* server.workerToken({
            session,
            organization: "jive-sh",
            purpose: "work",
            *sign(message) {
              return `sig<${message}>`;
            },
          });
          expect(deviceBoundTokens).toBe(1);
          expect(standardTokens).toBe(2);
        }),
        e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
        e.Effect.provide(TestClock.layer()),
      ),
    );

    expect(orgAuthorizations).toEqual([
      { url: "https://jive-sh-org.convex.cloud/api/query", maybeAuthorization: e.Option.some("Bearer standard-jive-sh-1") },
      { url: "https://jive-sh-org.convex.cloud/api/query", maybeAuthorization: e.Option.some("Bearer standard-jive-sh-1") },
      { url: "https://jive-sh-org.convex.cloud/api/query", maybeAuthorization: e.Option.some("Bearer standard-jive-sh-1") },
      { url: "https://other-org.convex.cloud/api/query", maybeAuthorization: e.Option.some("Bearer standard-other-org-2") },
      { url: "https://jive-sh-org.convex.cloud/api/query", maybeAuthorization: e.Option.some("Bearer standard-jive-sh-1") },
      { url: "https://jive-sh-worker.convex.site/worker/token", maybeAuthorization: e.Option.some("Bearer device-bound-jive-sh-1") },
    ]);
    expect(coreCalls.filter(({ path: fnPath }) => fnPath === "organizations:accessToken")).toHaveLength(3);
  });
});

describe("ExtensionDaemonImpl GetWorkerToken caching and security invariants", () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jwtc-")));
  const paths = jiveHomePaths(home);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("enforces skill-sync peer check, session presence, SignOut invalidation, and session rotation end-to-end with real JiveServerImpl", async () => {
    let accessCalls = 0;
    let workerCalls = 0;
    let lastAccessExpiresAt = 0;
    const { layer: httpLayer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        const { path: fnPath } = convexCall(request);
        if (fnPath !== "organizations:accessToken") throw new Error(`Unexpected core call: ${fnPath}`);
        accessCalls += 1;
        lastAccessExpiresAt = Date.now() + TEN_MINUTES_MS;
        return convexSuccess({
          workerDeployment: "https://daemon-worker.convex.cloud",
          token: `daemon-access-${accessCalls}`,
          expiresAt: lastAccessExpiresAt,
        });
      }
      if (request.url === "https://daemon-worker.convex.site/worker/token") {
        workerCalls += 1;
        return Response.json({ token: `daemon-worker-${workerCalls}`, expiresAt: lastAccessExpiresAt });
      }
      throw new Error(`Unexpected URL: ${request.url}`);
    });

    const layer = e.pipe(
      ExtensionDaemonImpl.Layer,
      e.Layer.provideMerge(OrganizationKeyImpl.Layer),
      e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
      e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.Layer),
      e.Layer.provideMerge(MachineSignInImpl.Layer),
      e.Layer.provideMerge(MachineIdentityImpl.Layer),
      e.Layer.provideMerge(SessionImpl.Layer),
      e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
      e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(JiveServerImpl.Layer),
      e.Layer.provideMerge(httpLayer),
      e.Layer.provideMerge(platformWithHome(home)),
      e.Layer.provideMerge(BunServices.layer),
    );

    const writeSession = (sessionToken: string) => {
      mkdirSync(path.dirname(paths.sessionFile), { recursive: true });
      writeFileSync(paths.sessionFile, JSON.stringify({ sessionToken, expiresAt: Date.now() + 3_600_000 }), { mode: 0o600 });
    };

    const send = (daemon: typeof modules.extensionDaemon.Service, request: DaemonRequest, isSkillSync: boolean) =>
      daemon.answerLine({
        line: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "req", request }),
        caller: { executableNames: ["skill-sync-daemon"] },
        isInstalled: (command) => command === "skill-sync" && isSkillSync,
      });

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const daemon = yield* modules.extensionDaemon;
          writeSession("session-one");

          // 1. First call mints and caches.
          const first = yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, true);
          expect(first.response).toMatchObject({ _tag: "WorkerToken", token: "daemon-worker-1" });
          expect({ accessCalls, workerCalls }).toEqual({ accessCalls: 1, workerCalls: 1 });

          // 2. Second call hits cache (0 new upstream calls).
          const second = yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, true);
          expect(second.response).toEqual(first.response);
          expect({ accessCalls, workerCalls }).toEqual({ accessCalls: 1, workerCalls: 1 });

          // 3. Unauthorized peer is STILL refused even while the cache is warm!
          const unauthorized = yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, false);
          expect(unauthorized.response).toEqual({ _tag: "Refused", reason: "worker grants are available only to the installed skill-sync daemon" });

          // 4. SignOut clears both caches and subsequent GetWorkerToken refuses while signed out.
          expect((yield* send(daemon, { _tag: "SignOut" }, true)).response).toEqual({ _tag: "SignedOut" });
          expect((yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, true)).response).toEqual({
            _tag: "Refused",
            reason: "worker grants are unavailable",
          });

          // 5. Re-logging in (even with the same token) mints fresh because SignOut cleared the cache.
          writeSession("session-one");
          const afterRelogin = yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, true);
          expect(afterRelogin.response).toMatchObject({ _tag: "WorkerToken", token: "daemon-worker-2" });
          expect({ accessCalls, workerCalls }).toEqual({ accessCalls: 2, workerCalls: 2 });

          // 6. Session rotation in session.json never serves the previous session's cached token.
          writeSession("session-two");
          const rotated = yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, true);
          expect(rotated.response).toMatchObject({ _tag: "WorkerToken", token: "daemon-worker-3" });
          expect({ accessCalls, workerCalls }).toEqual({ accessCalls: 3, workerCalls: 3 });

          // 7. Refusal when session file is marked endedByServer (never serves stale cached token).
          writeFileSync(paths.sessionFile, JSON.stringify({ sessionToken: "session-two", expiresAt: Date.now() + 3_600_000, endedByServer: true }), {
            mode: 0o600,
          });
          expect((yield* send(daemon, { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" }, true)).response).toEqual({
            _tag: "Refused",
            reason: "worker grants are unavailable",
          });
        }),
        e.Effect.provide(layer),
      ),
    );
  });

  test("rejects reflected session or org access credentials returned by /worker/token without caching", async () => {
    const session = { sessionToken: "secret-session-value", expiresAt: BASE_TIME_MS + 3_600_000 };
    let workerAttempts = 0;
    const { layer } = fakeServers((request) => {
      if (request.url.startsWith(convexUrl)) {
        return convexSuccess({
          workerDeployment: "https://reflect-worker.convex.cloud",
          token: "secret-org-access-value",
          expiresAt: BASE_TIME_MS + TEN_MINUTES_MS,
        });
      }
      workerAttempts += 1;
      const echoed = workerAttempts === 1 ? "secret-org-access-value" : workerAttempts === 2 ? "secret-session-value" : "clean-worker-jwt";
      return Response.json({ token: echoed, expiresAt: BASE_TIME_MS + TEN_MINUTES_MS });
    });

    await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          yield* TestClock.setTime(BASE_TIME_MS);
          const server = yield* modules.jiveServer;
          const sign = function* (message: string) {
            return `sig<${message}>`;
          };
          expect(
            e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => server.workerToken({ session, organization: "jive-sh", purpose: "work", sign })))),
          ).toBe(true);
          expect(
            e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => server.workerToken({ session, organization: "jive-sh", purpose: "work", sign })))),
          ).toBe(true);
          const clean = yield* server.workerToken({ session, organization: "jive-sh", purpose: "work", sign });
          expect(clean.token).toBe("clean-worker-jwt");
        }),
        e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
        e.Effect.provide(TestClock.layer()),
      ),
    );
    expect(workerAttempts).toBe(3);
  });
});
