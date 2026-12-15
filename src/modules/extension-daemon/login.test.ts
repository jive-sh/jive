import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { jiveHomePaths, type JiveHomePaths } from "@/jive-home";
import { modules, type Module } from "@/modules";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { ProvisionAnswer, SignInClaim, type IJiveServer } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { ProvisioningImpl } from "@/modules/provisioning/impl";
import { SessionImpl } from "@/modules/session/impl";
import { TerminalSignInPromptImpl } from "@/modules/session/sign-in-prompt";
import { ThroughDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { StandardOutputImpl } from "@/modules/standard-output/impl";
import { platformWithHome } from "@/test-platform";
import { ExtensionDaemonImpl } from "./impl";
import { encodeRequestLine, RequestEnvelope, ResponseEnvelope, type DaemonRequest } from "./protocol";
import { serveExtensionDaemon } from "./socket-server";

function barrier() {
  const paused = e.Deferred.makeUnsafe<void>();
  const resume = e.Deferred.makeUnsafe<void>();
  return {
    pause: e.Effect.andThen(e.Deferred.succeed(paused, undefined), e.Deferred.await(resume)),
    wait: e.Deferred.await(paused),
    release: e.Deferred.succeed(resume, undefined),
  };
}

function* answer(request: DaemonRequest) {
  const daemon = yield* modules.extensionDaemon;
  const line = encodeRequestLine({ protocolVersion: 1, requestId: "fixture", request });
  return (yield* daemon.answerLine({ line, caller: { programs: ["fixture"] }, isInstalledJive: true })).response;
}

function run({ server, show, afterAcknowledgement, check }: {
  readonly server: Partial<IJiveServer>;
  readonly show?: e.Effect.Effect<void>;
  readonly afterAcknowledgement?: e.Effect.Effect<void>;
  readonly check: (paths: JiveHomePaths) => EffectGen<void, unknown, Module.session | Module.daemonClient | Module.extensionDaemon | Module.provisioning>;
}) {
  const home = mkdtempSync("node_modules/login-");
  const paths = jiveHomePaths(home);
  mkdirSync(paths.jiveHome, { mode: 0o700 });
  const app = e.pipe(
    ExtensionDaemonImpl.Layer,
    e.Layer.provideMerge(ProvisioningImpl.Layer),
    e.Layer.provideMerge(StandardOutputImpl.mockLayer({})),
    e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
    e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.mockLayer({})),
    e.Layer.provideMerge(MachineSignInImpl.Layer),
    e.Layer.provideMerge(MachineIdentityImpl.mockLayer({
      *describe() { return { publicKey: "fixture", keyStorage: "file" as const, osName: "fixture" }; },
      *sign() { return "fixture-signature"; },
    })),
    e.Layer.provideMerge(SessionImpl.Layer),
  );
  const dependencies = e.pipe(
    ThroughDaemonSignInRouteImpl.Layer,
    e.Layer.provideMerge(TerminalSignInPromptImpl.mockLayer({ *show() { if (show) yield* show; } })),
    e.Layer.provideMerge(DaemonClientImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({ *idToken() { return "fixture-job"; } })),
    e.Layer.provideMerge(JiveServerImpl.mockLayer(server)),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );
  return e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      yield* serveExtensionDaemon(paths.daemonSocket, () => true);
      yield* check(paths);
    }),
    e.Effect.scoped,
    e.Effect.provide(app),
    e.Effect.updateService(modules.signInRoute, (route) => ({
      *signIn() {
        const confirmation = yield* route.signIn();
        if (afterAcknowledgement) yield* afterAcknowledgement;
        return confirmation;
      },
    })),
    e.Effect.provide(dependencies),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
}

const openRequest = (requestId: string) => ({
  requestId, loginUrl: "https://example.invalid/login", claimSecret: "fixture-claim", approvalDevices: 0, expiresAt: Date.now() + 60_000,
});

