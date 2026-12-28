import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AccountKeyImpl } from "@/modules/account-key/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, SignInClaim } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { ExtensionDaemonImpl } from "./impl";
import { ResponseEnvelope } from "./protocol";
import { LEGACY_NATIVE_HOST_MANIFEST_FILENAME, runExtensionDaemon } from "./run";

/**
 * What the daemon answers, as the line another program reads, when this machine's session is missing, can't be checked or
 * is being dropped. Nothing but the sign-in and the organization's passkey is there to ask: any other call to a server
 * fails the request, so an answer below also shows that no server was asked.
 */

const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jr-")));
const paths = jiveHomePaths(home);
afterAll(() => rmSync(home, { recursive: true, force: true }));

const server = { reachable: true, passkeyRefusal: "", replaceSession: false, requestedMemberships: e.Array.empty<string>() };
const layer = e.pipe(
  ExtensionDaemonImpl.Layer,
  e.Layer.provideMerge(AccountKeyImpl.Layer),
  e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
  e.Layer.provideMerge(
    NpmCredentialPosterNotDecidedImpl.mockLayer({
      *unavailableBecause() {
        return e.Option.none();
      },
    }),
  ),
  e.Layer.provideMerge(MachineSignInImpl.Layer),
  e.Layer.provideMerge(MachineIdentityImpl.Layer),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(
    JiveServerImpl.mockLayer({
      *openMachineSignInRequest() {
        return {
          requestId: "r1",
          claimSecret: "claim-secret",
          loginUrl: "https://jive.sh/login?request=r1",
          expiresAt: Date.now() + 600_000,
          approvalDevices: 2,
        };
      },
      *claimSignInRequest() {
        return SignInClaim.Pending();
      },
      *accountOf() {
        if (!server.reachable)
          return yield* new JiveServerUnreachable({ call: "accounts:me", url: "https://api.jive.example", transportFailure: "TransportError" });
        return e.Option.some({ username: "ada", sessionExpiresAt: 4_102_444_800_000 });
      },
      *listOrganizations({ sessionToken }) {
        server.requestedMemberships.push(sessionToken);
        if (server.replaceSession) writeFileSync(paths.sessionFile, '{"sessionToken":"replacement","expiresAt":2}');
        return ["acme", "studio"];
      },
      *createOrganizationPasskey() {
        return yield* new JiveServerRefused({ call: "keys:createPasskey", reason: server.passkeyRefusal });
      },
      *lookupOrganizationPasskey() {
        return yield* new JiveServerRefused({ call: "keys:lookupPasskey", reason: server.passkeyRefusal });
      },
      clearOrganizationAccessCache() {},
    }),
  ),
  e.Layer.provideMerge(platformWithHome(home)),
  e.Layer.provideMerge(BunServices.layer),
);
const encodeLine = e.Schema.encodeSync(e.Schema.fromJsonString(ResponseEnvelope));
/** The daemon's answers to `requests`, one after another, from the installed CLI unless specified otherwise. */
const answers = (...requests: ReadonlyArray<string>) => answersFor("jive", ...requests);
const answersFor = (peer: "jive" | "skill-sync" | "other", ...requests: ReadonlyArray<string>) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const daemon = yield* modules.extensionDaemon;
        const lines: Array<string> = [];
        for (const request of requests) {
          const line = `{"protocolVersion":1,"requestId":"1","request":${request}}`;
          lines.push(encodeLine(yield* daemon.answerLine({ line, caller: { executableNames: ["zsh"] }, isInstalled: (command) => command === peer })));
        }
        return lines;
      }),
      e.Effect.provide(layer),
    ),
  );
const answered = (response: string) => `{"requestId":"1","response":${response}}`;
const signIn = () => writeFileSync(paths.sessionFile, '{"sessionToken":"stored-session","expiresAt":1}\n', { mode: 0o600 });
const securityKey = (kind: "create" | "get") =>
  `{"_tag":"AnswerSecurityKey","kind":"${kind}","organization":"acme","challenge":"Y2hhbGxlbmdl","rpId":"www.npmjs.com","origin":"https://www.npmjs.com","crossOrigin":false}`;

