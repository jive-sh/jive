import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import type { GitIdentity } from "@/modules/git/identity";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import { SessionImpl } from "@/modules/session/impl";
import { platformWithHome } from "@/test-platform";
import { OrganizationKeyImpl } from "./impl";
import { NoJiveSession, type IOrganizationKey } from "./interface";

/** Which public keys this machine keeps, and with which session it asks for a signature, against a server made up here. */

const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jk-")));
const paths = jiveHomePaths(home);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB jive.sh";
const refusal = new JiveServerRefused({ call: "keys:signWithSshKey", reason: "no" });
const unreachable = new JiveServerUnreachable({ call: "keys:signWithSshKey", url: "https://api.jive.example", transportFailure: "TransportError" });
const refusedNow: () => e.Effect.Effect<Uint8Array, JiveServerError> = () => e.Effect.fail(refusal);

const world = {
  /** The sessions this machine has, one after the other; the last stays. */
  sessions: e.Array.empty<string>(),
  /** Whether the server says a session still holds. */
  honours: true,
  sign: refusedNow,
  organizationKey: publicKey,
  maybeGitIdentity: e.Option.none<GitIdentity>(),
  asked: e.Array.empty<string>(),
};
beforeEach(() => {
  rmSync(path.dirname(paths.organizationPublicKeyDirectory), { recursive: true, force: true });
  Object.assign(world, { sessions: ["first"], honours: true, sign: refusedNow, organizationKey: publicKey, maybeGitIdentity: e.Option.none(), asked: [] });
});
const currentSession = (): e.Option.Option<Session> => e.Option.map(e.Array.head(world.sessions), (sessionToken) => ({ sessionToken, expiresAt: 1 }));

const layer = e.pipe(
  OrganizationKeyImpl.Layer,
  e.Layer.provide(
    SessionImpl.mockLayer({
      *currentUser() {
        return currentSession();
      },
      *checkWithServer(session) {
        world.asked.push(`does ${session.sessionToken} hold?`);
        if (world.honours) return e.Option.some({ username: "ada", session });
        world.sessions.shift();
        return e.Option.none();
      },
    }),
  ),
  e.Layer.provide(
    JiveServerImpl.mockLayer({
      *gitIdentityOf(session) {
        world.asked.push(`identity as ${session.sessionToken}`);
        if (!world.honours) return yield* new JiveServerRefused({ call: "accounts:gitIdentity", reason: "Session ended" });
        if (world.sessions.length > 1) world.sessions.shift();
        return world.maybeGitIdentity;
      },
      *organizationSshPublicKey({ session, organization }) {
        world.asked.push(`key of ${organization} as ${session.sessionToken}`);
        return e.Option.liftPredicate(world.organizationKey, (key) => key !== "");
      },
      *signWithOrganizationSshKey({ session }) {
        world.asked.push(`sign as ${session.sessionToken}`);
        return yield* world.sign();
      },
    }),
  ),
  e.Layer.provideMerge(platformWithHome(home)),
  e.Layer.provideMerge(BunServices.layer),
);
const use = <A, E>(ask: (organizationKey: IOrganizationKey) => EffectGen<A, E>) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const organizationKey = yield* modules.organizationKey;
        return yield* e.Effect.result(e.Effect.gen(() => ask(organizationKey)));
      }),
      e.Effect.provide(layer),
    ),
  );
const data = Uint8Array.of(7);
const refusedFor = (reason: string) => e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason }));

describe("a signature", () => {
  test("with no session is refused before the server is asked", async () => {
    world.sessions = [];
    expect(await use((keys) => keys.ensureOrganization("acme"))).toEqual(e.Result.fail(expect.objectContaining({ _tag: "SignInFailed" })));
    expect(await use((keys) => keys.signForOrganization("acme", data))).toEqual(e.Result.fail(new NoJiveSession()));
    expect(world.asked).toEqual([]);
  });

  test("the server refuses while the session holds stays refused", async () => {
    expect(await use((keys) => keys.signForOrganization("acme", data))).toEqual(e.Result.fail(refusal));
    expect(world.asked).toEqual(["sign as first", "does first hold?"]);
  });

  test("refused after the session ended is never retried under the next session", async () => {
    Object.assign(world, { sessions: ["first", "second"], honours: false });
    expect(await use((keys) => keys.signForOrganization("acme", data))).toEqual(e.Result.fail(refusal));
    expect(world.asked).toEqual(["sign as first", "does first hold?"]);
  });

  test("no server answers is asked once", async () => {
    world.sign = () => e.Effect.fail(unreachable);
    expect(await use((keys) => keys.signForOrganization("acme", data))).toEqual(e.Result.fail(unreachable));
    expect(world.asked).toEqual(["sign as first"]);
  });
});

