import { Database } from "bun:sqlite";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import type { jiveHomePaths } from "@/jive-home";
import { SignInFailed } from "./interface";

const busy = e.Schema.is(e.Schema.Struct({ code: e.Schema.Literals(["SQLITE_BUSY", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_TIMEOUT"]) }));
const close = (db: Database) => e.Effect.sync(() => db.close());

/** The daemon and CLI write the same files. Hold a cross-process lock only for local reads and writes, never for server calls. */
export class SessionFiles {
  constructor(
    private readonly fs: e.FileSystem.FileSystem,
    private readonly paths: ReturnType<typeof jiveHomePaths>,
  ) {}

  *locked<A, E>(work: () => EffectGen<A, E>): EffectGen<A, E | SignInFailed> {
    const { jiveHome, sessionFile } = this.paths;
    const lock = `${sessionFile}.lock`;
    yield* this.hasEntry(jiveHome, "Directory");
    yield* e.pipe(
      this.fs.makeDirectory(jiveHome, { recursive: true, mode: 0o700 }),
      e.Effect.mapError(({ message }) => new SignInFailed({ reason: `could not save the session to ${sessionFile}: ${message}` })),
    );
    yield* this.hasEntry(lock, "File");
    // SQLite releases the OS lock even if a writer crashes. No credential is stored in the lock file.
    const acquire = e.Effect.gen(function* () {
      const db = yield* e.Effect.try({ try: () => new Database(lock), catch: (cause) => cause });
      yield* e.pipe(
        e.Effect.try({
          try: () => {
            db.run("PRAGMA busy_timeout = 0");
            db.run("BEGIN EXCLUSIVE");
          },
          catch: (cause) => cause,
        }),
        e.Effect.onError(() => close(db)),
      );
      return db;
    });
    return yield* e.Effect.acquireUseRelease(
      e.pipe(
        acquire,
        e.Effect.retry({ while: busy, schedule: e.Schedule.spaced("10 millis"), times: 500 }),
        e.Effect.mapError(() => new SignInFailed({ reason: `could not save the session to ${sessionFile}: could not lock the session` })),
      ),
      () => e.Effect.uninterruptible(e.Effect.gen(work)),
      close,
    );
  }

  /** Reject links and unexpected entry types before descending into a directory or touching a credential. */
  *hasEntry(file: string, type: "File" | "Directory"): EffectGen<boolean, SignInFailed> {
    const result = yield* e.Effect.result(this.fs.lstat(file));
    if (e.Result.isFailure(result)) {
      if (result.failure.reason._tag === "NotFound") return false;
      return yield* new SignInFailed({ reason: `Could not inspect ${file}` });
    }
    if (result.success.type !== type) return yield* new SignInFailed({ reason: `Unexpected entry at ${file}` });
    return true;
  }

  *clearKeys(): EffectGen<void, SignInFailed> {
    const { obsoletePublicKeyFile, organizationPublicKeyDirectory } = this.paths;
    if (!(yield* this.hasEntry(path.dirname(obsoletePublicKeyFile), "Directory"))) return;
    const failed = () => new SignInFailed({ reason: "Could not remove all cached Jive SSH public keys on this machine" });
    const account = yield* e.Effect.result(this.fs.remove(obsoletePublicKeyFile, { force: true }));
    if (yield* this.hasEntry(organizationPublicKeyDirectory, "Directory")) {
      const names = yield* e.pipe(this.fs.readDirectory(organizationPublicKeyDirectory), e.Effect.mapError(failed));
      for (const name of names) {
        if (!/^[a-z0-9][a-z0-9-]*\.pub$/.test(name)) continue;
        yield* e.pipe(this.fs.remove(path.join(organizationPublicKeyDirectory, name), { force: true }), e.Effect.mapError(failed));
      }
    }
    if (e.Result.isFailure(account)) return yield* failed();
  }
}