beforeEach(() => {
  mkdirSync(path.dirname(paths.sessionFile), { recursive: true });
  rmSync(paths.sessionFile, { force: true });
  Object.assign(server, { reachable: true, passkeyRefusal: "", replaceSession: false, requestedMemberships: [] });
});

const userIdentity = '{"_tag":"WhoAmI","includeOrganizations":true}';
const logout = '{"_tag":"SignOutAndConfirm"}';

test("only installed user whoami gets memberships, and only for the session the server confirmed", async () => {
  signIn();
  const [legacy, user] = await answers('{"_tag":"WhoAmI"}', userIdentity);
  expect(legacy).not.toContain("organizations");
  expect(user).toContain('"organizations":["acme","studio"]');
  expect((await answersFor("other", userIdentity))[0]).not.toContain("organizations");
  server.reachable = false;
  expect((await answers(userIdentity))[0]).not.toContain("organizations");
  expect(server.requestedMemberships).toEqual(["stored-session"]);
});

test("membership replies from an earlier session are discarded", async () => {
  signIn();
  server.replaceSession = true;
  expect((await answers(userIdentity))[0]).not.toContain("organizations");
  expect(server.requestedMemberships).toEqual(["stored-session"]);
});

test("the installed CLI can confirm logout only after the personal session and public keys are gone", async () => {
  signIn();
  mkdirSync(paths.organizationPublicKeyDirectory, { recursive: true });
  const organizationKey = path.join(paths.organizationPublicKeyDirectory, "acme.pub");
  const other = path.join(paths.organizationPublicKeyDirectory, "notes.txt");
  for (const file of [paths.accountPublicKeyFile, organizationKey, other]) writeFileSync(file, "cached");
  expect((await answersFor("other", logout))[0]).toContain('"Refused"');
  expect(existsSync(paths.sessionFile)).toBe(true);
  expect(await answersFor("other", '{"_tag":"SignOut"}')).toEqual([answered('{"_tag":"SignedOut"}')]);
  signIn();
  expect(await answers('{"_tag":"SignOut"}')).toEqual([answered('{"_tag":"SignedOut"}')]);
  expect(existsSync(paths.sessionFile)).toBe(false);
  expect(existsSync(paths.accountPublicKeyFile)).toBe(true);
  expect(existsSync(organizationKey)).toBe(true);
  signIn();
  const done = answered('{"_tag":"SessionRemoved","sshKeyCacheCleared":true}');
  expect(await answers(logout, logout)).toEqual([done, done]);
  for (const file of [paths.sessionFile, paths.accountPublicKeyFile, organizationKey]) expect(existsSync(file)).toBe(false);
  expect(existsSync(other)).toBe(true);
});

test("an unsafe SSH cache cannot produce a successful logout or remove keys elsewhere", async () => {
  signIn();
  const outside = path.join(home, "other-keys");
  const other = path.join(outside, "acme.pub");
  mkdirSync(outside, { recursive: true });
  writeFileSync(other, "unrelated");
  mkdirSync(path.dirname(paths.organizationPublicKeyDirectory), { recursive: true });
  rmSync(paths.organizationPublicKeyDirectory, { recursive: true, force: true });
  symlinkSync(outside, paths.organizationPublicKeyDirectory, "dir");
  try {
    expect((await answers(logout))[0]).toContain('"Failed"');
    expect(existsSync(paths.sessionFile)).toBe(false);
    expect(existsSync(other)).toBe(true);
  } finally {
    rmSync(paths.organizationPublicKeyDirectory);
  }
});

