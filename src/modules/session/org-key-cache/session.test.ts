import { BunServices } from "@effect/platform-bun";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { jiveHomePaths, type JiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, type JiveServerError } from "@/modules/jive-server/interface";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { sshString } from "@/modules/signing-agent/protocol";
import { platformWithHome } from "@/test-platform";
import { SessionImpl } from "../impl";
import type { ISession, SessionChanged, SignInFailed } from "../interface";
import { sessionDatabaseFile } from "../session-lock";
import { InsideDaemonSignInRouteImpl } from "../sign-in-route";
import type { IOrganizationKeyDirectory, OrganizationPublicKey } from "./interface";

const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(new TextEncoder().encode("ssh-ed25519")),
  ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const acme = { organization: "acme", organizationId: "org-1", publicKey: publicKey(1) };
const studio = { organization: "studio", organizationId: "org-2", publicKey: publicKey(2) };
const rotated = { ...acme, publicKey: publicKey(3) };
const renamed = { ...studio, organization: "renamed" };
const fullRefresh = { renew: true, includeOrganizations: true };
const login = { sessionToken: "personal-login-fixture", expiresAt: 100 };
const job = { sessionToken: "pipeline-login-fixture", expiresAt: 200 };
const keyCleanupFailure = "Could not remove all cached Jive SSH public keys on this machine";
const stagingFailure = "Could not remove the Jive session staging file on this machine";
const sessionRemovalFailure = "Could not remove the saved Jive session on this machine";

interface Fixture {
  readonly sessions: ISession;
  readonly paths: JiveHomePaths;
  readonly acmeFile: string;
  readonly studioFile: string;
}

function withSession(input: {
  readonly directory?: IOrganizationKeyDirectory;
  readonly ended?: boolean;
  readonly interceptLink?: (link: { readonly source: string; readonly destination: string }) => void;
  readonly denyRemoval?: (file: string) => boolean;
  readonly openFailure?: (file: string) => "PermissionDenied" | "Unknown" | undefined;
  readonly inspectStage?: (file: string) => "deny" | "omit inode" | "inspect";
  readonly interruptKeyWriteAfter?: number;
  run(fixture: Fixture): EffectGen<void, SignInFailed | SessionChanged | JiveServerError | string>;
}) {
  const home = mkdtempSync(path.resolve(import.meta.dir, "../../../../node_modules/jive-organization-keys-"));
  const paths = jiveHomePaths(home);
  const layer = e.pipe(
    SessionImpl.Layer,
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.mockLayer({ *signIn() { return { generation: 1 }; } })),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({ *idToken() { return "fixture-identity"; } })),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({
      *signInPipeline() { return job; },
      *accountOf() {
        return input.ended ? e.Option.none() : e.Option.some({ username: "fixture-user", sessionExpiresAt: 300 });
      },
      *memberOrganizations() { return [{ name: "studio", codeRepositories: [] }]; },
    })),
    e.Layer.provideMerge(platformWithHome(home)),
  );
  return e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      yield* input.run({
        sessions: yield* modules.session, paths,
        acmeFile: path.join(paths.sshDirectory, "acme.pub"), studioFile: path.join(paths.sshDirectory, "studio.pub"),
      });
    }),
    e.Effect.provide(layer),
    e.Effect.provide(input.directory ? e.Layer.succeed(modules.organizationKeyDirectory, input.directory) : e.Layer.empty),
    e.Effect.updateService(e.FileSystem.FileSystem, fs => ({
      ...fs,
      open(file, options) {
        const failure = input.openFailure?.(file);
        if (failure) return e.Effect.fail(e.PlatformError.systemError({
          _tag: failure, module: "FileSystem", method: "open", description: "private details",
        }));
        const opened = fs.open(file, options);
        if (options?.flag !== "wx" || path.dirname(file) !== paths.sshDirectory) return opened;
        const limit = input.interruptKeyWriteAfter;
        if (limit !== undefined) return e.Effect.map(opened, handle => {
          const writeAll = handle.writeAll.bind(handle);
          return Object.defineProperty(handle, "writeAll", { value: (bytes: Uint8Array) => e.Effect.andThen(
            writeAll(bytes.subarray(0, limit)),
            e.Effect.fail(e.PlatformError.systemError({
              _tag: "Unknown", module: "FileSystem", method: "writeAll", description: "interrupted key write",
            })),
          ) });
        });
        if (!input.inspectStage) return opened;
        return e.Effect.map(opened, handle => {
          const stat = handle.stat;
          return Object.defineProperty(handle, "stat", { value: e.Effect.suspend(() => {
            const inspection = input.inspectStage?.(file);
            if (inspection === "deny") return e.Effect.fail(e.PlatformError.systemError({
              _tag: "PermissionDenied", module: "FileSystem", method: "stat", description: "inspection failure",
            }));
            if (inspection === "omit inode") return e.Effect.map(stat, info => ({ ...info, ino: e.Option.none<bigint>() }));
            return stat;
          }) });
        });
      },
      link(source, destination) {
        input.interceptLink?.({ source, destination });
        return fs.link(source, destination);
      },
      remove(file, options) {
        if (input.denyRemoval?.(file)) return e.Effect.fail(e.PlatformError.systemError({
          _tag: "PermissionDenied", module: "FileSystem", method: "remove", description: "private removal details",
        }));
        return fs.remove(file, options);
      },
    })),
    e.Effect.provide(BunServices.layer),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
}

const directory = (keys: ReadonlyArray<OrganizationPublicKey>): IOrganizationKeyDirectory => ({
  *publicKeys() { return keys; },
});

test("one canonical public file per organization survives renewal and disappears on account switch and logout", () => {
  let keys: ReadonlyArray<OrganizationPublicKey> = [{ ...acme, publicKey: acme.publicKey + " private-comment" }, studio];
  return withSession({
    directory: { *publicKeys() { return keys; } },
    *run({ sessions, paths, acmeFile, studioFile }) {
      mkdirSync(paths.sshDirectory, { recursive: true });
      writeFileSync(paths.machineKeyFile, "fixture machine");
      writeFileSync(paths.accountPublicKeyFile, "legacy");
      writeFileSync(path.join(paths.sshDirectory, "unmanaged.pub"), "unmanaged");
      const first = yield* (yield* sessions.beginSignIn()).adopt(login);
      yield* sessions.signIn({ requireOrganizationKeys: true });
      expect(readdirSync(paths.sshDirectory).sort()).toEqual(["account.pub", "acme.pub", "studio.pub", "unmanaged.pub"]);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");
      expect(lstatSync(acmeFile).mode & 0o077).toBe(0);
      expect(lstatSync(acmeFile).nlink).toBe(1);
      const database = readFileSync(paths.sessionFile + ".sqlite");
      expect(database.includes(login.sessionToken)).toBe(false);
      expect(database.includes("private-comment")).toBe(false);
      expect(yield* sessions.currentOrganizationKey({ generation: first.generation, organization: "acme" })).toEqual(e.Option.some(acme));
      expect(e.Option.isSome(yield* sessions.checkWithServer(first))).toBe(true);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");

      keys = [{ ...studio, publicKey: publicKey(3) }];
      const second = yield* (yield* sessions.beginSignIn()).adopt({ sessionToken: "replacement-fixture", expiresAt: 400 });
      expect(existsSync(acmeFile)).toBe(false);
      expect(readFileSync(studioFile, "utf8")).toBe(publicKey(3) + "\n");
      expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation: first.generation, organization: "studio" }))).toBe(true);
      expect(e.Option.isSome(yield* sessions.currentOrganizationKey({ generation: second.generation, organization: "studio" }))).toBe(true);
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual(["unmanaged.pub"]);
      expect(yield* sessions.isCurrent(second)).toBe(false);
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual(["unmanaged.pub"]);
      expect(readFileSync(path.join(paths.sshDirectory, "unmanaged.pub"), "utf8")).toBe("unmanaged");
      expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("fixture machine");
    },
  });
});

