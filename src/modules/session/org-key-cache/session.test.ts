import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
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
import { InsideDaemonSignInRouteImpl } from "../sign-in-route";
import type { IOrganizationKeyDirectory, OrganizationPublicKey } from "./interface";

const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(new TextEncoder().encode("ssh-ed25519")),
  ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const acme = { organization: "acme", organizationId: "org-1", publicKey: publicKey(1) };
const studio = { organization: "studio", organizationId: "org-2", publicKey: publicKey(2) };
const login = { sessionToken: "personal-login-fixture", expiresAt: 100 };
const job = { sessionToken: "pipeline-login-fixture", expiresAt: 200 };

interface Fixture {
  readonly sessions: ISession;
  readonly paths: JiveHomePaths;
  readonly acmeFile: string;
  readonly studioFile: string;
}

function withSession(input: {
  readonly directory?: IOrganizationKeyDirectory;
  readonly ended?: boolean;
  readonly interceptLink?: (destination: string) => void;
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
      link(source, destination) {
        input.interceptLink?.(destination);
        return fs.link(source, destination);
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
      yield* sessions.forget();
      expect(readdirSync(paths.sshDirectory).sort()).toEqual(["account.pub", "unmanaged.pub"]);
      expect(readFileSync(paths.accountPublicKeyFile, "utf8")).toBe("legacy");
      expect(readFileSync(paths.machineKeyFile, "utf8")).toBe("fixture machine");
    },
  });
});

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
  { name: "rename", keys: [studio, { ...acme, organization: "renamed" }] },
  { name: "name reused under another stable ID", keys: [studio, { ...acme, organizationId: "org-3" }] },
  { name: "key rotation", keys: [studio, { ...acme, publicKey: publicKey(3) }] },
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

test("pipeline replacement cleans personal keys, never requests its own and survives personal logout", () => {
  let calls = 0;
  return withSession({
    directory: { *publicKeys() { calls++; return [acme]; } },
    *run({ sessions, paths, acmeFile }) {
      yield* sessions.adopt(login);
      yield* sessions.signInAsPipeline();
      expect(existsSync(acmeFile)).toBe(false);
      const before = readFileSync(paths.sessionFile);
      yield* sessions.forget();
      expect(readFileSync(paths.sessionFile).equals(before)).toBe(true);
      expect(e.Option.isSome(yield* sessions.currentPipeline())).toBe(true);
      expect(calls).toBe(1);
    },
  });
});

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
    yield* sessions.forget();
    expect(existsSync(studioFile)).toBe(false);
    expect(readFileSync(acmeFile, "utf8")).toBe(name === "edited file" ? "unmanaged\n" : acme.publicKey + "\n");
    if (name === "symlink") expect(lstatSync(acmeFile).isSymbolicLink()).toBe(true);
  },
}));

test("losing the second filename race rolls back only the files published by this attempt", () => withSession({
  directory: directory([acme, studio]),
  interceptLink(destination) {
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

test("a replaced SSH directory cannot redirect cleanup or keep the session current", () => withSession({
  directory: directory([acme]),
  *run({ sessions, paths, acmeFile }) {
    const published = yield* (yield* sessions.beginSignIn()).adopt(login);
    const original = path.join(paths.jiveHome, "original");
    renameSync(paths.sshDirectory, original);
    symlinkSync(original, paths.sshDirectory, "dir");
    expect(e.Result.isFailure(yield* e.Effect.result(e.Effect.gen(() => sessions.forget())))).toBe(true);
    expect(yield* sessions.isCurrent(published)).toBe(false);
    expect(readFileSync(acmeFile, "utf8")).toBe(acme.publicKey + "\n");
    unlinkSync(paths.sshDirectory);
    renameSync(original, paths.sshDirectory);
    yield* sessions.forget();
    expect(existsSync(acmeFile)).toBe(false);
  },
}));
