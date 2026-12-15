import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused } from "@/modules/jive-server/interface";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { SigningAgentImpl } from "@/modules/signing-agent/impl";
import { AgentMessageType, failure, sshString } from "@/modules/signing-agent/protocol";
import { platformWithHome } from "@/test-platform";
import { AccountKeyImpl } from "./impl";

const blob = (fill: number) => new Uint8Array([
  ...sshString(new TextEncoder().encode("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]);
const key = (fill: number) => `ssh-ed25519 ${Buffer.from(blob(fill)).toString("base64")} jive.sh`;
const request = new Uint8Array([
  AgentMessageType.SignRequest, ...sshString(blob(1)), ...sshString(Uint8Array.of(1)), 0, 0, 0, 0,
]);
const original = { sessionToken: "fixture-a", expiresAt: 1 };
const replacement = { sessionToken: "fixture-b", expiresAt: 2 };

test.each([
  { name: "the new login keeps its SSH key after an account switch while staging", maybeNext: e.Option.some(replacement), atRename: false },
  { name: "the new login keeps its SSH key after reissue of the same token while staging", maybeNext: e.Option.some(original), atRename: false },
  { name: "the new login keeps its SSH key after an account switch at the final rename", maybeNext: e.Option.some(replacement), atRename: true },
  { name: "personal logout during staging removes account.pub and prevents its restoration", maybeNext: e.Option.none<typeof original>(), atRename: false },
  { name: "personal logout waits for the locked rename and removes the published account.pub", maybeNext: e.Option.none<typeof original>(), atRename: true },
])("$name", async ({ maybeNext, atRename }) => {
  const home = mkdtempSync(path.join(process.env["HOME"]!, "publish-key-"));
  const { accountPublicKeyFile } = jiveHomePaths(home);
  const paused = e.Deferred.makeUnsafe<void>();
  const resume = e.Deferred.makeUnsafe<void>();
  const pause = e.Effect.andThen(e.Deferred.succeed(paused, undefined), e.Deferred.await(resume));
  let contended = false;
  let lookups = 0;
  let renames = 0;
  const layer = e.pipe(
    AccountKeyImpl.Layer,
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({ *sshPublicKey() { return key(++lookups); } })),
    e.Layer.provideMerge(platformWithHome(home)),
  );
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const session = yield* modules.session;
      const keys = yield* modules.accountKey;
      const login = yield* (yield* session.beginSignIn()).adopt(original);
      if (e.Option.isNone(maybeNext) && !atRename) {
        mkdirSync(path.dirname(accountPublicKeyFile), { recursive: true });
        writeFileSync(accountPublicKeyFile, key(0) + "\n");
      }
      const first = yield* e.Effect.forkChild(e.Effect.result(e.Effect.gen(() => keys.ensure())));
      yield* e.Deferred.await(paused);
      // Only the final rename holds the lock. Its first contender releases the writer.
      yield* e.pipe(
        e.Effect.gen(function* () {
          if (e.Option.isSome(maybeNext)) yield* session.adopt(maybeNext.value);
          else yield* session.forget();
        }),
        e.Effect.updateService(e.Clock.Clock, (clock) => ({
          ...clock,
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: (duration) => {
            contended = true;
            return e.Effect.andThen(e.Deferred.succeed(resume, undefined), clock.sleep(duration));
          },
        })),
        e.Effect.onError(() => e.Deferred.succeed(resume, undefined)),
      );
      if (e.Option.isSome(maybeNext)) yield* keys.ensure();
      else expect(existsSync(accountPublicKeyFile)).toBe(false);
      yield* e.Deferred.succeed(resume, undefined);
      const outcome = yield* e.Fiber.join(first);
      expect(contended).toBe(atRename);
      if (atRename) expect(e.Result.isSuccess(outcome)).toBe(true);
      else expect(e.Result.isFailure(outcome) && outcome.failure._tag).toBe("SignInFailed");
      if (e.Option.isNone(maybeNext)) {
        expect(yield* session.isCurrent(login)).toBe(false);
        expect(e.Option.isNone(yield* session.readCurrent())).toBe(true);
        expect(existsSync(accountPublicKeyFile)).toBe(false);
        expect(e.Option.isNone(yield* keys.cached())).toBe(true);
        expect(renames).toBe(atRename ? 1 : 0);
        expect(lookups).toBe(1);
        return;
      }
      expect(e.Option.exists(yield* keys.cached(), (cached) => cached.publicKey === key(2))).toBe(true);
      expect(lookups).toBe(2);
    }),
    e.Effect.provide(layer),
    e.Effect.updateService(e.FileSystem.FileSystem, (fs) => ({
      ...fs,
      writeFileString: (file, data, options) => {
        const write = fs.writeFileString(file, data, options);
        return !atRename && data === key(1) + "\n" ? e.Effect.andThen(pause, write) : write;
      },
      rename: (from, to) => {
        const rename = fs.rename(from, to);
        if (to !== accountPublicKeyFile) return rename;
        renames++;
        return atRename && lookups === 1 ? e.Effect.andThen(pause, rename) : rename;
      },
    })),
    e.Effect.provide(BunServices.layer),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
});

test.each([
  { name: "the cached key belongs to a previous account", stage: "mismatch", change: "none", signatures: 0 },
  { name: "another account signs in during key lookup", stage: "key", change: "replace", signatures: 0 },
  { name: "the same token is reissued during key lookup", stage: "key", change: "reissue", signatures: 0 },
  { name: "logout during key lookup", stage: "key", change: "logout", signatures: 0 },
  { name: "an account switch during signing", stage: "signature", change: "replace", signatures: 1 },
  { name: "an account switch during a refusal check", stage: "refusal", change: "replace", signatures: 1 },
  { name: "logout during a refusal check", stage: "refusal", change: "logout", signatures: 1 },
])("the agent refuses without retrying after $name", async ({ stage, change, signatures }) => {
  const home = mkdtempSync(path.join(process.env["HOME"]!, "sign-"));
  const { accountPublicKeyFile } = jiveHomePaths(home);
  mkdirSync(path.dirname(accountPublicKeyFile), { recursive: true });
  writeFileSync(accountPublicKeyFile, key(1));
  const paused = e.Deferred.makeUnsafe<void>();
  const resume = e.Deferred.makeUnsafe<void>();
  const pause = e.Effect.andThen(e.Deferred.succeed(paused, undefined), e.Deferred.await(resume));
  const calls: string[] = [];
  const layer = e.pipe(
    SigningAgentImpl.Layer,
    e.Layer.provideMerge(AccountKeyImpl.Layer),
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({
      *sshPublicKey(session) {
        calls.push(session.sessionToken === original.sessionToken ? "key A" : "key B");
        if (stage === "key") yield* pause;
        return key(session.sessionToken === original.sessionToken ? 1 : 2);
      },
      *signWithSshKey(session) {
        calls.push(session.sessionToken === original.sessionToken ? "sign A" : "sign B");
        if (stage === "signature") yield* pause;
        if (stage === "refusal") return yield* new JiveServerRefused({ call: "ssh:sign", reason: "Session ended." });
        return Uint8Array.of(1);
      },
      *accountOf() {
        if (stage === "refusal") yield* pause;
        return e.Option.none();
      },
    })),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const session = yield* modules.session;
      const agent = yield* modules.signingAgent;
      yield* session.adopt(stage === "mismatch" ? replacement : original);
      const answer = yield* e.Effect.forkChild(e.Effect.gen(() => agent.answer(request)));
      if (change !== "none") {
        yield* e.Deferred.await(paused);
        yield* session.forget();
        if (change !== "logout") yield* session.adopt(change === "replace" ? replacement : original);
        yield* e.Deferred.succeed(resume, undefined);
      }
      expect(yield* e.Fiber.join(answer)).toEqual(failure());
      expect(calls).toEqual(signatures === 1 ? ["key A", "sign A"] : [stage === "mismatch" ? "key B" : "key A"]);
      expect(e.Option.isNone(yield* session.current())).toBe(change === "logout");
    }),
    e.Effect.provide(layer),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
});