test.each([
  { name: "no session", stored: false, pipeline: false },
  { name: "a legacy personal session", stored: true, pipeline: false },
  { name: "a legacy CI session", stored: true, pipeline: true },
])("logout removes the legacy account key without a receipt with $name", ({ stored, pipeline }) => withSession({
  *run({ sessions, paths, acmeFile }) {
    mkdirSync(paths.sshDirectory, { recursive: true });
    const previous = JSON.stringify(pipeline ? { ...job, pipeline: true } : login);
    if (stored) writeFileSync(paths.sessionFile, previous, { mode: 0o600 });
    writeFileSync(paths.accountPublicKeyFile, "legacy");
    writeFileSync(paths.accountPublicKeyFile + ".pending", "unrelated staging file");
    writeFileSync(acmeFile, acme.publicKey);
    writeFileSync(paths.machineKeyFile, "device");
    const pending = yield* sessions.beginSignIn();
    expect(e.Option.isSome(pending.previousSession)).toBe(stored && !pipeline);
    yield* sessions.forget();
    expect(existsSync(paths.accountPublicKeyFile)).toBe(false);
    expect(existsSync(paths.sessionFile)).toBe(pipeline);
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.signingLogin())))).toBe(true);
    const late = yield* e.Effect.result(e.Effect.gen(() => pending.adopt(login)));
    expect(e.Result.isFailure(late) && late.failure.reason).toContain("session changed");
    writeFileSync(paths.accountPublicKeyFile, "left by an older client");
    yield* sessions.forget();
    expect(readdirSync(paths.sshDirectory).sort()).toEqual(["account.pub.pending", "acme.pub"]);
    expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey);
    expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("device");
    expect(e.Option.isSome(yield* sessions.currentPipeline())).toBe(pipeline);
    if (pipeline) expect(readFileSync(paths.sessionFile, "utf8")).toBe(previous);
  },
}));

test("repeated logout on a fresh machine does not create an SSH directory", () => withSession({
  *run({ sessions, paths }) {
    yield* sessions.forget();
    yield* sessions.forget();
    expect(existsSync(paths.sshDirectory)).toBe(false);
    expect(existsSync(paths.sessionFile)).toBe(false);
  },
}));

test("a daemon without the proposed reader cannot confirm an organization login or adopt a loose file", () => withSession({
  *run({ sessions, paths, acmeFile }) {
    mkdirSync(paths.sshDirectory, { recursive: true });
    writeFileSync(acmeFile, acme.publicKey + "\n");
    yield* sessions.adopt(login);
    yield* sessions.signIn();
    const loginResult = yield* e.Effect.result(e.Effect.gen(() => sessions.signIn({ requireOrganizationKeys: true })));
    expect(e.Result.isFailure(loginResult)).toBe(true);
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation: 1, organization: "acme" }))).toBe(true);
    yield* sessions.forget();
    expect(existsSync(acmeFile)).toBe(true);
  },
}));

test("a confirmed empty membership directory is a valid login", () => withSession({
  directory: directory([]),
  *run({ sessions, paths }) {
    yield* sessions.adopt(login);
    yield* sessions.signIn({ requireOrganizationKeys: true });
    expect(existsSync(paths.sshDirectory)).toBe(false);
  },
}));

test("a failed directory response is redacted and never treated as an empty directory", () => withSession({
  directory: { *publicKeys(session) { return yield* new JiveServerRefused({ call: "fixture", reason: session.sessionToken }); } },
  *run({ sessions, paths }) {
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
    expect(e.Result.isFailure(result) && !result.failure.reason.includes(login.sessionToken)).toBe(true);
    expect(e.Option.isNone(yield* sessions.current())).toBe(true);
    expect(existsSync(paths.sshDirectory)).toBe(false);
  },
}));

test("a confirmed end of the login clears all organization files but keeps the previous-session hint", () => withSession({
  directory: directory([acme, studio]), ended: true,
  *run({ sessions, paths }) {
    const original = yield* (yield* sessions.beginSignIn()).adopt(login);
    expect(e.Option.isNone(yield* sessions.checkWithServer(original))).toBe(true);
    expect(e.Option.isNone(yield* sessions.current())).toBe(true);
    expect(e.Option.isSome(yield* sessions.lastIssued())).toBe(true);
    expect(readdirSync(paths.sshDirectory)).toEqual([]);
  },
}));

test.each([
  { name: "revocation", keys: [studio] },
  { name: "name reused under another stable ID", keys: [studio, { ...acme, organizationId: "org-3" }] },
])("a live $name retires the old file without granting a replacement", ({ keys }) => {
  let live = [acme, studio];
  return withSession({
    directory: { *publicKeys() { return live; } },
    *run({ sessions, paths }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      live = [...keys];
      expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: "acme" }))).toBe(true);
      expect(readdirSync(paths.sshDirectory)).toEqual(["studio.pub"]);
      expect(yield* sessions.currentOrganizationKey({ generation, organization: "studio" })).toEqual(e.Option.some(studio));
      live = [acme, studio];
      expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: "acme" }))).toBe(true);
    },
  });
});

test("whoami rotates and renames published IDs only, including when another organization takes the old name", () => {
  let live = [acme, studio];
  return withSession({
    directory: { *publicKeys() { return live; } },
    *run({ sessions, paths, acmeFile, studioFile }) {
      const published = yield* (yield* sessions.beginSignIn()).adopt(login);
      writeFileSync(paths.machineKeyFile, "device");
      writeFileSync(paths.accountPublicKeyFile, "legacy");
      const other = path.join(paths.sshDirectory, "other.pub");
      writeFileSync(other, "unrelated");
      const next = path.join(paths.sshDirectory, "renamed.pub");
      live = [
        { ...rotated, publicKey: rotated.publicKey + " comment" }, renamed,
        { ...studio, organizationId: "new-id", publicKey: publicKey(4) },
        { organization: "additional", organizationId: "extra-id", publicKey: publicKey(5) },
      ];
      yield* sessions.whoIsSignedIn();
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect(existsSync(studioFile)).toBe(true);
      expect((yield* sessions.whoIsSignedIn(fullRefresh))._tag).toBe("Confirmed");
      expect(yield* sessions.isCurrent(published)).toBe(true);
      expect(readdirSync(paths.sshDirectory).sort()).toEqual(["account.pub", "acme.pub", "other.pub", "renamed.pub"]);
      expect(readFileSync(acmeFile, "utf8")).toBe(rotated.publicKey + "\n");
      expect(readFileSync(next, "utf8")).toBe(renamed.publicKey + "\n");
      expect(lstatSync(acmeFile).nlink).toBe(1);
      expect(lstatSync(next).mode & 0o077).toBe(0);
      expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("legacy");
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([rotated, renamed]));
      const lookup = (organization: string) => e.Effect.gen(() =>
        sessions.currentOrganizationKey({ generation: published.generation, organization }));
      expect(yield* lookup("studio")).toEqual(e.Option.none());
      expect(yield* lookup("additional")).toEqual(e.Option.none());
      expect(yield* lookup("renamed")).toEqual(e.Option.some(renamed));
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual(["other.pub"]);
      expect(readFileSync(other, "utf8")).toBe("unrelated");
      expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("device");
    },
  });
});

