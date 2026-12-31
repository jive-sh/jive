import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { CiJobSessions, type CiJobSession } from "./ci-job";
import { SignInFailed } from "./interface";

interface Fixture {
  readonly env: Map<string, string>;
  readonly fs: e.FileSystem.FileSystem;
  readonly store: CiJobSessions;
  readonly reader: CiJobSessions;
  readonly session: CiJobSession;
  readonly directory: string;
  readonly file: string;
}

const use = (check: (fixture: Fixture) => EffectGen<void, e.PlatformError.PlatformError | SignInFailed>) => {
  const env = new Map(
    Object.entries({
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "acme/lib",
      GITHUB_REPOSITORY_ID: "421",
      GITHUB_JOB: "build",
      GITHUB_RUN_ID: "120",
      GITHUB_RUN_ATTEMPT: "1",
    }),
  );
  const platform = OSPlatformImpl.mockLayer({
    *readEnv(name) {
      return e.Option.fromUndefinedOr(env.get(name));
    },
  });
  return e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const fs = yield* e.FileSystem.FileSystem;
        const temp = yield* fs.makeTempDirectoryScoped();
        env.set("RUNNER_TEMP", temp);
        const directory = path.join(temp, ".jive-ci");
        const os = yield* OSPlatform;
        const store = new CiJobSessions(fs, os);
        const reader = new CiJobSessions(fs, os);
        const session = {
          organization: "acme",
          url: "https://acme.example",
          sessionToken: "job-session",
          expiresAt: (yield* e.Clock.currentTimeMillis) + 60_000,
        };
        yield* check({ env, fs, store, reader, session, directory, file: path.join(directory, "session.json") });
      }),
      e.Effect.scoped,
      e.Effect.provide(platform),
      e.Effect.provide(BunServices.layer),
    ),
  );
};

