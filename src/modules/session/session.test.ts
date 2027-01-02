import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, type JiveServerError, type SessionAccount } from "@/modules/jive-server/interface";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { platformWithHome } from "@/test-platform";
import { SessionImpl } from "./impl";
import { SignedInAccount, SignInFailed, type ISession } from "./interface";
import { InsideDaemonSignInRouteImpl } from "./sign-in-route";

/**
 * `~/.jive/session.json` byte for byte: every installed version of jive on the machine reads the file whichever of them
 * wrote it last, so what is written here must stay what 0.35.1 wrote, and what it wrote must stay readable.
 */

const home = realpathSync(mkdtempSync(path.join(tmpdir(), "js-")));
const { sessionFile } = jiveHomePaths(home);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const server: {
  account: () => e.Effect.Effect<e.Option.Option<SessionAccount>, JiveServerError>;
  readonly asked: Array<{ readonly sessionToken: string; readonly renew: boolean }>;
} = {
  account: () => e.Effect.succeedNone,
  asked: [],
};
const layer = e.pipe(
  SessionImpl.Layer,
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(
    GitHubActionsIdentityImpl.mockLayer({
      *idToken(audience) {
        return `id-token-for-${audience}`;
      },
    }),
  ),
  e.Layer.provideMerge(
    JiveServerImpl.mockLayer({
      *accountOf({ sessionToken }, { renew }) {
        server.asked.push({ sessionToken, renew });
        return yield* server.account();
      },
      *signInPipeline(idToken) {
        return { sessionToken: `session-for-${idToken}`, expiresAt: 9_000 };
      },
    }),
  ),
  e.Layer.provideMerge(platformWithHome(home)),
  e.Layer.provideMerge(BunServices.layer),
);
const use = <A, E>(ask: (session: ISession) => EffectGen<A, E>) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const session = yield* modules.session;
        return yield* e.Effect.result(e.Effect.gen(() => ask(session)));
      }),
      e.Effect.provide(layer),
    ),
  );

const written = () => readFileSync(sessionFile, "utf8");
const store = (text: string) => {
  mkdirSync(path.dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, text, { mode: 0o600 });
};
const confirms = (username: string) => () => e.Effect.succeedSome({ username, sessionExpiresAt: 5_000 });
const unreachable = () =>
  e.Effect.fail(new JiveServerUnreachable({ call: "accounts:me", url: "https://api.jive.example", transportFailure: "TransportError" }));

beforeEach(() => {
  rmSync(sessionFile, { force: true });
  server.account = () => e.Effect.succeedNone;
  server.asked.length = 0;
});