test("access refreshes only the selected key and requires a fresh selection after rotation", () => {
  let live = [acme, studio];
  return withSession({
    directory: { *publicKeys() { return live; } },
    *run({ sessions, acmeFile, studioFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const lookup = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: "acme" }));
      const original = lstatSync(studioFile);
      live = [rotated, { ...studio, publicKey: publicKey(4) }];
      expect(yield* lookup()).toEqual(e.Option.none());
      expect(readFileSync(acmeFile, "utf8")).toBe(rotated.publicKey + "\n");
      expect(yield* lookup()).toEqual(e.Option.some(rotated));
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");
      expect(lstatSync(studioFile).ino).toBe(original.ino);
    },
  });
});

test("an unconfirmed member keeps its file but cannot use a conflicting response or another member's key", () => {
  let conflict = true;
  return withSession({
    directory: {
      *publicKeys() { return [acme, studio]; },
      *refresh() {
        return conflict ? { keys: [rotated], unconfirmed: new Set(["acme", "studio"]) }
          : { keys: [{ ...acme, publicKey: studio.publicKey }], unconfirmed: new Set(["studio"]) };
      },
    },
    *run({ sessions, acmeFile, studioFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const lookup = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: "acme" }));
      expect(yield* lookup()).toEqual(e.Option.none());
      yield* sessions.whoIsSignedIn(fullRefresh);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      conflict = false;
      expect(yield* lookup()).toEqual(e.Option.none());
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");
      expect(existsSync(acmeFile)).toBe(false);
    },
  });
});

test.each([
  { older: "access", newer: "whoami", delayed: [rotated], latest: [acme] },
  { older: "whoami", newer: "access", delayed: [acme], latest: [rotated] },
  { older: "whoami", newer: "whoami", delayed: [{ ...acme, organization: "former" }], latest: [rotated] },
  { older: "access", newer: "access", delayed: [rotated], latest: [] },
  { older: "whoami", newer: "access", delayed: [], latest: [acme] },
])("a delayed $older result cannot undo a newer $newer result in the same login", ({ older, newer, delayed, latest }) => {
  const started = e.Deferred.makeUnsafe<void>();
  const finish = e.Deferred.makeUnsafe<void>();
  let pause = false;
  let live: ReadonlyArray<OrganizationPublicKey> = [acme];
  return withSession({
    directory: {
      *publicKeys() {
        if (!pause) return live;
        yield* e.Deferred.succeed(started, undefined);
        yield* e.Deferred.await(finish);
        return delayed;
      },
    },
    *run({ sessions, paths, acmeFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const refresh = (kind: string) => e.Effect.gen(function* () {
        if (kind === "whoami") {
          yield* sessions.whoIsSignedIn(fullRefresh);
          return e.Option.none<OrganizationPublicKey>();
        }
        return yield* sessions.currentOrganizationKey({ generation, organization: "acme" });
      });
      pause = true;
      const pending = yield* e.Effect.forkChild(refresh(older));
      yield* e.Deferred.await(started);
      pause = false;
      live = latest;
      yield* refresh(newer);
      yield* e.Deferred.succeed(finish, undefined);
      expect(yield* e.Fiber.join(pending)).toEqual(e.Option.none());
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some(latest));
      expect(readdirSync(paths.sshDirectory)).toEqual(latest.length ? ["acme.pub"] : []);
      if (latest[0]) expect(readFileSync(acmeFile, "utf8")).toBe(latest[0].publicKey + "\n");
      else {
        live = [rotated];
        yield* refresh("whoami");
        expect(yield* refresh("access")).toEqual(e.Option.none());
        expect(existsSync(acmeFile)).toBe(false);
      }
    },
  });
});

test.each([
  { name: "a published key", retry: false },
  { name: "a pending replacement", retry: true },
])("an unconfirmed read cannot mask a delayed revocation of $name", ({ retry }) => {
  const started = e.Deferred.makeUnsafe<void>();
  const finish = e.Deferred.makeUnsafe<void>();
  let live = { keys: [rotated], unconfirmed: new Set<string>() };
  let deny = retry;
  return withSession({
    directory: {
      *publicKeys() { return [acme]; },
      *refresh({ organization }) {
        if (organization === undefined) return live;
        yield* e.Deferred.succeed(started, undefined);
        yield* e.Deferred.await(finish);
        return { keys: [], unconfirmed: new Set<string>() };
      },
    },
    denyRemoval: file => deny && path.basename(file) === "acme.pub",
    *run({ sessions, acmeFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const renew = () => e.Effect.gen(() => sessions.whoIsSignedIn(fullRefresh));
      if (retry) {
        expect(e.Result.isFailure(yield* e.Effect.result(renew()))).toBe(true);
        deny = false;
      }
      const lookup = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: "acme" }));
      const pending = yield* e.Effect.forkChild(lookup());
      yield* e.Deferred.await(started);
      live = { keys: [], unconfirmed: new Set(["acme"]) };
      yield* renew();
      expect(existsSync(acmeFile)).toBe(!retry);
      yield* e.Deferred.succeed(finish, undefined);
      expect(yield* e.Fiber.join(pending)).toEqual(e.Option.none());
      expect(existsSync(acmeFile)).toBe(false);
      live = { keys: [acme], unconfirmed: new Set<string>() };
      yield* renew();
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
      expect(existsSync(acmeFile)).toBe(false);
    },
  });
});

test.each([
  { name: "a delayed revocation", revoke: true },
  { name: "a fresh rotation", revoke: false },
])("whoami reports a failed source inspection, retires other revoked keys and allows $name", ({ revoke }) => {
  const started = e.Deferred.makeUnsafe<void>();
  const finish = e.Deferred.makeUnsafe<void>();
  let live = [acme, studio];
  let denyRead = false;
  return withSession({
    openFailure(file) {
      if (denyRead && path.basename(file) === "acme.pub") return revoke ? "PermissionDenied" : "Unknown";
      return undefined;
    },
    directory: {
      *publicKeys() {
        if (live.length) return live;
        yield* e.Deferred.succeed(started, undefined);
        yield* e.Deferred.await(finish);
        return [];
      },
    },
    *run({ sessions, paths, acmeFile, studioFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const other = path.join(paths.sshDirectory, "other.pub");
      writeFileSync(other, "unmanaged");
      const original = lstatSync(acmeFile);
      const lookup = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: "acme" }));
      live = [];
      const pending = revoke ? e.Option.some(yield* e.Effect.forkChild(lookup())) : e.Option.none();
      if (e.Option.isSome(pending)) yield* e.Deferred.await(started);
      live = [rotated];
      denyRead = true;
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.whoIsSignedIn(fullRefresh)));
      denyRead = false;
      expect(e.Result.isFailure(result) && result.failure._tag === "SignInFailed" && result.failure.reason)
        .toBe("Could not update the saved organization SSH public keys on this machine.");
      expect(lstatSync(acmeFile).ino).toBe(original.ino);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect(existsSync(studioFile)).toBe(false);
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([acme]));
      if (e.Option.isSome(pending)) {
        yield* e.Deferred.succeed(finish, undefined);
        expect(yield* e.Fiber.join(pending.value)).toEqual(e.Option.none());
        expect(existsSync(acmeFile)).toBe(false);
      }
      live = [rotated, studio];
      yield* sessions.whoIsSignedIn(fullRefresh);
      expect(yield* lookup()).toEqual(revoke ? e.Option.none() : e.Option.some(rotated));
      expect(existsSync(studioFile)).toBe(false);
      expect(readFileSync(other, "utf8")).toBe("unmanaged");
    },
  });
});