test("a fresh reader can only reuse this job's private session and its original endpoint", () =>
  use(function* ({ fs, store, reader, session, directory, file, env }) {
    expect(yield* store.current("acme")).toEqual(e.Option.none());
    expect(yield* fs.exists(directory)).toBe(false);
    yield* store.replace("acme", function* () {
      return session;
    });
    expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
    expect((yield* fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(yield* fs.readDirectory(directory)).toEqual(["session.json"]);
    expect([...env.values()]).not.toContain(session.sessionToken);
    env.set("JIVE_WORKSPACE_DEPLOYMENT_URL", "https://another.example");
    expect(yield* reader.current("acme")).toEqual(e.Option.some(session));
    expect(yield* reader.current("another")).toEqual(e.Option.none());
  }));

test.each([
  { key: "GITHUB_ACTIONS", changed: "false" },
  { key: "GITHUB_REPOSITORY", changed: "acme/other" },
  { key: "GITHUB_REPOSITORY_ID", changed: "422" },
  { key: "GITHUB_JOB", changed: "deploy" },
  { key: "GITHUB_RUN_ID", changed: "121" },
  { key: "GITHUB_RUN_ATTEMPT", changed: "2" },
  { key: "RUNNER_TEMP", changed: "relative/path" },
])("a different or missing $key cannot reuse the session", ({ key, changed }) =>
  use(function* ({ env, store, session }) {
    yield* store.replace("acme", function* () {
      return session;
    });
    env.set(key, changed);
    expect(yield* store.current("acme")).toEqual(e.Option.none());
    env.delete(key);
    expect(yield* store.current("acme")).toEqual(e.Option.none());
    let exchanged = false;
    const login = yield* e.Effect.result(
      e.Effect.gen(() =>
        store.replace("acme", function* () {
          exchanged = true;
          return session;
        }),
      ),
    );
    expect(e.Result.isFailure(login)).toBe(true);
    expect(exchanged).toBe(false);
  }),
);

test("a refused exchange invalidates the old session before asking for another", () =>
  use(function* ({ fs, file, session, store }) {
    yield* store.replace("acme", function* () {
      return session;
    });
    const refused = new SignInFailed({ reason: "refused" });
    const login = yield* e.Effect.result(
      e.Effect.gen(() =>
        store.replace("acme", function* () {
          expect(yield* store.current("acme")).toEqual(e.Option.none());
          return yield* refused;
        }),
      ),
    );
    expect(login).toEqual(e.Result.fail(refused));
    expect(yield* fs.exists(file)).toBe(false);
  }));

test("a response for another organization is never published", () =>
  use(function* ({ fs, store, session, file }) {
    const login = yield* e.Effect.result(
      e.Effect.gen(() =>
        store.replace("other", function* () {
          return session;
        }),
      ),
    );
    expect(e.Result.isFailure(login)).toBe(true);
    expect(yield* fs.exists(file)).toBe(false);
  }));

test("expiry is an absolute millisecond timestamp, checked both on login and on reuse", () =>
  use(function* ({ store, fs, session, file }) {
    const expired = { ...session, expiresAt: yield* e.Clock.currentTimeMillis };
    const login = yield* e.Effect.result(
      e.Effect.gen(() =>
        store.replace("acme", function* () {
          return expired;
        }),
      ),
    );
    expect(e.Result.isFailure(login)).toBe(true);
    expect(yield* fs.exists(file)).toBe(false);
    yield* store.replace("acme", function* () {
      return session;
    });
    const saved = yield* fs.readFileString(file);
    yield* fs.writeFileString(file, saved.replace(String(session.expiresAt), String(expired.expiresAt)));
    expect(yield* store.current("acme")).toEqual(e.Option.none());
    yield* fs.writeFileString(file, "invalid JSON");
    expect(yield* store.current("acme")).toEqual(e.Option.none());
  }));

test.each([{ unsafe: "directory mode" }, { unsafe: "file mode" }, { unsafe: "directory symlink" }, { unsafe: "file symlink" }, { unsafe: "hard link" }])(
  "rejects unsafe storage before exchange or reuse with $unsafe",
  ({ unsafe }) =>
    use(function* ({ store, fs, directory, file, session }) {
      yield* store.replace("acme", function* () {
        return session;
      });
      const original = yield* fs.readFileString(file);
      if (unsafe === "directory mode") yield* fs.chmod(directory, 0o755);
      if (unsafe === "file mode") yield* fs.chmod(file, 0o640);
      if (unsafe === "hard link") yield* fs.link(file, file + ".link");
      if (unsafe === "directory symlink" || unsafe === "file symlink") {
        const entry = unsafe === "directory symlink" ? directory : file;
        yield* fs.rename(entry, entry + ".real");
        yield* fs.symlink(entry + ".real", entry);
      }
      expect(yield* store.current("acme")).toEqual(e.Option.none());
      let exchanged = false;
      const login = yield* e.Effect.result(
        e.Effect.gen(() =>
          store.replace("acme", function* () {
            exchanged = true;
            return session;
          }),
        ),
      );
      expect(e.Result.isFailure(login)).toBe(true);
      expect(exchanged).toBe(false);
      expect(yield* fs.readFileString(file)).toBe(original);
    }),
);

test("a directory replaced with a link during the exchange cannot redirect publication", () =>
  use(function* ({ store, fs, directory, session }) {
    const target = directory + ".other";
    const login = yield* e.Effect.result(
      e.Effect.gen(() =>
        store.replace("acme", function* () {
          yield* e.Effect.orDie(fs.rename(directory, target));
          yield* e.Effect.orDie(fs.symlink(target, directory));
          return session;
        }),
      ),
    );
    expect(e.Result.isFailure(login)).toBe(true);
    expect(yield* fs.readDirectory(target)).toEqual([]);
  }));

test("a failed rename leaves no staging file, session or credential in the error", () =>
  use(function* ({ store, fs, directory, file, session }) {
    yield* store.replace("acme", function* () {
      return session;
    });
    const login = yield* e.Effect.result(
      e.Effect.gen(() =>
        store.replace("acme", function* () {
          yield* e.Effect.orDie(fs.makeDirectory(file));
          return session;
        }),
      ),
    );
    expect(e.Result.isFailure(login)).toBe(true);
    expect(JSON.stringify(login)).not.toContain(session.sessionToken);
    expect(yield* fs.readDirectory(directory)).toEqual(["session.json"]);
    expect(yield* fs.readDirectory(file)).toEqual([]);
    expect(yield* store.current("acme")).toEqual(e.Option.none());
  }));