test.each([{ stage: "before waiting" }, { stage: "after acknowledgement" }])(
  "another account replaces the login $stage and the first CLI refuses it",
  ({ stage }) => {
    const gate = barrier();
    let opens = 0;
    return run({
      show: stage === "before waiting" ? gate.pause : e.Effect.void,
      afterAcknowledgement: stage === "after acknowledgement" ? gate.pause : e.Effect.void,
      server: {
        *openMachineSignInRequest() { return openRequest(String(++opens)); },
        *claimSignInRequest({ request }) {
          if (request.requestId === "1" && stage === "before waiting") return yield* e.Effect.never;
          return SignInClaim.Approved({ session: { sessionToken: "fixture-" + request.requestId, expiresAt: request.expiresAt } });
        },
      },
      *check() {
        const session = yield* modules.session;
        const client = yield* modules.daemonClient;
        const first = yield* e.Effect.forkChild(e.Effect.result(e.Effect.gen(() => session.signIn())));
        yield* gate.wait;
        yield* client.signOut();
        const next = yield* client.startSignIn();
        const confirmation = yield* client.awaitSignIn({ attemptId: next.attemptId, until: next.expiresAt });
        expect(confirmation.generation).toBeGreaterThan(0);
        yield* gate.release;
        const result = yield* e.Fiber.join(first);
        expect(e.Result.isFailure(result) && result.failure.reason).toContain(stage === "before waiting" ? "replaced" : "session changed");
        expect(e.Option.exists(yield* session.current(), (stored) => stored.sessionToken === "fixture-2")).toBe(true);
        expect(opens).toBe(2);
      },
    });
  },
);

test("a protocol v1 client can start and wait without receiving binding fields", () => {
  const opened = openRequest("v1");
  return run({
    server: {
      *openMachineSignInRequest() { return opened; },
      *claimSignInRequest() { return SignInClaim.Approved({ session: { sessionToken: "fixture", expiresAt: opened.expiresAt } }); },
    },
    *check() {
      expect(yield* answer({ _tag: "StartSignIn" })).toEqual({
        _tag: "SigningIn", loginUrl: opened.loginUrl, approvalDevices: 0, expiresAt: new Date(opened.expiresAt).toISOString(),
      });
      expect(yield* answer({ _tag: "AwaitSignIn" })).toEqual({ _tag: "SignInFinished" });
    },
  });
});

test.each([
  { reply: "unbound start", prompts: 0 },
  { reply: "wrong start request", prompts: 0 },
  { reply: "unbound finish", prompts: 1 },
  { reply: "wrong wait request", prompts: 1 },
  { reply: "wrong attempt", prompts: 1 },
  { reply: "missing generation", prompts: 1 },
])("the upgraded CLI refuses a daemon's $reply", async ({ reply, prompts }) => {
  const home = mkdtempSync("node_modules/login-v1-");
  const paths = jiveHomePaths(home);
  mkdirSync(paths.jiveHome, { mode: 0o700 });
  const attemptId = crypto.randomUUID();
  const decode = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope));
  const opened = openRequest("fixture");
  let pages = 0;
  const layer = e.pipe(
    ThroughDaemonSignInRouteImpl.Layer,
    e.Layer.provideMerge(TerminalSignInPromptImpl.mockLayer({ *show() { pages++; } })),
    e.Layer.provideMerge(DaemonClientImpl.Layer),
    e.Layer.provideMerge(ExtensionDaemonImpl.mockLayer({
      *answerLine({ line }) {
        const { request, requestId, protocolVersion } = decode(line);
        expect(protocolVersion).toBe(1);
        if (request._tag === "StartSignIn") {
          expect(request.bindAttempt).toBe(true);
          return {
            requestId: reply === "wrong start request" ? "other" : requestId,
            response: {
              _tag: "SigningIn" as const, loginUrl: opened.loginUrl, expiresAt: new Date(opened.expiresAt).toISOString(),
              ...(reply === "unbound start" ? {} : { attemptId }),
            },
          };
        }
        expect(request).toEqual({ _tag: "AwaitSignIn", attemptId });
        return {
          requestId: reply === "wrong wait request" ? "other" : requestId,
          response: {
            _tag: "SignInFinished" as const,
            ...(reply === "unbound finish" ? {} : { attemptId: reply === "wrong attempt" ? crypto.randomUUID() : attemptId }),
            ...(reply === "missing generation" || reply === "unbound finish" ? {} : { generation: 1 }),
          },
        };
      },
    })),
    e.Layer.provideMerge(platformWithHome(home)),
  );
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      yield* serveExtensionDaemon(paths.daemonSocket, () => true);
      const route = yield* modules.signInRoute;
      const result = yield* e.Effect.result(e.Effect.gen(() => route.signIn()));
      expect(e.Result.isFailure(result) && result.failure._tag).toBe("SignInFailed");
      expect(pages).toBe(prompts);
    }),
    e.Effect.scoped,
    e.Effect.provide(layer),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
});

test.each([{ generation: 0 }, { generation: -1 }, { generation: 1.5 }])(
  "the sign-in protocol rejects generation $generation",
  ({ generation }) => {
    const decode = e.Schema.decodeUnknownOption(ResponseEnvelope);
    const response = { _tag: "SignInFinished", attemptId: crypto.randomUUID(), generation };
    expect(e.Option.isNone(decode({ requestId: "fixture", response }))).toBe(true);
  },
);