test("an explicit membership renewal prunes revoked public keys", () => {
  let live = [acme, studio];
  return withSession({
    directory: { *publicKeys() { return live; } },
    *run({ sessions, paths }) {
      yield* sessions.adopt(login);
      live = [studio];
      expect((yield* sessions.whoIsSignedIn({ renew: true, includeOrganizations: true }))._tag).toBe("Confirmed");
      expect(readdirSync(paths.sshDirectory)).toEqual(["studio.pub"]);
    },
  });
});

test.each([
  { name: "revocation", response: [] },
  { name: "rotation", response: [rotated] },
])("a failed unlink during $name disables that key immediately and retries only a verified replacement", ({ response }) => {
  let deny = false;
  let live = [acme, studio];
  return withSession({
    directory: { *publicKeys() { return live; } },
    denyRemoval: file => deny && path.basename(file) === "acme.pub",
    *run({ sessions, acmeFile, studioFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      live = [...response, studio];
      deny = true;
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.whoIsSignedIn(fullRefresh)));
      expect(e.Result.isFailure(result)).toBe(true);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([studio]));
      expect(yield* sessions.currentOrganizationKey({ generation, organization: "studio" })).toEqual(e.Option.some(studio));
      deny = false;
      const next = { ...acme, publicKey: publicKey(6) };
      live = [next, studio];
      yield* sessions.whoIsSignedIn(fullRefresh);
      const lookup = yield* sessions.currentOrganizationKey({ generation, organization: "acme" });
      expect(lookup).toEqual(response.length ? e.Option.some(next) : e.Option.none());
      if (response.length) expect(readFileSync(acmeFile, "utf8")).toBe(next.publicKey + "\n");
      else expect(existsSync(acmeFile)).toBe(false);
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");
    },
  });
});

test.each([
  { name: "a case collision", file: "RENAMED.PUB", race: false },
  { name: "an occupied staging path", file: "renamed.pub.pending", race: false },
  { name: "a competing staging file", file: "renamed.pub.pending", race: true },
  { name: "a competing publication", file: "renamed.pub", race: true },
])("a rename preserves $name and can retry after the conflict clears", ({ file, race }) => {
  let live = [acme, studio];
  let competing = race;
  return withSession({
    directory: { *publicKeys() { return live; } },
    interceptLink({ destination }) {
      if (competing && path.basename(destination) === file) writeFileSync(destination, "unmanaged", { flag: "wx" });
    },
    *run({ sessions, paths, acmeFile, studioFile }) {
      yield* sessions.adopt(login);
      live = [acme, renamed];
      const conflict = path.join(paths.sshDirectory, file);
      if (!race) writeFileSync(conflict, "unmanaged");
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.whoIsSignedIn(fullRefresh)));
      expect(e.Result.isFailure(result)).toBe(true);
      expect(existsSync(studioFile)).toBe(false);
      expect(readFileSync(conflict, "utf8")).toBe("unmanaged");
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([acme]));
      competing = false;
      unlinkSync(conflict);
      yield* sessions.whoIsSignedIn(fullRefresh);
      expect(readdirSync(paths.sshDirectory).sort()).toEqual(["acme.pub", "renamed.pub"]);
      expect(readFileSync(path.join(paths.sshDirectory, "renamed.pub"), "utf8")).toBe(studio.publicKey + "\n");
    },
  });
});

test.each([
  { file: "renamed.pub.pending", interrupted: false },
  { file: "renamed.pub.pending", interrupted: true },
  { file: "renamed.pub", interrupted: false },
  { file: "renamed.pub", interrupted: true },
])("a competing hard link at $file survives rollback and blocks retry (interrupted: $interrupted)", ({ file, interrupted }) => {
  let live = [acme, studio];
  let deny = interrupted;
  let linkedSource = "";
  let inode = 0n;
  return withSession({
    directory: { *publicKeys() { return live; } },
    interceptLink({ source, destination }) {
      if (linkedSource || path.basename(destination) !== file) return;
      linkedSource = source;
      inode = lstatSync(source, { bigint: true }).ino;
      linkSync(source, destination);
      expect(lstatSync(destination).nlink).toBe(2);
    },
    denyRemoval: candidate => deny && candidate === linkedSource,
    *run({ sessions, paths, acmeFile }) {
      yield* sessions.adopt(login);
      live = [acme, renamed];
      const renew = () => e.Effect.gen(() => sessions.whoIsSignedIn(fullRefresh));
      const conflict = path.join(paths.sshDirectory, file);
      const expected = file.endsWith(".pending") ? "" : renamed.publicKey + "\n";
      expect(e.Result.isFailure(yield* e.Effect.result(renew()))).toBe(true);
      expect(linkedSource).not.toBe("");
      expect(existsSync(linkedSource)).toBe(interrupted);
      expect(lstatSync(conflict, { bigint: true }).ino).toBe(inode);
      expect(readFileSync(conflict, "utf8")).toBe(expected);

      deny = false;
      expect(e.Result.isFailure(yield* e.Effect.result(renew()))).toBe(true);
      expect(readdirSync(paths.sshDirectory).sort()).toEqual(["acme.pub", file]);
      expect(lstatSync(conflict, { bigint: true }).ino).toBe(inode);
      expect(readFileSync(conflict, "utf8")).toBe(expected);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([acme]));

      unlinkSync(conflict);
      yield* renew();
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([acme, renamed]));
    },
  });
});

function withInterruptedRotation(run: (input: Fixture & {
  readonly pending: string;
  readonly lookup: () => ReturnType<ISession["currentOrganizationKey"]>;
}) => EffectGen<void, SignInFailed | string>) {
  let deny = false;
  let publishedInode = 0n;
  let live = [acme];
  return withSession({
    directory: { *publicKeys() { return live; } },
    denyRemoval(file) {
      if (!deny || path.basename(file) !== "acme.pub.pending") return false;
      if (publishedInode === 0n) publishedInode = lstatSync(path.join(path.dirname(file), "acme.pub"), { bigint: true }).ino;
      return true;
    },
    *run(fixture) {
      const { sessions, paths, acmeFile } = fixture;
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const lookup = () => sessions.currentOrganizationKey({ generation, organization: acme.organization });
      const pending = acmeFile + ".pending";
      deny = true;
      live = [rotated];
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(lookup)))).toBe(true);
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
      expect(readdirSync(paths.sshDirectory)).toEqual(["acme.pub.pending"]);
      expect(lstatSync(pending, { bigint: true }).ino).toBe(publishedInode);
      expect(readFileSync(pending, "utf8")).toBe(rotated.publicKey + "\n");
      deny = false;
      yield* run({ ...fixture, lookup, pending });
    },
  });
}

test.each([{ logout: true }, { logout: false }])("an interrupted rotation retains cleanup receipts until retry (logout: $logout)", ({ logout }) =>
  withInterruptedRotation(function* ({ sessions, paths, lookup }) {
    if (logout) {
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual([]);
      expect(yield* lookup()).toEqual(e.Option.none());
    } else {
      expect(yield* lookup()).toEqual(e.Option.none());
      expect(readdirSync(paths.sshDirectory)).toEqual(["acme.pub"]);
      expect(yield* lookup()).toEqual(e.Option.some(rotated));
    }
  }));

