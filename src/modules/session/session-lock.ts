import { Database } from "bun:sqlite";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { SignInFailed } from "./interface";

const unavailable = () => new SignInFailed({ reason: "Could not lock the saved Jive session on this machine" });
const busy = e.Schema.is(e.Schema.Struct({ code: e.Schema.Literal("SQLITE_BUSY") }));

export interface SessionLock {
  readonly generation: number;
  readonly maybeBinding: e.Option.Option<string>;
  /** Commit a signed-out generation before replacing or removing the file. */
  invalidate(): EffectGen<number, SignInFailed>;
  /** Commit a revocation before changing the file, or publish a new login only once the file is durable. */
  bind(digest: string): EffectGen<void, SignInFailed>;
}

/**
 * One connection per operation. Exclusive locking mode keeps the lock across the intermediate COMMIT
 * until close or process death. Never unlink the database, even at logout. A crash before publication
 * leaves a durable signed-out generation, including when there was no previous file.
 */
export function* withSessionLock<A>({ sessionFile, run }: {
  readonly sessionFile: string;
  readonly run: (lock: SessionLock) => EffectGen<A, SignInFailed>;
}): EffectGen<A, SignInFailed> {
  return yield* e.Effect.scoped(e.Effect.gen(function* () {
    const database = yield* e.Effect.acquireRelease(
      e.Effect.try({ try: () => new Database(`${sessionFile}.sqlite`), catch: unavailable }),
      (database) => e.Effect.sync(() => database.close(true)),
    );
    // Another fiber on this event loop may own the lock while awaiting the filesystem.
    yield* e.pipe(
      e.Effect.try({
        try: () => {
          database.run("PRAGMA busy_timeout = 0");
          database.run("PRAGMA locking_mode = EXCLUSIVE");
          database.run("PRAGMA synchronous = FULL");
          database.run("BEGIN EXCLUSIVE");
        },
        catch: (cause) => cause,
      }),
      e.Effect.retry({
        while: busy,
        schedule: e.Schedule.spaced("10 millis"),
        times: 500,
      }),
      e.Effect.mapError(unavailable),
    );
    // A filesystem callback can outlive an interrupted fiber. Keep the lock through its completion.
    return yield* e.Effect.uninterruptible(e.Effect.gen(function* () {
      const row = yield* e.Effect.try({
        try: () => {
          database.run("CREATE TABLE IF NOT EXISTS session_generation (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, binding TEXT)");
          if (!database.query<{ name: string }, []>("PRAGMA table_info(session_generation)").all().some(({ name }) => name === "binding")) {
            database.run("ALTER TABLE session_generation ADD COLUMN binding TEXT");
          }
          return database.query<{ generation: number; binding: string | null }, []>(
            "SELECT generation, binding FROM session_generation WHERE id = 1",
          ).get();
        },
        catch: unavailable,
      });
      const generation = row === null ? 0 : row.generation;
      const result = yield* run({
        generation,
        maybeBinding: e.Option.fromNullishOr(row?.binding),
        *invalidate() {
          return yield* e.Effect.try({
            try: () => {
              database.run("INSERT OR REPLACE INTO session_generation (id, generation) VALUES (1, ?)", [generation + 1]);
              database.run("COMMIT");
              database.run("BEGIN EXCLUSIVE");
              return generation + 1;
            },
            catch: unavailable,
          });
        },
        *bind(digest) {
          yield* e.Effect.try({
            try: () => {
              // A pre-upgrade login has no row yet. Its first server refusal must be durable too.
              database.run("INSERT INTO session_generation (id, generation, binding) VALUES (1, 0, ?) ON CONFLICT(id) DO UPDATE SET binding = excluded.binding", [digest]);
              database.run("COMMIT");
            },
            catch: unavailable,
          });
        },
      });
      if (database.inTransaction) yield* e.Effect.try({ try: () => database.run("COMMIT"), catch: unavailable });
      return result;
    }));
  }));
}