describe("what is written", () => {
  test("a session the daemon claimed leaves only the owner-only session and its lock", async () => {
    rmSync(path.dirname(sessionFile), { recursive: true, force: true });
    await use((session) => session.adopt({ sessionToken: "claimed", expiresAt: 1_000 }));
    expect(written()).toBe('{"sessionToken":"claimed","expiresAt":1000}\n');
    expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(sessionFile)).mode & 0o777).toBe(0o700);
    expect(readdirSync(path.dirname(sessionFile)).sort()).toEqual([path.basename(sessionFile), `${path.basename(sessionFile)}.lock`]);
  });

  test("a job's session, marked as a job's", async () => {
    expect(await use((session) => session.signInAsPipeline())).toEqual(
      e.Result.succeed({ sessionToken: "session-for-id-token-for-https://api.jive.sh", expiresAt: 9_000 }),
    );
    expect(written()).toBe('{"sessionToken":"session-for-id-token-for-https://api.jive.sh","expiresAt":9000,"pipeline":true}\n');
  });

  test("a session the server confirms, with its end and its username", async () => {
    store('{"sessionToken":"t","expiresAt":1}\n');
    server.account = confirms("ada");
    const session = { sessionToken: "t", expiresAt: 1 };
    expect(await use((sessions) => sessions.checkWithServer(session, { renew: false }))).toEqual(
      e.Result.succeed(e.Option.some({ username: "ada", session: { sessionToken: "t", expiresAt: 5_000 } })),
    );
    expect(written()).toBe('{"sessionToken":"t","expiresAt":5000,"username":"ada"}\n');
  });

  test("a session the server ended, marked as ended, its username gone", async () => {
    store('{"sessionToken":"t","expiresAt":1,"username":"ada"}\n');
    expect(await use((sessions) => sessions.checkWithServer({ sessionToken: "t", expiresAt: 1 }, { renew: false }))).toEqual(e.Result.succeed(e.Option.none()));
    expect(written()).toBe('{"sessionToken":"t","expiresAt":1,"endedByServer":true}\n');
  });

  test("checking an account or signing out never sends, renews or ends a pipeline session", async () => {
    const job = { sessionToken: "job", expiresAt: Date.now() + 60_000 };
    const original = JSON.stringify({ ...job, pipeline: true, fromALaterJive: true }) + "\n";
    store(original);
    for (const renew of [true, false]) {
      expect(await use((sessions) => sessions.checkWithServer(job, { renew }))).toEqual(e.Result.succeed(e.Option.none()));
      expect(await use((sessions) => sessions.whoIsSignedIn({ renew }))).toEqual(e.Result.succeed(SignedInAccount.SignedOut()));
    }
    expect(server.asked).toEqual([]);
    expect(e.Result.isSuccess(await use((sessions) => sessions.forget({ clearKeys: false })))).toBe(true);
    expect(written()).toBe(original);
    expect(await use((sessions) => sessions.currentPipeline())).toEqual(e.Result.succeed(e.Option.some(job)));
    expect(await use((sessions) => sessions.currentUser())).toEqual(e.Result.succeed(e.Option.none()));
  });

  test("a delayed account refusal cannot end a pipeline session saved while the request was in flight", async () => {
    store('{"sessionToken":"t","expiresAt":1}\n');
    const job = JSON.stringify({ sessionToken: "t", expiresAt: Date.now() + 60_000, pipeline: true }) + "\n";
    server.account = () => {
      store(job);
      return e.Effect.succeedNone;
    };
    await use((sessions) => sessions.checkWithServer({ sessionToken: "t", expiresAt: 1 }, { renew: false }));
    expect(server.asked).toHaveLength(1);
    expect(written()).toBe(job);
  });

  test("nothing, when another program has signed in since", async () => {
    const other = '{"sessionToken":"newer","expiresAt":7}\n';
    store(other);
    for (const account of [confirms("ada"), () => e.Effect.succeedNone]) {
      server.account = account;
      await use((sessions) => sessions.checkWithServer({ sessionToken: "t", expiresAt: 1 }, { renew: false }));
      expect(written()).toBe(other);
    }
  });

  test("nothing, when the server can't be reached or refuses to say", async () => {
    const kept = '{"sessionToken":"t","expiresAt":1,"username":"ada"}\n';
    store(kept);
    for (const account of [unreachable, () => e.Effect.fail(new JiveServerRefused({ call: "accounts:me", reason: "try later" }))]) {
      server.account = account;
      expect(e.Result.isFailure(await use((sessions) => sessions.checkWithServer({ sessionToken: "t", expiresAt: 1 }, { renew: false })))).toBe(true);
      expect(written()).toBe(kept);
    }
  });

  test.skipIf(userInfo().uid === 0)("a folder nobody may write to fails a sign-in with why", async () => {
    store("");
    rmSync(sessionFile);
    chmodSync(path.dirname(sessionFile), 0o500);
    try {
      const failed = await use((session) => session.adopt({ sessionToken: "claimed", expiresAt: 1_000 }));
      expect(failed).toEqual(e.Result.fail(new SignInFailed({ reason: expect.stringContaining(`could not save the session to ${sessionFile}: `) })));
    } finally {
      chmodSync(path.dirname(sessionFile), 0o700);
    }
  });
});