describe("signed out", () => {
  const signedOut = "this machine is not signed in to Jive";
  const loginFirst = `${signedOut}; run \`jive user login\` first`;
  test("the CLI cannot request worker grants and a signed-out skill-sync daemon cannot get one", async () => {
    const request = '{"_tag":"GetWorkerToken","organization":"jive-sh","purpose":"work"}';
    expect(await answers(request)).toEqual([answered('{"_tag":"Refused","reason":"worker grants are available only to the installed skill-sync daemon"}')]);
    expect(await answersFor("skill-sync", request)).toEqual([answered('{"_tag":"Refused","reason":"worker grants are unavailable"}')]);
  });
  const refusals: ReadonlyArray<{ readonly request: string; readonly response: string }> = [
    {
      request: '{"_tag":"Provision","kind":"k","instance":{},"repositoryOwner":"acme","repositoryName":"site"}',
      response: `{"_tag":"ProvisionRefused","reason":"${loginFirst}"}`,
    },
    {
      request: '{"_tag":"CreateOrganization","name":"acme","convexServer":{"hosting":"managed"}}',
      response: `{"_tag":"OrganizationRefused","reason":"${loginFirst}"}`,
    },
    {
      request: '{"_tag":"ChooseOrganizationRepository","name":"acme","repository":{"owner":"acme","name":"infra"}}',
      response: `{"_tag":"Refused","reason":"${loginFirst}"}`,
    },
    {
      request: '{"_tag":"PostNpmCredential","credential":{"npmUser":"u","token":"t"}}',
      response: '{"_tag":"Refused","reason":"this machine is no longer signed in to Jive"}',
    },
    { request: '{"_tag":"GetNpmConnectionReadiness"}', response: `{"_tag":"NotReady","reason":"${signedOut}"}` },
    { request: '{"_tag":"ListConnectable","system":"github"}', response: '{"_tag":"Connectables","organizations":[]}' },
    {
      request: `{"_tag":"ConnectSystem","system":"github","oneTimeCode":{"code":"c","codeVerifier":"${"v".repeat(43)}","redirectUri":"http://127.0.0.1:51739/callback"}}`,
      response: `{"_tag":"SystemNotConnected","reason":"${signedOut}"}`,
    },
    { request: '{"_tag":"GetOrganizationSshPublicKey","organization":"acme"}', response: `{"_tag":"Refused","reason":"${loginFirst}"}` },
    { request: securityKey("create"), response: `{"_tag":"SecurityKeyRefused","reason":"${signedOut}"}` },
    { request: securityKey("get"), response: `{"_tag":"SecurityKeyRefused","reason":"${signedOut}"}` },
  ];
  test.each(refusals)("$request", async ({ request, response }) => {
    expect(await answers(request)).toEqual([answered(response)]);
  });
});

test("a session the server can't be asked about answers no security key", async () => {
  signIn();
  server.reachable = false;
  const refused = answered('{"_tag":"SecurityKeyRefused","reason":"this machine is not signed in to Jive"}');
  expect(await answers(securityKey("create"), securityKey("get"))).toEqual([refused, refused]);
});

test.each([
  { reason: "acme has no such passkey", said: "acme has no such passkey" },
  { reason: "can't sign Y2hhbGxlbmdl", said: "Jive could not sign" },
  { reason: "that Challenge was used", said: "Jive could not sign" },
])("the server's refusal of a security key is passed on unless it speaks of the challenge: $reason", async ({ reason, said }) => {
  signIn();
  server.passkeyRefusal = reason;
  const refused = answered(`{"_tag":"SecurityKeyRefused","reason":"${said}"}`);
  expect(await answers(securityKey("create"), securityKey("get"))).toEqual([refused, refused]);
});

test("signing out drops a sign-in that waits for the person", async () => {
  const [started = "", waiting = "", ...after] = await answers(
    '{"_tag":"StartSignIn"}',
    '{"_tag":"GetSession"}',
    '{"_tag":"SignOut"}',
    '{"_tag":"GetSession"}',
  );
  expect(started).toStartWith('{"requestId":"1","response":{"_tag":"SigningIn","loginUrl":"https://jive.sh/login?request=r1",');
  expect(started).toEndWith('"approvalDevices":2}}');
  expect(waiting).toBe(started);
  expect(after).toEqual([answered('{"_tag":"SignedOut"}'), answered('{"_tag":"SignedOut"}')]);
});

test("starting the daemon removes the browser extension's stale manifest from the folders it is given", async () => {
  const folder = path.join(home, "NativeMessagingHosts");
  mkdirSync(folder, { recursive: true });
  const manifest = path.join(folder, LEGACY_NATIVE_HOST_MANIFEST_FILENAME);
  writeFileSync(manifest, "{}");
  await e.Effect.runPromise(e.pipe(runExtensionDaemon({ paths, legacyManifestDirs: [folder] }), e.Effect.scoped, e.Effect.provide(layer)));
  expect(existsSync(manifest)).toBe(false);
});