test.each([{ retry: "logout" }, { retry: "refresh" }])("$retry preserves a final hard link recreated after rotation rollback", ({ retry }) =>
  withInterruptedRotation(function* ({ sessions, lookup, acmeFile, pending }) {
    const inode = lstatSync(pending, { bigint: true }).ino;
    linkSync(pending, acmeFile);
    if (retry === "logout") yield* sessions.forget();
    else {
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(lookup)))).toBe(true);
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
    }
    expect(existsSync(pending)).toBe(false);
    expect(lstatSync(acmeFile, { bigint: true }).ino).toBe(inode);
    expect(readFileSync(acmeFile, "utf8")).toBe(rotated.publicKey + "\n");
  }));

test("logout preserves a pending key truncated after the final link was claimed", () =>
  withInterruptedRotation(function* ({ sessions, pending }) {
    const inode = lstatSync(pending, { bigint: true }).ino;
    const prefix = rotated.publicKey.slice(0, 10);
    truncateSync(pending, prefix.length);
    yield* sessions.forget();
    expect(lstatSync(pending, { bigint: true }).ino).toBe(inode);
    expect(readFileSync(pending, "utf8")).toBe(prefix);
  }));

test("logout finishes cleanup of a pending key interrupted during writing", () => {
  const prefix = rotated.publicKey.slice(0, 10);
  let deny = true;
  return withSession({
    directory: directory([rotated]),
    interruptKeyWriteAfter: prefix.length,
    denyRemoval: file => deny && path.basename(file) === "acme.pub.pending",
    *run({ sessions, paths, acmeFile }) {
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login))))).toBe(true);
      expect(readdirSync(paths.sshDirectory)).toEqual(["acme.pub.pending"]);
      expect(readFileSync(acmeFile + ".pending", "utf8")).toBe(prefix);
      deny = false;
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual([]);
    },
  });
});

test("a substituted source cannot be renamed or refreshed over, even with the original bytes", () => {
  let live = [acme, studio];
  return withSession({
    directory: { *publicKeys() { return live; } },
    *run({ sessions, paths, acmeFile, studioFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      renameSync(acmeFile, acmeFile + ".original");
      writeFileSync(acmeFile, acme.publicKey + "\n");
      writeFileSync(studioFile, "edited");
      live = [rotated, renamed];
      yield* sessions.whoIsSignedIn(fullRefresh);
      expect(yield* sessions.currentOrganizationKey({ generation, organization: "acme" })).toEqual(e.Option.none());
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect(readFileSync(studioFile, "utf8")).toBe("edited");
      expect(existsSync(path.join(paths.sshDirectory, "renamed.pub"))).toBe(false);
    },
  });
});

test("pipeline replacement cleans personal keys, never requests its own and survives personal logout", () => {
  let calls = 0;
  return withSession({
    directory: { *publicKeys() { calls++; return [acme]; } },
    *run({ sessions, paths, acmeFile }) {
      yield* sessions.adopt(login);
      yield* sessions.signInAsPipeline();
      expect(existsSync(acmeFile)).toBe(false);
      writeFileSync(paths.accountPublicKeyFile, "legacy");
      const before = readFileSync(paths.sessionFile);
      yield* sessions.forget();
      expect(existsSync(paths.accountPublicKeyFile)).toBe(false);
      expect(readFileSync(paths.sessionFile).equals(before)).toBe(true);
      expect(e.Option.isSome(yield* sessions.currentPipeline())).toBe(true);
      expect(calls).toBe(1);
    },
  });
});

test("a failed organization key removal during CI sign-in is retried at logout without losing the job or reviving a claim", () => {
  let deny = true;
  return withSession({
    directory: directory([acme]),
    denyRemoval: file => deny && path.basename(file) === "acme.pub",
    *run({ sessions, paths, acmeFile }) {
      yield* sessions.adopt(login);
      writeFileSync(paths.accountPublicKeyFile, "legacy");
      yield* sessions.signInAsPipeline();
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("legacy");
      const before = readFileSync(paths.sessionFile);
      const pending = yield* sessions.beginSignIn();
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
      expect(e.Result.isFailure(result) && result.failure).toBe(keyCleanupFailure);
      expect(existsSync(paths.accountPublicKeyFile)).toBe(false);
      expect(existsSync(acmeFile)).toBe(true);
      expect(readFileSync(paths.sessionFile)).toEqual(before);
      expect(e.Option.isSome(yield* sessions.currentPipeline())).toBe(true);
      deny = false;
      const late = yield* e.Effect.result(e.Effect.gen(() => pending.adopt(login)));
      expect(e.Result.isFailure(late) && late.failure.reason).toContain("session changed");
      yield* sessions.forget();
      expect(existsSync(acmeFile)).toBe(false);
      expect(readFileSync(paths.sessionFile)).toEqual(before);
      expect(e.Option.isSome(yield* sessions.currentPipeline())).toBe(true);
    },
  });
});

test.each([
  { name: "session", files: ["session.json"], message: sessionRemovalFailure },
  { name: "legacy key", files: ["account.pub"], message: keyCleanupFailure },
  { name: "staging file", files: ["session.json.pending"], message: stagingFailure },
  {
    name: "staging file and legacy key", files: ["session.json.pending", "account.pub"],
    message: "Could not remove the Jive session staging file or all cached Jive SSH public keys on this machine",
  },
  { name: "session and legacy key", files: ["session.json", "account.pub"], message: sessionRemovalFailure },
])("a failed $name removal leaves signing invalidated and allows logout to finish on retry", ({ files: entries, message }) => {
  const files: ReadonlyArray<string> = entries;
  let deny = false;
  return withSession({
    directory: directory([acme]),
    denyRemoval: candidate => deny && files.includes(path.basename(candidate)),
    *run({ sessions, paths, acmeFile }) {
      const published = yield* (yield* sessions.beginSignIn()).adopt(login);
      writeFileSync(paths.accountPublicKeyFile, "legacy");
      expect(yield* sessions.isCurrent(published)).toBe(true);
      const pending = yield* sessions.beginSignIn();
      const staging = paths.sessionFile + ".pending";
      if (files.includes("session.json.pending")) writeFileSync(staging, "interrupted write", { mode: 0o600 });
      deny = true;
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
      expect(e.Result.isFailure(result) && result.failure).toBe(message);
      expect(JSON.stringify(result)).not.toContain("private removal details");
      expect(existsSync(paths.sessionFile)).toBe(files.includes("session.json"));
      expect(existsSync(staging)).toBe(files.includes("session.json.pending"));
      expect(existsSync(acmeFile)).toBe(false);
      expect(existsSync(paths.accountPublicKeyFile)).toBe(files.includes("account.pub"));
      deny = false;
      expect(yield* sessions.isCurrent(published)).toBe(false);
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.signingLogin())))).toBe(true);
      const claim = yield* e.Effect.result(e.Effect.gen(() => pending.adopt(login)));
      expect(e.Result.isFailure(claim) && claim.failure.reason).toContain("session changed");
      const late = yield* e.Effect.result(e.Effect.gen(() => sessions.publishIfCurrent({
        session: published,
        *publish() { return yield* e.Effect.die("A late writer could republish the account key after logout"); },
      })));
      expect(e.Result.isFailure(late) && late.failure._tag).toBe("SignInFailed");
      yield* sessions.forget();
      expect(existsSync(paths.sessionFile)).toBe(false);
      expect(existsSync(staging)).toBe(false);
      expect(readdirSync(paths.sshDirectory)).toEqual([]);
    },
  });
});