test.each([
  { operation: "sign", change: "replace" },
  { operation: "ensure", change: "logout" },
  { operation: "workspaceIdentity", change: "replace" },
])("$operation never reacquires a session after refusal ($change)", async ({ operation, change }) => {
  let invalidated = false;
  let acquisitions = 0;
  let signatures = 0;
  let prompts = 0;
  // Make the change at the old guard itself. Any subsequent session read would get B or prompt after logout.
  const layer = e.pipe(
    AccountKeyImpl.Layer,
    e.Layer.provideMerge(SessionImpl.mockLayer({
      *ensureSignedIn() {
        acquisitions++;
        if (invalidated && change === "logout") prompts++;
        return invalidated ? replacement : original;
      },
      *current() {
        acquisitions++;
        return e.Option.some(invalidated ? replacement : original);
      },
      *isCurrent() { return !invalidated; },
      *checkWithServer() {
        invalidated = true;
        return e.Option.none();
      },
      *lastIssued() { return e.Option.some(original); },
    })),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({
      *sshPublicKey() {
        if (operation === "ensure") return yield* new JiveServerRefused({ call: "ssh:publicKey", reason: "Session ended." });
        return key(1);
      },
      *gitIdentityOf() { return yield* new JiveServerRefused({ call: "accounts:gitIdentity", reason: "Session ended." }); },
      *signWithSshKey() {
        signatures++;
        return yield* new JiveServerRefused({ call: "ssh:sign", reason: "Session ended." });
      },
    })),
    e.Layer.provideMerge(platformWithHome(process.env["HOME"]!)),
    e.Layer.provideMerge(BunServices.layer),
  );
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const accountKey = yield* modules.accountKey;
      const outcome = yield* e.Effect.result(e.Effect.gen(function* () {
        if (operation === "ensure") yield* accountKey.ensure();
        else if (operation === "workspaceIdentity") yield* accountKey.workspaceIdentity();
        else yield* accountKey.sign({ keyBlob: blob(1), data: Uint8Array.of(1) });
      }));
      expect(e.Result.isFailure(outcome)).toBe(true);
      expect(invalidated).toBe(true);
      expect(acquisitions).toBe(1);
      expect(signatures).toBe(operation === "sign" ? 1 : 0);
      expect(prompts).toBe(0);
    }),
    e.Effect.provide(layer),
  ));
});
