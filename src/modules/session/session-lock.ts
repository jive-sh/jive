import { Database } from "bun:sqlite";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { SignInFailed } from "./interface";
import { OrganizationKeyCache } from "./org-key-cache/impl";

const unavailable = () => new SignInFailed({ reason: "Could not lock the saved Jive session on this machine" });
const busy = e.Schema.is(e.Schema.Struct({ code: e.Schema.Literals(["SQLITE_BUSY", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_BUSY_TIMEOUT"]) }));
const close = (database: Database) => e.Effect.sync(() => database.close(true));
export const sessionDatabaseFile = (sessionFile: string) => `${sessionFile}.sqlite`;

export interface SessionLock {
  readonly generation: number;
  readonly organizationKeys: OrganizationKeyCache;
  /** Missing cache state must never switch a published organization login to the account signer. */
  readonly organizationLogin: boolean;
  /** A personal logout during a pipeline session cancels claims without replacing the job's generation. */
  readonly personalLogout: number;
  readonly maybeBinding: e.Option.Option<string>;
  keepPipeline(digest: string): EffectGen<void, SignInFailed>;
  /** Commit a signed-out generation before replacing or removing the file. */
  invalidate(input?: { readonly organizationLogin: boolean }): EffectGen<number, SignInFailed>;
  /** Commit a revocation before changing the file, or publish a new login only once the file is durable. */
  bind(digest: string): EffectGen<void, SignInFailed>;
}

/**
 * In exclusive locking mode even a failed BEGIN can leave a shared lock behind. Two contenders
 * retrying on those connections can keep each other out indefinitely. Close before every retry,
 * including on failure to initialize the schema. Never retry the caller's file operations.
 */
const acquire = (sessionFile: string) => e.Effect.acquireRelease(
  e.Effect.gen(function* () {
    const database = yield* e.Effect.try({ try: () => new Database(sessionDatabaseFile(sessionFile)), catch: (cause) => cause });
    return yield* e.pipe(
      e.Effect.try({
        try: () => {
          database.run("PRAGMA busy_timeout = 0");
          database.run("PRAGMA synchronous = FULL");
          database.run("PRAGMA locking_mode = EXCLUSIVE");
          database.run("BEGIN EXCLUSIVE");
          database.run("CREATE TABLE IF NOT EXISTS session_generation (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, binding TEXT, personal_logout INTEGER NOT NULL DEFAULT 0)");
          database.run("CREATE TABLE IF NOT EXISTS organization_key_cache (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL)");
          const columns = database.query<{ name: string }, []>("PRAGMA table_info(session_generation)").all();
          if (!columns.some(({ name }) => name === "binding")) {
            database.run("ALTER TABLE session_generation ADD COLUMN binding TEXT");
          }
          if (!columns.some(({ name }) => name === "personal_logout")) {
            database.run("ALTER TABLE session_generation ADD COLUMN personal_logout INTEGER NOT NULL DEFAULT 0");
          }
          if (!columns.some(({ name }) => name === "organization_login")) {
            database.run("ALTER TABLE session_generation ADD COLUMN organization_login INTEGER NOT NULL DEFAULT 0");
            database.run("UPDATE session_generation SET organization_login = 1 WHERE EXISTS (SELECT 1 FROM organization_key_cache WHERE id = 1)");
          }
          const row = database.query<{ generation: number; binding: string | null; personalLogout: number; organizationLogin: number }, []>(
            "SELECT generation, binding, personal_logout AS personalLogout, organization_login AS organizationLogin FROM session_generation WHERE id = 1",
          ).get();
          return { database, row };
        },
        catch: (cause) => cause,
      }),
      e.Effect.onError(() => close(database)),
    );
  }),
  ({ database }) => close(database),
);

/**
 * Exclusive locking mode keeps the lock across the intermediate COMMIT
 * until close or process death. Never unlink the database, even at logout. A crash before publication
 * leaves a durable signed-out generation, including when there was no previous file.
 */
export function* withSessionLock<A>({ sessionFile, homeDirectory, fs, run }: {
  readonly homeDirectory: string;
  readonly fs: e.FileSystem.FileSystem;
  readonly sessionFile: string;
  readonly run: (lock: SessionLock) => EffectGen<A, SignInFailed>;
}): EffectGen<A, SignInFailed> {
  return yield* e.Effect.scoped(e.Effect.gen(function* () {
    // Another fiber on this event loop may own the lock while awaiting the filesystem.
    const { database, row } = yield* e.pipe(
      acquire(sessionFile),
      e.Effect.retry({
        while: busy,
        schedule: e.Schedule.spaced("10 millis"),
        times: 500,
      }),
      e.Effect.mapError(unavailable),
    );
    // A filesystem callback can outlive an interrupted fiber. Keep the lock through its completion.
    return yield* e.Effect.uninterruptible(e.Effect.gen(function* () {
      const generation = row === null ? 0 : row.generation;
      const result = yield* run({
        organizationKeys: new OrganizationKeyCache({ database, homeDirectory, fs }),
        organizationLogin: row !== null && row.organizationLogin !== 0,
        generation,
        personalLogout: row === null ? 0 : row.personalLogout,
        maybeBinding: e.Option.fromNullishOr(row?.binding),
        *keepPipeline(digest) {
          yield* e.Effect.try({
            try: () => {
              // Bind legacy job files too, so a delayed personal refresh cannot replace one after logout.
              database.run(
                "INSERT INTO session_generation (id, generation, binding, personal_logout) VALUES (1, 0, ?, 1) " +
                "ON CONFLICT(id) DO UPDATE SET binding = excluded.binding, personal_logout = personal_logout + 1", [digest],
              );
              // A cleanup failure must not roll back cancellation of an outstanding personal claim.
              database.run("COMMIT");
            },
            catch: unavailable,
          });
        },
        *invalidate(input) {
          return yield* e.Effect.try({
            try: () => {
              database.run(
                "INSERT OR REPLACE INTO session_generation (id, generation, organization_login) VALUES (1, ?, ?)",
                [generation + 1, input?.organizationLogin ? 1 : 0],
              );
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