test.each([{ legacy: false }, { legacy: true }])(
  "personal logout cancels pending claims and preserves the job for deployment provisioning (legacy: $legacy)",
  ({ legacy }) => {
    let provisions = 0;
    const job = { sessionToken: "fixture-pipeline", expiresAt: Date.now() + 60_000 };
    return run({
      server: {
        *signInPipeline() { return job; },
        *openMachineSignInRequest({ previousSession }) {
          expect(e.Option.isNone(previousSession)).toBe(true);
          return openRequest("personal");
        },
        *claimSignInRequest() { return yield* e.Effect.never; },
        *provision({ session, kind, maybePipeline }) {
          expect(session.sessionToken === job.sessionToken && session.expiresAt === job.expiresAt).toBe(true);
          expect(kind).toBe("convex-deployment");
          expect(e.Option.isNone(maybePipeline)).toBe(true);
          provisions++;
          return ProvisionAnswer.Ready({ instanceId: "studio", outputs: {} });
        },
      },
      *check({ sessionFile }) {
        const session = yield* modules.session;
        const client = yield* modules.daemonClient;
        yield* session.signInAsPipeline();
        const before = readFileSync(sessionFile);
        const pending = yield* session.beginSignIn();
        const attempt = yield* client.startSignIn();
        if (legacy) expect(yield* answer({ _tag: "SignOut" })).toEqual({ _tag: "SignedOut" });
        else yield* client.signOut();
        const wait = yield* e.Effect.result(e.Effect.gen(() => client.awaitSignIn({ attemptId: attempt.attemptId, until: attempt.expiresAt })));
        expect(e.Result.isFailure(wait) && wait.failure._tag).toBe("SignInFailed");
        const late = yield* e.Effect.result(e.Effect.gen(() => pending.adopt({ sessionToken: "fixture-late", expiresAt: 1 })));
        expect(e.Result.isFailure(late) && late.failure.reason).toContain("session changed");
        expect(readFileSync(sessionFile).equals(before)).toBe(true);
        expect(e.Option.isNone(yield* session.current())).toBe(true);
        const provisioning = yield* modules.provisioning;
        const ready = yield* provisioning.ensure({ kind: "convex-deployment", instance: { name: "studio" }, maybePipeline: e.Option.none() });
        expect(ready.instanceId).toBe("studio");
        expect(provisions).toBe(1);
      },
    });
  },
);

const passkeyRequests = [
  { stage: "account", expected: ["account"] },
  { stage: "ensure", expected: ["account", "ensure"] },
  { stage: "sign", expected: ["account", "ensure", "sign"] },
].flatMap((step) => [{ ...step, reissue: false }, { ...step, reissue: true }]);

test.each(passkeyRequests)("logout during $stage blocks the npm passkey answer (same token reissued: $reissue)", ({ stage, expected, reissue }) => {
  const gate = barrier();
  const calls: string[] = [];
  const original = { sessionToken: "fixture-person", expiresAt: Date.now() + 60_000 };
  return run({
    server: {
      *accountOf() {
        calls.push("account");
        if (stage === "account") yield* gate.pause;
        return e.Option.some({ username: "person", sessionExpiresAt: original.expiresAt });
      },
      *ensureSigningPasskey() {
        calls.push("ensure");
        if (stage === "ensure") yield* gate.pause;
        return { credentialId: "AQ", publicKeySpki: "AQ==" };
      },
      *signWithSigningPasskey() {
        calls.push("sign");
        if (stage === "sign") yield* gate.pause;
        return new Uint8Array(64);
      },
    },
    *check() {
      const session = yield* modules.session;
      const client = yield* modules.daemonClient;
      yield* session.adopt(original);
      yield* client.prepareSigningPasskey({ repositoryOwner: "team", repositoryName: "site" });
      const response = yield* e.Effect.forkChild(e.Effect.gen(() => answer({
        _tag: "AnswerSecurityKey", kind: "get", challenge: "AQ", rpId: "www.npmjs.com", origin: "https://www.npmjs.com", crossOrigin: false,
      })));
      yield* gate.wait;
      yield* client.signOut();
      if (reissue) yield* session.adopt(original);
      yield* gate.release;
      const result = yield* e.Fiber.join(response);
      expect(result._tag).toBe("SecurityKeyRefused");
      expect("signature" in result).toBe(false);
      expect(calls).toEqual([...expected]);
    },
  });
});