test.each([
  { name: "symlink", pipeline: false }, { name: "directory", pipeline: false },
  { name: "hard link", pipeline: false }, { name: "symlink", pipeline: true },
  { name: "directory", pipeline: true }, { name: "hard link", pipeline: true },
])("logout cancels personal claims despite a staging $name (pipeline: $pipeline)", ({ name, pipeline }) => withSession({
  directory: directory([acme]),
  *run({ sessions, paths, acmeFile }) {
    const published = yield* (yield* sessions.beginSignIn()).adopt(login);
    expect((yield* sessions.signingLogin()).session.generation).toBe(published.generation);
    if (pipeline) yield* sessions.signInAsPipeline();
    const before = readFileSync(paths.sessionFile);
    const pending = yield* sessions.beginSignIn();
    writeFileSync(paths.machineKeyFile, "machine credential");
    writeFileSync(paths.accountPublicKeyFile, "legacy");
    const staging = paths.sessionFile + ".pending";
    if (name === "symlink") symlinkSync(paths.machineKeyFile, staging);
    else if (name === "hard link") linkSync(paths.machineKeyFile, staging);
    else mkdirSync(staging);
    const original = lstatSync(staging);

    const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    expect(e.Result.isFailure(logout) && logout.failure).toBe(stagingFailure);
    expect(existsSync(paths.sessionFile)).toBe(pipeline);
    expect(existsSync(acmeFile)).toBe(false);
    expect(existsSync(paths.accountPublicKeyFile)).toBe(false);
    expect(lstatSync(staging).ino).toBe(original.ino);
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.signingLogin())))).toBe(true);

    // Replay the original file so its absence cannot mask a missing generation change.
    if (!pipeline) writeFileSync(paths.sessionFile, before, { mode: 0o600 });
    expect(yield* sessions.isCurrent(published)).toBe(false);
    expect(e.Option.isSome(yield* sessions.currentPipeline())).toBe(pipeline);
    const late = yield* e.Effect.result(e.Effect.gen(() => pending.adopt(login)));
    expect(e.Result.isFailure(late) && late.failure.reason).toContain("session changed");
    if (pipeline) {
      const replacement = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
      expect(e.Result.isFailure(replacement) && replacement.failure.reason).toBe("Unexpected entry in the saved Jive session");
      expect(readFileSync(paths.sessionFile)).toEqual(before);
      expect(e.Option.exists(yield* sessions.currentPipeline(), session => session.sessionToken === job.sessionToken)).toBe(true);
      expect(existsSync(acmeFile)).toBe(false);
    }
    expect(lstatSync(staging).ino).toBe(original.ino);
    expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("machine credential");
    rmSync(staging, { recursive: name === "directory" });
    yield* sessions.forget();
    if (pipeline) expect(readFileSync(paths.sessionFile)).toEqual(before);
    else expect(existsSync(paths.sessionFile)).toBe(false);
  },
}));

test.each([
  { name: "legacy account path", organization: "account" },
  { name: "case variant of the legacy path", organization: "Account" },
  { name: "separator", organization: "../escape" },
  { name: "case variant of a sibling", organization: "Acme" },
])("an unsafe directory row ($name) cannot publish even a preceding valid key", ({ organization }) => withSession({
  directory: directory([acme, { ...studio, organization }]),
  *run({ sessions, paths }) {
    mkdirSync(paths.sshDirectory, { recursive: true });
    writeFileSync(paths.accountPublicKeyFile, "legacy");
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(readdirSync(paths.sshDirectory)).toEqual(["account.pub"]);
    expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("legacy");
    expect(existsSync(path.join(paths.jiveHome, "escape.pub"))).toBe(false);
  },
}));

test.each([
  { name: "a case collision", entry: "ACME.PUB", link: false },
  { name: "an identical unmanaged file", entry: "acme.pub", link: false },
  { name: "a symbolic link at the destination", entry: "acme.pub", link: true },
  { name: "a symbolic link at the pending name", entry: "acme.pub.pending", link: true },
])("sign-in preserves and refuses $name", ({ entry, link }) => withSession({
  directory: directory([acme]),
  *run({ sessions, paths }) {
    mkdirSync(paths.sshDirectory, { recursive: true });
    writeFileSync(paths.machineKeyFile, "fixture machine");
    const target = path.join(paths.sshDirectory, entry);
    if (link) symlinkSync(paths.machineKeyFile, target);
    else writeFileSync(target, acme.publicKey + "\n");
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
    expect(e.Result.isFailure(result)).toBe(true);
    yield* sessions.forget();
    expect(readdirSync(paths.sshDirectory)).toEqual([entry]);
    expect(lstatSync(target).isSymbolicLink()).toBe(link);
    expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("fixture machine");
  },
}));

test("login refuses a symlink in place of the SSH directory", () => withSession({
  directory: directory([acme]),
  *run({ sessions, paths }) {
    mkdirSync(paths.jiveHome);
    const unrelated = path.join(paths.jiveHome, "unrelated");
    mkdirSync(unrelated);
    symlinkSync(unrelated, paths.sshDirectory, "dir");
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(readdirSync(unrelated)).toEqual([]);
  },
}));

test.each([
  { name: "symlink" }, { name: "hard link" }, { name: "identical replacement" }, { name: "edited file" },
])("a $name substituted after login fails confirmation and cleanup preserves unrelated data", ({ name }) => withSession({
  directory: directory([acme, studio]),
  *run({ sessions, paths, acmeFile, studioFile }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
    const other = path.join(paths.jiveHome, "other");
    writeFileSync(other, acme.publicKey + "\n");
    if (name === "edited file") writeFileSync(acmeFile, "unmanaged\n");
    else if (name === "hard link") {
      unlinkSync(acmeFile);
      linkSync(other, acmeFile);
    } else if (name === "symlink") {
      unlinkSync(acmeFile);
      symlinkSync(other, acmeFile);
    } else {
      renameSync(other, acmeFile);
    }
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: "acme" }))).toBe(true);
    expect(e.Option.isSome(yield* sessions.currentOrganizationKey({ generation, organization: "studio" }))).toBe(true);
    const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    expect(e.Result.isFailure(logout)).toBe(name === "symlink");
    expect(existsSync(studioFile)).toBe(false);
    expect(readFileSync(acmeFile, "utf8")).toBe(name === "edited file" ? "unmanaged\n" : acme.publicKey + "\n");
    if (name === "symlink") expect(lstatSync(acmeFile).isSymbolicLink()).toBe(true);
  },
}));

test("losing the second filename race rolls back only the files published by this attempt", () => withSession({
  directory: directory([acme, studio]),
  interceptLink({ destination }) {
    if (path.basename(destination) === "studio.pub") writeFileSync(destination, "other owner", { flag: "wx" });
  },
  *run({ sessions, paths, studioFile }) {
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
    expect(e.Result.isFailure(result)).toBe(true);
    expect(e.Option.isNone(yield* sessions.current())).toBe(true);
    expect(readdirSync(paths.sshDirectory)).toEqual(["studio.pub"]);
    expect(readFileSync(studioFile, "utf8")).toBe("other owner");
  },
}));