describe("workspace identity", () => {
  test("reads a complete author profile without looking up or saving a key", async () => {
    world.maybeGitIdentity = e.Option.some({ name: "Ada", email: "ada@example.com" });
    expect(await use((keys) => keys.workspaceIdentity())).toEqual(e.Result.succeed(world.maybeGitIdentity));
    expect(world.asked).toEqual(["identity as first"]);
    expect(existsSync(paths.organizationPublicKeyDirectory)).toBe(false);
  });

  test("a missing or unavailable profile leaves the workspace free to use its local identity", async () => {
    expect(await use((keys) => keys.workspaceIdentity())).toEqual(e.Result.succeed(e.Option.none()));
    world.honours = false;
    expect(await use((keys) => keys.workspaceIdentity())).toEqual(e.Result.succeed(e.Option.none()));
    expect(world.asked).toEqual(["identity as first", "identity as first"]);
  });

  test("a signed-out workspace asks no server for an author profile", async () => {
    world.sessions = [];
    expect(await use((keys) => keys.workspaceIdentity())).toEqual(e.Result.succeed(e.Option.none()));
    expect(world.asked).toEqual([]);
  });

  test("the previous user's profile is discarded when the session changes", async () => {
    world.maybeGitIdentity = e.Option.some({ name: "Ada", email: "ada@example.com" });
    world.sessions = ["first", "second"];
    expect(await use((keys) => keys.workspaceIdentity())).toEqual(e.Result.succeed(e.Option.none()));
    expect(world.asked).toEqual(["identity as first"]);
  });
});

describe("an organization's key", () => {
  test.each(["", "../account", "Acme", "acme/x", "-acme", "acme.pub"])("is asked of no server for one named %j", async (name) => {
    expect(await use((keys) => keys.ensureOrganization(name))).toEqual(refusedFor(`invalid organization name: ${name}`));
    expect(await use((keys) => keys.signForOrganization(name, data))).toEqual(refusedFor(`invalid organization name: ${name}`));
    expect(world.asked).toEqual([]);
  });

  test("is kept as one line under its name", async () => {
    world.organizationKey = `${publicKey}\n`;
    world.sign = () => e.Effect.succeed(Uint8Array.of(1));
    const publicKeyFile = path.join(paths.organizationPublicKeyDirectory, "acme.pub");
    expect(await use((keys) => keys.ensureOrganization("acme"))).toEqual(e.Result.succeed({ organization: "acme", publicKey, publicKeyFile }));
    expect(world.asked).toEqual(["key of acme as first"]);
    expect(readFileSync(publicKeyFile, "utf8")).toBe(`${publicKey}\n`);
    expect(await use((keys) => keys.signForOrganization("acme", data))).toEqual(e.Result.succeed(Uint8Array.of(1)));
  });

  test.each([
    { answered: "", reason: "organization acme has no SSH key initialized yet" },
    { answered: "ssh-rsa AAAA acme", reason: "organization acme returned an unrecognized SSH public key" },
    { answered: `${publicKey}\n${publicKey}`, reason: "organization acme returned an unrecognized SSH public key" },
  ])("is kept only when it is one: $answered", async ({ answered, reason }) => {
    world.organizationKey = answered;
    expect(await use((keys) => keys.ensureOrganization("acme"))).toEqual(refusedFor(reason));
    expect(existsSync(paths.organizationPublicKeyDirectory)).toBe(false);
  });

  test("does not follow links to an obsolete file", async () => {
    const directory = paths.organizationPublicKeyDirectory;
    mkdirSync(directory, { recursive: true });
    const legacy = path.join(path.dirname(directory), "account.pub");
    writeFileSync(legacy, publicKey);
    symlinkSync(legacy, path.join(directory, "acme.pub"));
    expect(await use((keys) => keys.cachedOrganizations())).toEqual(e.Result.succeed([]));
    expect(await use((keys) => keys.ensureOrganization("acme"))).toEqual(e.Result.fail(expect.objectContaining({ _tag: "SignInFailed" })));
    expect(readFileSync(legacy, "utf8")).toBe(publicKey);
  });

  test("is offered from the files that hold one, in order", async () => {
    expect(await use((keys) => keys.cachedOrganizations())).toEqual(e.Result.succeed([]));
    mkdirSync(paths.organizationPublicKeyDirectory, { recursive: true });
    const files = { "zoo.pub": publicKey, "acme.pub": `${publicKey}\n`, "acme.txt": publicKey, "Upper.pub": publicKey, "junk.pub": "not a key" };
    for (const [name, contents] of Object.entries(files)) writeFileSync(path.join(paths.organizationPublicKeyDirectory, name), contents);
    const names = e.Result.map(await use((keys) => keys.cachedOrganizations()), (keys) => keys.map(({ organization }) => organization));
    expect(names).toEqual(e.Result.succeed(["acme", "zoo"]));
  });
});
