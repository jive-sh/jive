import * as e from "effect";
import type { EffectGen } from "effective-modules";

/** Refresh cached tokens this far before expiry (matching `@jive-sh/app`'s org client). */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;

/** Upper bound per token cache so long-lived daemons never accumulate unbounded entries. */
export const DEFAULT_TOKEN_CACHE_CAPACITY = 128;

const JwtExpiryPayload = e.Schema.Struct({ exp: e.Schema.Finite });
const decodeJwtExpiry = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(JwtExpiryPayload));
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * Computes the effective expiry (epoch ms) for a token: if `token` is a 3-part base64url JWT whose JSON payload carries
 * a finite numeric `exp` claim (seconds), takes `Math.min(expiresAt, exp * 1000)` so cached entries never outlive the
 * JWT's own `exp`. Non-JWT or claimless tokens fall back to `expiresAt`.
 */
export function effectiveTokenExpiresAt(input: { readonly token: string; readonly expiresAt: number }): number {
  const parts = input.token.split(".");
  if (parts.length !== 3 || !parts.every((part) => BASE64URL_SEGMENT.test(part))) return input.expiresAt;
  const maybePayload = e.Array.get(parts, 1);
  if (e.Option.isNone(maybePayload)) return input.expiresAt;
  const maybeDecoded = e.Option.flatMap(e.Option.liftThrowable(() => Buffer.from(maybePayload.value, "base64url").toString("utf8"))(), decodeJwtExpiry);
  return e.Option.match(maybeDecoded, {
    onNone: () => input.expiresAt,
    onSome: ({ exp }) => Math.min(input.expiresAt, exp * 1000),
  });
}

/** SHA-256 hex digest of a session token so raw session secrets never appear in cache keys. */
export const hashSessionToken = (sessionToken: string): string => new Bun.CryptoHasher("sha256").update(sessionToken).digest("hex");

/** Injective composite cache key over ordered string and boolean segments. */
export const tokenCacheKey = (segments: ReadonlyArray<string | boolean>): string => JSON.stringify(segments);

export interface TokenCacheResult<V> {
  readonly value: V;
  readonly fromCache: boolean;
}

interface CachedEntry<V> {
  readonly sessionHash: string;
  readonly value: V;
  readonly effectiveExpiresAt: number;
}

interface InFlightEntry<V, E> {
  readonly generation: number;
  readonly deferred: e.Deferred.Deferred<V, E>;
}

/**
 * Bounded, expiry-aware, single-flight Effect token cache.
 *
 * - Serves cached entries until `effectiveExpiresAt - refreshMarginMs`.
 * - Deduplicates concurrent misses for the same key onto one in-flight `Deferred`.
 * - Never caches failures or interruptions so the next caller retries.
 * - Tracks generation and active session hash so `clear()` and session rotation immediately evict stale entries and
 *   prevent slow in-flight mints from writing stale tokens back into the cache.
 */
export class TokenCache<V, E> {
  private readonly entries = new Map<string, CachedEntry<V>>();
  private readonly inFlight = new Map<string, InFlightEntry<V, E>>();
  private generation = 0;
  private maybeActiveSessionHash = e.Option.none<string>();

  constructor(
    private readonly config: {
      readonly capacity: number;
      readonly refreshMarginMs: number;
    },
  ) {}

  *getOrMint(input: {
    readonly key: string;
    readonly sessionHash: string;
    readonly expiresAtOf: (value: V) => number;
    readonly mint: () => EffectGen<V, E>;
  }): EffectGen<TokenCacheResult<V>, E> {
    const exit: e.Exit.Exit<TokenCacheResult<V>, E> = yield* e.Effect.uninterruptibleMask((restore) =>
      e.Effect.gen({ self: this }, function* () {
        const now = yield* e.Clock.currentTimeMillis;
        const maybeCached = e.Option.fromUndefinedOr(this.entries.get(input.key));
        if (e.Option.isSome(maybeCached)) {
          if (maybeCached.value.effectiveExpiresAt - this.config.refreshMarginMs > now) {
            this.entries.delete(input.key);
            this.entries.set(input.key, maybeCached.value);
            return e.Exit.succeed<TokenCacheResult<V>>({ value: maybeCached.value.value, fromCache: true });
          }
          this.entries.delete(input.key);
        }

        const maybeFlight = e.Option.fromUndefinedOr(this.inFlight.get(input.key));
        if (e.Option.isSome(maybeFlight)) {
          const outcome = yield* e.Effect.exit(restore(e.Deferred.await(maybeFlight.value.deferred)));
          return e.Exit.map(outcome, (value): TokenCacheResult<V> => ({ value, fromCache: false }));
        }

        const generation = this.generation;
        const deferred = yield* e.Deferred.make<V, E>();
        const flight: InFlightEntry<V, E> = { generation, deferred };
        this.inFlight.set(input.key, flight);

        const outcome = yield* e.Effect.exit(restore(e.Effect.gen(input.mint)));
        if (e.Option.exists(e.Option.fromUndefinedOr(this.inFlight.get(input.key)), (current) => current === flight)) {
          this.inFlight.delete(input.key);
        }
        if (
          e.Exit.isSuccess(outcome) &&
          this.generation === generation &&
          (e.Option.isNone(this.maybeActiveSessionHash) || e.Option.contains(this.maybeActiveSessionHash, input.sessionHash))
        ) {
          const settledAt = yield* e.Clock.currentTimeMillis;
          const effectiveExpiresAt = input.expiresAtOf(outcome.value);
          if (effectiveExpiresAt - this.config.refreshMarginMs > settledAt) {
            this.storeEntry({
              key: input.key,
              sessionHash: input.sessionHash,
              value: outcome.value,
              effectiveExpiresAt,
              now: settledAt,
            });
          }
        }
        yield* e.Deferred.done(deferred, outcome);
        return e.Exit.map(outcome, (value): TokenCacheResult<V> => ({ value, fromCache: false }));
      }),
    );

    return yield* exit;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Removes `key` only if the currently cached entry still satisfies `predicate`. */
  deleteIf(key: string, predicate: (value: V) => boolean): void {
    const maybeCached = e.Option.fromUndefinedOr(this.entries.get(key));
    if (e.Option.exists(maybeCached, ({ value }) => predicate(value))) {
      this.entries.delete(key);
    }
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.inFlight.clear();
    this.maybeActiveSessionHash = e.Option.none();
  }

  /** Evicts cached entries belonging to any session other than `sessionHash`. */
  evictOtherSessions(sessionHash: string): void {
    if (e.Option.contains(this.maybeActiveSessionHash, sessionHash)) return;
    this.maybeActiveSessionHash = e.Option.some(sessionHash);
    for (const [key, entry] of this.entries) {
      if (entry.sessionHash !== sessionHash) {
        this.entries.delete(key);
      }
    }
  }

  size(): number {
    return this.entries.size;
  }

  private storeEntry(input: {
    readonly key: string;
    readonly sessionHash: string;
    readonly value: V;
    readonly effectiveExpiresAt: number;
    readonly now: number;
  }): void {
    for (const [existingKey, existing] of this.entries) {
      if (existing.effectiveExpiresAt - this.config.refreshMarginMs <= input.now) {
        this.entries.delete(existingKey);
      }
    }
    this.entries.delete(input.key);
    this.entries.set(input.key, {
      sessionHash: input.sessionHash,
      value: input.value,
      effectiveExpiresAt: input.effectiveExpiresAt,
    });
    while (this.entries.size > this.config.capacity) {
      for (const oldestKey of this.entries.keys()) {
        this.entries.delete(oldestKey);
        break;
      }
    }
  }
}