test.each([
  { name: "sign-in", duringAdoption: true },
  { name: "revocation", duringAdoption: false },
])("a delayed $name response cannot change a replacement login even when the token is reissued", ({ duringAdoption }) => {
  const requested = e.Deferred.makeUnsafe<void>();
  const resumed = e.Deferred.makeUnsafe<void>();
  let delayed = false;
  let live = [acme];
  return withSession({
    directory: {
      *publicKeys() {
        const original = live;
        if (delayed) {
          yield* e.Deferred.succeed(requested, undefined);
          yield* e.Deferred.await(resumed);
        }
        return original;
      },
    },
    *run({ sessions, paths, studioFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const pending = yield* sessions.beginSignIn();
      delayed = true;
      const previous = yield* e.Effect.forkChild(e.Effect.result(e.Effect.gen(function* () {
        if (duringAdoption) {
          yield* pending.adopt(login);
          return true;
        }
        return e.Option.isSome(yield* sessions.currentOrganizationKey({ generation, organization: "acme" }));
      })));
      yield* e.Deferred.await(requested);
      delayed = false;
      yield* sessions.forget();
      live = [studio];
      yield* sessions.adopt(login);
      yield* e.Deferred.succeed(resumed, undefined);
      const result = yield* e.Fiber.join(previous);
      expect(duringAdoption ? e.Result.isFailure(result) : e.Result.isSuccess(result) && !result.success).toBe(true);
      expect(readdirSync(paths.sshDirectory)).toEqual(["studio.pub"]);
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");
    },
  });
});

test("an unavailable directory refuses use without treating an outage as revocation", () => {
  let available = true;
  return withSession({
    directory: {
      *publicKeys() {
        if (!available) return yield* new JiveServerRefused({ call: "fixture", reason: "incomplete" });
        return [acme];
      },
    },
    *run({ sessions, acmeFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const lookup = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: "acme" }));
      available = false;
      expect(e.Result.isFailure(yield* e.Effect.result(lookup()))).toBe(true);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      available = true;
      expect(yield* lookup()).toEqual(e.Option.some(acme));
    },
  });
});

test("an extra hard link prevents use and logout unlinks only the managed filename", () => withSession({
  directory: directory([acme]),
  *run({ sessions, acmeFile, paths }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
    const alias = path.join(paths.jiveHome, "alias");
    linkSync(acmeFile, alias);
    expect(e.Option.isNone(yield* sessions.currentOrganizationKey({ generation, organization: "acme" }))).toBe(true);
    yield* sessions.forget();
    expect(existsSync(acmeFile)).toBe(false);
    expect(readFileSync(alias, "utf8")).toBe(acme.publicKey + "\n");
  },
}));

test("logout preserves a competing pending hard link created after publication", () => withSession({
  directory: directory([acme]),
  *run({ sessions, acmeFile }) {
    yield* sessions.adopt(login);
    const pending = acmeFile + ".pending";
    const inode = lstatSync(acmeFile, { bigint: true }).ino;
    linkSync(acmeFile, pending);
    yield* sessions.forget();
    expect(existsSync(acmeFile)).toBe(false);
    expect(lstatSync(pending, { bigint: true }).ino).toBe(inode);
    expect(readFileSync(pending, "utf8")).toBe(acme.publicKey + "\n");
  },
}));

test("retrying logout preserves a key name recreated from a hard link after its removal", () => {
  let deny = false;
  return withSession({
    directory: directory([acme, studio]),
    denyRemoval: file => deny && path.basename(file) === "studio.pub",
    *run({ sessions, paths, acmeFile, studioFile }) {
      yield* sessions.adopt(login);
      const alias = path.join(paths.jiveHome, "alias");
      linkSync(acmeFile, alias);
      const inode = lstatSync(alias, { bigint: true }).ino;
      deny = true;
      const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
      expect(e.Result.isFailure(logout) && logout.failure).toBe(keyCleanupFailure);
      expect(existsSync(acmeFile)).toBe(false);
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");

      linkSync(alias, acmeFile);
      unlinkSync(alias);
      deny = false;
      yield* sessions.forget();
      expect(existsSync(studioFile)).toBe(false);
      expect(lstatSync(acmeFile, { bigint: true }).ino).toBe(inode);
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
    },
  });
});

test.each([
  { name: "symlink" }, { name: "directory" }, { name: "hard link" },
])("logout refuses a $name in place of the legacy key and leaves the device credential intact", ({ name }) => withSession({
  directory: directory([acme]),
  *run({ sessions, paths, acmeFile }) {
    const published = yield* (yield* sessions.beginSignIn()).adopt(login);
    writeFileSync(paths.machineKeyFile, "machine credential");
    if (name === "symlink") symlinkSync(paths.machineKeyFile, paths.accountPublicKeyFile);
    else if (name === "hard link") linkSync(paths.machineKeyFile, paths.accountPublicKeyFile);
    else {
      mkdirSync(paths.accountPublicKeyFile);
      writeFileSync(path.join(paths.accountPublicKeyFile, "keep"), "unrelated");
    }
    const original = lstatSync(paths.accountPublicKeyFile);
    const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    expect(e.Result.isFailure(logout) && logout.failure).toBe(keyCleanupFailure);
    expect(yield* sessions.isCurrent(published)).toBe(false);
    expect(existsSync(acmeFile)).toBe(false);
    expect(lstatSync(paths.accountPublicKeyFile).ino).toBe(original.ino);
    expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("machine credential");
    if (name === "directory") expect(readFileSync(path.join(paths.accountPublicKeyFile, "keep"), "utf8")).toBe("unrelated");
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.forget())))).toBe(true);
  },
}));

test("logout refuses a substituted Jive directory before opening the database or removing any files", () => withSession({
  *run({ sessions, paths }) {
    const other = path.join(path.dirname(paths.jiveHome), "other");
    mkdirSync(paths.sshDirectory, { recursive: true });
    writeFileSync(paths.sessionFile, JSON.stringify(login));
    writeFileSync(paths.sessionFile + ".pending", "unrelated staging file");
    writeFileSync(paths.accountPublicKeyFile, "unrelated key");
    renameSync(paths.jiveHome, other);
    symlinkSync(other, paths.jiveHome, "dir");
    const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    expect(e.Result.isFailure(logout)).toBe(true);
    expect(existsSync(paths.sessionFile + ".sqlite")).toBe(false);
    expect(readFileSync(paths.sessionFile + ".pending", "utf8")).toBe("unrelated staging file");
    expect(readFileSync(paths.sessionFile, "utf8")).toBe(JSON.stringify(login));
    expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("unrelated key");
  },
}));

test.each([
  { name: "session", suffix: "" }, { name: "staging file", suffix: ".pending" }, { name: "database", suffix: ".sqlite" },
])("logout refuses a symlink at the $name path", ({ suffix }) => withSession({
  *run({ sessions, paths }) {
    mkdirSync(paths.jiveHome);
    const target = JSON.stringify(login);
    writeFileSync(paths.machineKeyFile, target);
    const file = paths.sessionFile + suffix;
    symlinkSync(paths.machineKeyFile, file);
    const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    expect(e.Result.isFailure(logout)).toBe(true);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(paths.machineKeyFile, "utf8")).toBe(target);
  },
}));

test("logout refuses a substituted SSH directory even without a session or organization receipt", () => withSession({
  *run({ sessions, paths }) {
    const other = path.join(paths.jiveHome, "other");
    mkdirSync(paths.sshDirectory, { recursive: true });
    writeFileSync(paths.accountPublicKeyFile, "unrelated key");
    renameSync(paths.sshDirectory, other);
    symlinkSync(other, paths.sshDirectory, "dir");
    const logout = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    expect(e.Result.isFailure(logout)).toBe(true);
    expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("unrelated key");
  },
}));

test("a replaced SSH directory cannot redirect cleanup or keep the session current", () => withSession({
  directory: directory([acme]),
  *run({ sessions, paths, acmeFile }) {
    const published = yield* (yield* sessions.beginSignIn()).adopt(login);
    const original = path.join(paths.jiveHome, "original");
    writeFileSync(paths.accountPublicKeyFile, "legacy");
    renameSync(paths.sshDirectory, original);
    symlinkSync(original, paths.sshDirectory, "dir");
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.forget())))).toBe(true);
    expect(yield* sessions.isCurrent(published)).toBe(false);
    expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
    expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("legacy");
    unlinkSync(paths.sshDirectory);
    renameSync(original, paths.sshDirectory);
    yield* sessions.forget();
    expect(existsSync(acmeFile)).toBe(false);
    expect(existsSync(paths.accountPublicKeyFile)).toBe(false);
  },
}));