describe("what is read", () => {
  const session = { sessionToken: "t", expiresAt: 1 };
  const reads = () =>
    use(function* (sessions) {
      return {
        current: e.Option.map(yield* sessions.current(), ({ sessionToken, expiresAt }) => ({ sessionToken, expiresAt })),
        user: yield* sessions.currentUser(),
        pipeline: e.Option.map(yield* sessions.currentPipeline(), ({ sessionToken, expiresAt }) => ({ sessionToken, expiresAt })),
        lastIssued: yield* sessions.lastIssued(),
      };
    });
  test.each([
    { file: '{"sessionToken":"t","expiresAt":1}', live: true, pipeline: false, issued: true },
    { file: '{"sessionToken":"t","expiresAt":1,"username":"ada"}\n', live: true, pipeline: false, issued: true },
    { file: '{"sessionToken":"t","expiresAt":1,"pipeline":true}\n', live: false, pipeline: false, issued: false },
    { file: '{"sessionToken":"t","expiresAt":1,"endedByServer":true}\n', live: false, pipeline: false, issued: true },
    { file: '{"sessionToken":"t","expiresAt":1,"endedByServer":true,"pipeline":true}\n', live: false, pipeline: false, issued: false },
    { file: '{"sessionToken":"t","expiresAt":1,"fromALaterJive":7}\n', live: true, pipeline: false, issued: true },
    { file: '{"sessionToken":"","expiresAt":1}\n', live: false, pipeline: false, issued: false },
    { file: '{"sessionToken":"t","expiresAt":1,"username":null}\n', live: false, pipeline: false, issued: false },
    { file: '{"sessionToken":"t","expiresAt":1,"endedByServer":false}\n', live: false, pipeline: false, issued: false },
    { file: "not JSON", live: false, pipeline: false, issued: false },
  ])("$file", async ({ file, live, pipeline, issued }) => {
    store(file);
    const when = (is: boolean) => (is ? e.Option.some(session) : e.Option.none());
    expect(await reads()).toEqual(e.Result.succeed({ current: when(live), user: when(live && !pipeline), pipeline: when(pipeline), lastIssued: when(issued) }));
  });

  test("a live legacy pipeline session is excluded from personal reads, lastIssued and ensureSignedIn", async () => {
    const job = { sessionToken: "job-live", expiresAt: Date.now() + 60_000 };
    const original = JSON.stringify({ ...job, pipeline: true, fromALaterJive: true }) + "\n";
    store(original);
    expect(await reads()).toEqual(
      e.Result.succeed({
        current: e.Option.some(job),
        user: e.Option.none(),
        pipeline: e.Option.some(job),
        lastIssued: e.Option.none(),
      }),
    );
    expect(e.Result.isFailure(await use((sessions) => sessions.ensureSignedIn()))).toBe(true);
    expect(written()).toBe(original);
  });

  test("no file is no session, and signing out twice is fine", async () => {
    expect(await reads()).toEqual(
      e.Result.succeed({ current: e.Option.none(), user: e.Option.none(), pipeline: e.Option.none(), lastIssued: e.Option.none() }),
    );
    store('{"sessionToken":"t","expiresAt":1}');
    await use((sessions) => sessions.forget({ clearKeys: false }));
    await use((sessions) => sessions.forget({ clearKeys: false }));
    expect(existsSync(sessionFile)).toBe(false);
  });
});

describe("who is signed in", () => {
  const whoIs = (renew: boolean) => use((sessions) => sessions.whoIsSignedIn({ renew }));

  test("nobody, without a session or with one that ended, and the server isn't asked", async () => {
    expect(await whoIs(false)).toEqual(e.Result.succeed(SignedInAccount.SignedOut()));
    store('{"sessionToken":"t","expiresAt":1,"endedByServer":true}');
    expect(await whoIs(true)).toEqual(e.Result.succeed(SignedInAccount.SignedOut()));
    expect(server.asked).toEqual([]);
  });

  test("only a person asking renews the personal session", async () => {
    server.account = confirms("ada");
    for (const renew of [true, false]) {
      store('{"sessionToken":"t","expiresAt":1}');
      expect(await whoIs(renew)).toEqual(e.Result.succeed(SignedInAccount.Confirmed({ username: "ada", session: { sessionToken: "t", expiresAt: 5_000 } })));
    }
    expect(server.asked.map(({ renew }) => renew)).toEqual([true, false]);
  });

  test("the saved name, unconfirmed, while the server can't be reached", async () => {
    server.account = unreachable;
    for (const [file, maybeUsername] of [
      ['{"sessionToken":"t","expiresAt":1,"username":"ada"}', e.Option.some("ada")],
      ['{"sessionToken":"t","expiresAt":1}', e.Option.none()],
    ] as const) {
      store(file);
      expect(await whoIs(false)).toEqual(
        e.Result.succeed(
          SignedInAccount.Unconfirmed({ maybeUsername, session: { sessionToken: "t", expiresAt: 1 }, unreachableUrl: "https://api.jive.example" }),
        ),
      );
    }
  });

  test("nobody, once the server says the session ended", async () => {
    store('{"sessionToken":"t","expiresAt":1}');
    expect(await whoIs(false)).toEqual(e.Result.succeed(SignedInAccount.SignedOut()));
  });
});
