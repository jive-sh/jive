import { BunServices } from "@effect/platform-bun";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { platformWithHome } from "@/test-platform";
import { SessionImpl } from "./impl";
import type { ISession, SessionChanged, SignInFailed } from "./interface";
import type { JiveServerRefused } from "@/modules/jive-server/interface";
import { InsideDaemonSignInRouteImpl } from "./sign-in-route";

function fixture() {
  const home = mkdtempSync(path.join(process.env["HOME"]!, "durability-"));
  const { sessionFile, jiveHome } = jiveHomePaths(home);
  mkdirSync(jiveHome, { mode: 0o700 });
  // Rebuild the services on every invocation to discard all in-memory state.
  const run = <A>(use: (session: ISession) => EffectGen<A, string | SignInFailed | SessionChanged | JiveServerRefused>) => e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () { return yield* use(yield* modules.session); }),
    e.Effect.provide(e.pipe(
      SessionImpl.Layer,
      e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
      e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(JiveServerImpl.mockLayer({ *accountOf() { return e.Option.none(); } })),
      e.Layer.provideMerge(platformWithHome(home)),
      e.Layer.provideMerge(BunServices.layer),
    )),
  ));
  return { home, sessionFile, run };
}

test("a reader releases its locks before retrying so another process can commit during schema upgrade", async () => {
  const { home, sessionFile } = fixture();
  const writer = new Database(sessionFile + ".sqlite");
  try {
    writeFileSync(sessionFile, JSON.stringify({ sessionToken: "fixture", expiresAt: 1 }), { mode: 0o600 });
    writer.run("PRAGMA busy_timeout = 0");
    writer.run("CREATE TABLE session_generation (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL)");
    // A reserved lock permits a shared reader but prevents it from upgrading to an exclusive lock.
    writer.run("BEGIN IMMEDIATE");
    writer.run("INSERT INTO session_generation (id, generation) VALUES (1, 0)");
    const child = Bun.spawn(["bun", path.join(import.meta.dir, "paused-writer.fixture.ts"), "lock-retry"], {
      env: { ...process.env, HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    try {
      expect((await child.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("!"));
      // The reader is paused inside the retry delay. Its old connection would block this commit.
      writer.run("COMMIT");
      child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(writer.query("SELECT personal_logout, binding FROM session_generation").get()).toEqual({ personal_logout: 0, binding: null });
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  } finally {
    writer.close(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

test.each([{ pipeline: false }, { pipeline: true }])(
  "personal logout preserves only a legacy job and rejects a delayed personal refresh (pipeline: $pipeline)",
  async ({ pipeline }) => {
    const { home, sessionFile, run } = fixture();
    try {
      const old = { sessionToken: "original", expiresAt: 1, ...(pipeline ? { pipeline: true } : {}) };
      writeFileSync(sessionFile, JSON.stringify(old), { mode: 0o600 });
      const active = () => run(function* (session) {
        return e.Option.isSome(pipeline ? yield* session.currentPipeline() : yield* session.current());
      });
      expect(await active()).toBe(true);
      const staged = sessionFile + ".legacy";
      writeFileSync(staged, JSON.stringify({ sessionToken: old.sessionToken, expiresAt: 2 }), { mode: 0o600 });
      await run((session) => session.forget());
      expect(existsSync(sessionFile)).toBe(pipeline);
      expect(await active()).toBe(pipeline);
      renameSync(staged, sessionFile);
      expect(await active()).toBe(false);
      await run(function* (session) {
        expect(e.Option.isNone(yield* session.lastIssued())).toBe(true);
        expect(e.Option.isNone(yield* session.current())).toBe(true);
        expect(e.Option.isNone(yield* session.currentPipeline())).toBe(true);
        expect((yield* session.whoIsSignedIn())._tag).toBe("SignedOut");
        const pending = yield* session.beginSignIn();
        expect(e.Option.isNone(pending.previousSession)).toBe(true);
        yield* pending.adopt({ sessionToken: "fresh", expiresAt: 3 });
      });
      expect(await run(function* (session) { return e.Option.isSome(yield* session.current()); })).toBe(true);
      writeFileSync(staged, JSON.stringify(old), { mode: 0o600 });
      renameSync(staged, sessionFile);
      expect(await active()).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("a delayed legacy renewal cannot reactivate an upgraded login the server ended", async () => {
  const { home, sessionFile, run } = fixture();
  try {
    const login = { sessionToken: "fixture-retired", expiresAt: 1 };
    writeFileSync(sessionFile, JSON.stringify(login), { mode: 0o600 });
    const staged = sessionFile + ".legacy";
    writeFileSync(staged, JSON.stringify({ ...login, expiresAt: 2 }), { mode: 0o600 });
    await run(function* (session) {
      expect(e.Option.isSome(yield* session.current())).toBe(true);
      expect((yield* session.whoIsSignedIn())._tag).toBe("SignedOut");
      expect(e.Option.isSome(yield* session.lastIssued())).toBe(true);
    });
    renameSync(staged, sessionFile);
    expect(await run(function* (session) { return e.Option.isNone(yield* session.current()); })).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a legacy refresh of the active login works, but a file stamped before reissue does not", async () => {
  const { home, sessionFile, run } = fixture();
  try {
    const login = { sessionToken: "fixture-same-credential", expiresAt: 1 };
    await run((session) => session.adopt(login));
    const first = readFileSync(sessionFile);
    const legacy = { ...login, expiresAt: 2, username: "tester" };
    writeFileSync(sessionFile, JSON.stringify(legacy));
    expect(await run(function* (session) { return e.Option.exists(yield* session.current(), (value) => value.expiresAt === 2); })).toBe(true);
    await run((session) => session.forget());
    await run((session) => session.adopt(login));
    writeFileSync(sessionFile, first);
    expect(await run(function* (session) { return e.Option.isNone(yield* session.current()); })).toBe(true);
    expect(readFileSync(sessionFile + ".sqlite").includes(login.sessionToken)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([{ stage: "renamed" }, { stage: "removed" }])(
  "a process killed after the file was $stage leaves no published login and invalidates older sign-ins",
  async ({ stage }) => {
    const { home, sessionFile, run } = fixture();
    try {
      // For a rename, start empty so only the committed generation can reject the old response.
      // For a removal, stage a legacy refresh while the original credential is still live.
      const staged = sessionFile + ".legacy";
      if (stage === "removed") {
        const original = { sessionToken: "fixture-removed", expiresAt: 1 };
        await run((session) => session.adopt(original));
        writeFileSync(staged, JSON.stringify({ ...original, expiresAt: 2 }), { mode: 0o600 });
      }
      const pending = await run((session) => session.beginSignIn());
      const child = Bun.spawn(["bun", path.join(import.meta.dir, "paused-writer.fixture.ts"), stage], {
        env: { ...process.env, HOME: home }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      try {
        expect((await child.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("!"));
        expect(existsSync(sessionFile)).toBe(stage === "renamed");
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
      expect(child.signalCode).toBe("SIGKILL");
      if (stage === "removed") renameSync(staged, sessionFile);
      await run(function* (session) {
        expect(e.Option.isNone(yield* session.current())).toBe(true);
        expect(e.Option.isNone(yield* session.lastIssued())).toBe(true);
        const adoption = yield* e.Effect.result(e.Effect.gen(() => pending.adopt({ sessionToken: "late", expiresAt: 2 })));
        expect(e.Result.isFailure(adoption) && adoption.failure.reason).toContain("session changed");
        yield* session.adopt({ sessionToken: "recovered", expiresAt: 3 });
      });
      expect(await run(function* (session) { return e.Option.exists(yield* session.current(), (value) => value.expiresAt === 3); })).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000,
);