test("a transient failure inspecting a newly created pending key leaves rotation retryable", () => {
  let live = [acme, studio];
  let inspections = 0;
  return withSession({
    inspectStage(file) {
      if (live[0] !== rotated || !path.basename(file).startsWith("acme.pub.pending.") || ++inspections > 1) return "inspect";
      expect(lstatSync(file).size).toBe(0);
      return "deny";
    },
    directory: { *publicKeys() { return live; } },
    *run({ sessions, paths, acmeFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const selection = { generation, organization: acme.organization };
      expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
      live = [rotated, studio];
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.currentOrganizationKey(selection)));
      expect(e.Result.isFailure(result)).toBe(true);
      expect(inspections).toBe(2);
      expect(readdirSync(paths.sshDirectory)).toEqual(["studio.pub"]);
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([studio]));
      expect(yield* sessions.currentOrganizationKey(selection)).toEqual(e.Option.none());
      expect(readFileSync(acmeFile, "utf8")).toBe(rotated.publicKey + "\n");
      expect(yield* sessions.currentOrganizationKey(selection)).toEqual(e.Option.some(rotated));
    },
  });
});

test.each([
  { name: "two failed inspections", missingInode: false },
  { name: "an unobservable inode", missingInode: true },
])("after $name a fresh live rotation skips the empty unverified file, even at logout", ({ missingInode }) => {
  let live = [acme, studio];
  const attempts: string[] = [];
  return withSession({
    directory: { *publicKeys() { return live; } },
    inspectStage(file) {
      if (live[0] !== rotated) return "inspect";
      attempts.push(file);
      expect(lstatSync(file).size).toBe(0);
      return missingInode ? "omit inode" : "deny";
    },
    *run({ sessions, paths, acmeFile }) {
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      const lookup = () => e.Effect.gen(() => sessions.currentOrganizationKey({ generation, organization: acme.organization }));
      live = [rotated, studio];
      expect(e.Result.isFailure(yield* e.Effect.result(lookup()))).toBe(true);
      const orphan = attempts[0]!;
      expect(attempts).toEqual(missingInode ? [orphan] : [orphan, orphan]);
      expect(orphan.startsWith(acmeFile + ".pending.")).toBe(true);
      const original = lstatSync(orphan);
      expect(original.size).toBe(0);
      expect(readdirSync(paths.sshDirectory).sort()).toEqual([path.basename(orphan), "studio.pub"]);
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([studio]));

      const latest = { ...acme, publicKey: publicKey(7) };
      live = [latest, studio];
      expect(yield* lookup()).toEqual(e.Option.none());
      expect(readFileSync(acmeFile, "utf8")).toBe(latest.publicKey + "\n");
      expect(yield* lookup()).toEqual(e.Option.some(latest));
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual([path.basename(orphan)]);
      expect(lstatSync(orphan).ino).toBe(original.ino);
      expect(lstatSync(orphan).size).toBe(0);
    },
  });
});

test.each([
  { name: "both inspections fail", deny: true, symlink: false },
  { name: "the original handle is identifiable", deny: false, symlink: false },
  { name: "a symlink replaces the private file", deny: false, symlink: true },
])("login refuses a substituted staging entry when $name and can retry without adopting it", ({ deny, symlink }) => {
  let inspections = 0;
  let substituted = "";
  let retry = false;
  return withSession({
    directory: directory([studio, acme]),
    inspectStage(file) {
      if (retry || !path.basename(file).startsWith("acme.pub.")) return "inspect";
      if (++inspections === 1) {
        substituted = file;
        renameSync(file, file + ".original");
        if (symlink) symlinkSync(file + ".original", file);
        else writeFileSync(file, "", { flag: "wx" });
      }
      return deny ? "deny" : "inspect";
    },
    *run({ sessions, paths, acmeFile, studioFile }) {
      const result = yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login)));
      expect(e.Result.isFailure(result)).toBe(true);
      expect(inspections).toBe(deny ? 2 : 1);
      expect(e.Option.isNone(yield* sessions.current())).toBe(true);
      expect(existsSync(studioFile)).toBe(false);
      expect(existsSync(acmeFile + ".pending")).toBe(false);
      const replacement = lstatSync(substituted);
      expect(replacement.isSymbolicLink()).toBe(symlink);
      expect(lstatSync(substituted + ".original").size).toBe(0);
      retry = true;
      const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
      expect(yield* sessions.currentOrganizationKey({ generation, organization: acme.organization })).toEqual(e.Option.some(acme));
      expect(readFileSync(studioFile, "utf8")).toBe(studio.publicKey + "\n");
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory).sort()).toEqual([path.basename(substituted), path.basename(substituted) + ".original"]);
      expect(lstatSync(substituted).ino).toBe(replacement.ino);
      expect(readFileSync(substituted, "utf8")).toBe("");
      expect(lstatSync(substituted + ".original").size).toBe(0);
    },
  });
});

test.each([{ edited: false }, { edited: true }])("logout removes only an intact private staging file on retry (edited: $edited)", ({ edited }) => {
  let deny = true;
  return withSession({
    directory: directory([acme]),
    denyRemoval: file => deny && path.basename(file).startsWith("acme.pub.pending."),
    *run({ sessions, paths }) {
      expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.adopt(login))))).toBe(true);
      const remaining = readdirSync(paths.sshDirectory);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.startsWith("acme.pub.pending.")).toBe(true);
      const file = path.join(paths.sshDirectory, remaining[0]!);
      expect(lstatSync(file).size).toBe(0);
      const prefix = acme.publicKey.slice(0, 10);
      if (edited) writeFileSync(file, prefix);
      deny = false;
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory)).toEqual(edited ? remaining : []);
      if (edited) expect(readFileSync(file, "utf8")).toBe(prefix);
    },
  });
});

test.each([
  { name: "honors a legacy pending receipt", legacy: true },
  { name: "rejects an arbitrary staging suffix", legacy: false },
])("logout $name", ({ legacy }) => withSession({
  directory: directory([]),
  *run({ sessions, paths, acmeFile }) {
    const { generation } = yield* (yield* sessions.beginSignIn()).adopt(login);
    mkdirSync(paths.sshDirectory);
    const stagingId = "unmanaged";
    const file = acmeFile + ".pending" + (legacy ? "" : "." + stagingId);
    writeFileSync(file, legacy ? acme.publicKey.slice(0, 10) : "");
    const info = lstatSync(file, { bigint: true });
    const receipt = { ...acme, device: info.dev.toString(), inode: info.ino.toString(), ...(legacy ? {} : { stagingId }) };
    const database = new Database(sessionDatabaseFile(paths.sessionFile));
    try {
      database.run("UPDATE organization_key_cache SET snapshot = ? WHERE id = 1", [
        JSON.stringify({ generation, keys: [], cleanup: [receipt] }),
      ]);
    } finally {
      database.close(true);
    }
    const result = yield* e.Effect.result(e.Effect.gen(() => sessions.forget()));
    if (legacy) {
      expect(e.Result.isSuccess(result)).toBe(true);
      expect(existsSync(file)).toBe(false);
    } else {
      expect(e.Result.isFailure(result) && result.failure).toBe(keyCleanupFailure);
      expect(lstatSync(file, { bigint: true }).ino).toBe(info.ino);
    }
  },
}));
