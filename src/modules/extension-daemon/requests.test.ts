import { BunServices } from "@effect/platform-bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { TestClock } from "effect/testing";
import { CONNECTORS_ON_ACTION } from "jive-abstract-organization/app/connectors/on-client.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { CompletionCacheImpl } from "@/modules/completion-cache/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, SignInClaim, type Session } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { ExtensionDaemonImpl } from "./impl";
import { ConvexLiveQueryImpl } from "@/modules/live-query/convex";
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

const server = {
  reachable: true,
  studioUnreachable: false,
  passkeyRefusal: "",
  replaceSession: false,
  requestedMemberships: e.Array.empty<string>(),
};
const classifierCalls = e.Array.empty<{
  readonly organization: string;
  readonly sessionToken: string;
  readonly kind: string;
  readonly path: string;
  readonly argsJson: string;
}>();
const workerHttpCalls = e.Array.empty<{
  readonly organization: string;
  readonly sessionToken: string;
}>();
const signInPreviousSessions = e.Array.empty<e.Option.Option<Session>>();
const classifierBody = JSON.stringify({ status: "success", value: { status: "refused", reason: "No grant" } });
const declarations = new Map<string, ReadonlyArray<string>>();
const gitHostRequests: Array<{
  readonly organization: string;
  readonly sessionToken: string;
}> = [];
let maybeStalled = e.Option.none<e.Deferred.Deferred<boolean>>();
const layer = e.pipe(
  ExtensionDaemonImpl.Layer,
  e.Layer.provideMerge(ConvexLiveQueryImpl.mockLayer({})),
  e.Layer.provideMerge(
    CompletionCacheImpl.mockLayer({
      *publicIndex() {
        return { format: 1 as const, packages: [] };
      },
      *snapshot(request) {
        return {
          index: { format: 1 as const, packages: [] },
          organizations: ["acme"],
          workflows: e.Option.contains(e.Option.fromUndefinedOr(request.organization), "acme") ? [{ name: "release" }] : [],
        };
      },
      *sessionChanged() {},
    }),
  ),
  e.Layer.provideMerge(OrganizationKeyImpl.Layer),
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
      *openMachineSignInRequest({ maybePreviousSession }) {
        signInPreviousSessions.push(maybePreviousSession);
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
          return yield* new JiveServerUnreachable({
            call: "accounts:me",
            url: "https://api.jive.example",
            transportFailure: "TransportError",
          });
        return e.Option.some({
          username: "ada",
          sessionExpiresAt: 4_102_444_800_000,
        });
      },
      *listOrganizations({ sessionToken }) {
        server.requestedMemberships.push(sessionToken);
        if (!server.reachable)
          return yield* new JiveServerRefused({
            call: "organizations:list",
            reason: "Unavailable",
          });
        if (server.replaceSession) writeFileSync(paths.sessionFile, '{"sessionToken":"replacement","expiresAt":2}');
        return ["acme", "studio"];
      },
      *listMemberships({ sessionToken }) {
        server.requestedMemberships.push(sessionToken);
        if (server.replaceSession) writeFileSync(paths.sessionFile, '{"sessionToken":"replacement","expiresAt":2}');
        return { organizations: ["acme", "studio"], organizationTeams: [{ organization: "acme", teams: ["engineering"] }] };
      },
      *declaredGitHostOrganizations({ session, organization }) {
        gitHostRequests.push({
          organization,
          sessionToken: session.sessionToken,
        });
        if (organization === "studio" && e.Option.isSome(maybeStalled)) {
          yield* e.Deferred.succeed(maybeStalled.value, true);
          return yield* e.Effect.never;
        }
        if (organization === "studio" && server.studioUnreachable) {
          return yield* new JiveServerUnreachable({
            call: "connectors:discover",
            url: "https://private.example.invalid",
            transportFailure: "private transport detail",
          });
        }
        const maybeOwners = e.Option.fromUndefinedOr(declarations.get(organization));
        if (e.Option.isNone(maybeOwners))
          return yield* new JiveServerRefused({
            call: "Git host lookup",
            reason: "Private server detail",
          });
        return maybeOwners.value;
      },
      *proxyOrganizationWorkerFunction({ session, organization, kind, path, argsJson }) {
        classifierCalls.push({ organization, sessionToken: session.sessionToken, kind, path, argsJson });
        return { status: 200, bodyJson: classifierBody };
      },
      *createOrganizationPasskey() {
        return yield* new JiveServerRefused({
          call: "keys:createPasskey",
          reason: server.passkeyRefusal,
        });
      },
      *lookupOrganizationPasskey() {
        return yield* new JiveServerRefused({
          call: "keys:lookupPasskey",
          reason: server.passkeyRefusal,
        });
      },
      *proxyOrganizationWorkerHttp({ session, organization }) {
        workerHttpCalls.push({ organization, sessionToken: session.sessionToken });
        if (!server.reachable) {
          return yield* new JiveServerUnreachable({
            call: "/worker/files",
            url: "https://acme.convex.site",
            transportFailure: "TransportError",
          });
        }
        return { status: 403, maybeContentType: e.Option.none<string>(), bodyBase64: "" };
      },
      clearOrganizationDirectoryCache() {},
    }),
  ),
  e.Layer.provideMerge(platformWithHome(home)),
  e.Layer.provideMerge(BunServices.layer),
);
const encodeLine = e.Schema.encodeSync(e.Schema.fromJsonString(ResponseEnvelope));
/** The daemon's answers to `requests`, one after another, from the installed CLI unless specified otherwise. */
const answers = (...requests: ReadonlyArray<string>) => answersFor("jive", ...requests);
const answersFor = (peer: "jive" | "jive-ssh" | "skill-sync" | "other", ...requests: ReadonlyArray<string>) =>
  e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const daemon = yield* modules.extensionDaemon;
        const lines: Array<string> = [];
        for (const request of requests) {
          const line = `{"protocolVersion":1,"requestId":"1","request":${request}}`;
          lines.push(
            encodeLine(
              yield* daemon.answerLine({
                line,
                caller: { executableNames: ["zsh"] },
                isInstalled: (command) => command === peer,
              }),
            ),
          );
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
  Object.assign(server, {
    reachable: true,
    studioUnreachable: false,
    passkeyRefusal: "",
    replaceSession: false,
    requestedMemberships: [],
  });
  classifierCalls.length = 0;
  workerHttpCalls.length = 0;
  signInPreviousSessions.length = 0;
  gitHostRequests.length = 0;
  maybeStalled = e.Option.none();
  declarations.clear();
  declarations.set("acme", ["Acme-Labs", "ACME-LABS"]);
  declarations.set("studio", ["acme-labs-extra"]);
});

const userIdentity = '{"_tag":"WhoAmI","includeOrganizations":true}';
const logout = '{"_tag":"SignOutAndConfirm"}';

test("only the installed CLI receives private completion data, and no Tab request asks a server", async () => {
  const request = '{"_tag":"GetCompletions","organization":"acme"}';
  const publicOnly = answered('{"_tag":"Completions","snapshot":{"index":{"format":1,"packages":[]},"organizations":[]}}');
  expect(await answersFor("other", request)).toEqual([publicOnly]);
  expect(await answersFor("skill-sync", request)).toEqual([publicOnly]);
  expect(await answers(request)).toEqual([
    answered('{"_tag":"Completions","snapshot":{"index":{"format":1,"packages":[]},"organizations":["acme"],"workflows":[{"name":"release"}]}}'),
  ]);
  expect(server.requestedMemberships).toEqual([]);
});

describe("Skill Sync classifier requests", () => {
  const call = {
    organization: "acme",
    kind: "action",
    path: CONNECTORS_ON_ACTION,
    argsJson: JSON.stringify({ provider: "classifier", resource: "classifier", action: "classify", args: { text: "hello" } }),
  };
  const request = JSON.stringify({ _tag: "ProxyOrganizationWorkerFunction", ...call });

  test("the installed daemon gets the grant decision once without supplying or receiving a session", async () => {
    signIn();
    expect(await answersFor("skill-sync", request)).toEqual([
      answered(JSON.stringify({ _tag: "ProxiedWorkerFunction", status: 200, bodyJson: classifierBody })),
    ]);
    expect(classifierCalls).toEqual([{ ...call, sessionToken: "stored-session" }]);
  });

  test("another caller cannot use a signed-in user's session to classify", async () => {
    signIn();
    const refused = answered('{"_tag":"Refused","reason":"worker proxy requests are available only to the installed skill-sync daemon"}');
    expect(await answersFor("other", request)).toEqual([refused]);
    expect(await answers(request)).toEqual([refused]);
    expect(classifierCalls).toEqual([]);
  });

  test("the installed daemon cannot classify when signed out or signed in only as a pipeline", async () => {
    const refused = answered('{"_tag":"Refused","reason":"this machine is not signed in to Jive"}');
    expect(await answersFor("skill-sync", request)).toEqual([refused]);
    writeFileSync(paths.sessionFile, '{"sessionToken":"job","expiresAt":3,"pipeline":true}');
    expect(await answersFor("skill-sync", request)).toEqual([refused]);
    expect(classifierCalls).toEqual([]);
  });
});

describe("Git host organization", () => {
  const request = '{"_tag":"ResolveGitHostOrganization","owner":"acme-Labs"}';
  const unconfirmed = answered(
    '{"_tag":"Refused","reason":"Could not confirm the Git host organization. Check access to Jive and your organization servers and try again."}',
  );

  test("matches a whole owner without regard to case, counting each declaring Jive organization once", async () => {
    signIn();
    expect(await answers(request)).toEqual([answered('{"_tag":"GitHostOrganization","organization":"acme"}')]);
    expect(server.requestedMemberships).toEqual(["stored-session"]);
    expect(gitHostRequests).toHaveLength(2);
    for (const organization of ["acme", "studio"])
      expect(gitHostRequests).toContainEqual({
        organization,
        sessionToken: "stored-session",
      });
  });

  test("a matching Jive organization name alone does not declare a Git host owner", async () => {
    signIn();
    expect(await answers('{"_tag":"ResolveGitHostOrganization","owner":"acme"}')).toEqual([
      answered('{"_tag":"Refused","reason":"None of your Jive organizations declares this Git host owner."}'),
    ]);
  });

  test("two declaring organizations are ambiguous", async () => {
    signIn();
    declarations.set("studio", ["acme-labs"]);
    expect(await answers(request)).toEqual([answered('{"_tag":"Refused","reason":"More than one of your Jive organizations declares this Git host owner."}')]);
  });

  test("a directory failure or one missing organization answer prevents a match", async () => {
    signIn();
    server.reachable = false;
    expect(await answers(request)).toEqual([unconfirmed]);
    expect(gitHostRequests).toEqual([]);
    server.reachable = true;
    declarations.delete("studio");
    expect(await answers(request)).toEqual([
      answered('{"_tag":"Refused","reason":"Could not read Git host declarations for studio. Check access and the organization server version."}'),
    ]);
  });

  test("an unreachable server names the organization without its URL or transport detail", async () => {
    signIn();
    server.studioUnreachable = true;
    expect(await answers(request)).toEqual([
      answered('{"_tag":"Refused","reason":"Could not reach studio to check its Git host declarations. Check the connection and try again."}'),
    ]);
  });

  test("reports every organization that failed without disclosing server details", async () => {
    signIn();
    declarations.clear();
    const reply = e.Option.getOrThrow(e.Array.head(await answers(request)));
    expect(reply).toContain("Could not read Git host declarations for acme.");
    expect(reply).toContain("Could not read Git host declarations for studio.");
    expect(reply).not.toContain("Private server detail");
  });

  test("a session change also discards the previous session's organization diagnostics", async () => {
    signIn();
    server.replaceSession = true;
    declarations.delete("studio");
    expect(await answers(request)).toEqual([answered('{"_tag":"Refused","reason":"The signed-in session changed during the Git host lookup. Try again."}')]);
  });

  test("an organization that never answers cannot hold the request open", async () => {
    signIn();
    const reply = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const daemon = yield* modules.extensionDaemon;
          const stalled = yield* e.Deferred.make<boolean>();
          maybeStalled = e.Option.some(stalled);
          const line = `{"protocolVersion":1,"requestId":"1","request":${request}}`;
          const pending = yield* e.Effect.forkChild(
            e.Effect.gen(() =>
              daemon.answerLine({
                line,
                caller: { executableNames: ["jive"] },
                isInstalled: (command) => command === "jive",
              }),
            ),
          );
          yield* e.Deferred.await(stalled);
          yield* TestClock.adjust(e.Duration.seconds(11));
          return yield* e.Fiber.join(pending);
        }),
        e.Effect.provide(layer),
        e.Effect.provide(TestClock.layer()),
      ),
    );
    expect(encodeLine(reply)).toBe(answered('{"_tag":"Refused","reason":"Git host lookup timed out waiting for studio. Try again."}'));
  });

  test("only the installed CLI can ask, and a pipeline session cannot substitute for a user", async () => {
    signIn();
    for (const peer of ["other", "skill-sync", "jive-ssh"] as const) {
      expect(await answersFor(peer, request)).toEqual([
        answered('{"_tag":"Refused","reason":"Only the jive installed beside jive-daemon can resolve a Git host organization."}'),
      ]);
    }
    writeFileSync(paths.sessionFile, '{"sessionToken":"job","expiresAt":3,"pipeline":true}');
    expect(await answers(request)).toEqual([answered('{"_tag":"Refused","reason":"Run `jive user login` to resolve a Git host organization."}')]);
    expect(server.requestedMemberships).toEqual([]);
    expect(gitHostRequests).toEqual([]);
  });

  test("a session change discards the declaration", async () => {
    signIn();
    server.replaceSession = true;
    expect(await answers(request)).toEqual([answered('{"_tag":"Refused","reason":"The signed-in session changed during the Git host lookup. Try again."}')]);
  });
});

test("only installed user whoami gets memberships, and only for the session the server confirmed", async () => {
  signIn();
  const replies = await answers('{"_tag":"WhoAmI"}', userIdentity);
  expect(e.Option.getOrThrow(e.Array.get(replies, 0))).not.toContain("organizations");
  expect(e.Option.getOrThrow(e.Array.get(replies, 1))).toContain('"organizations":["acme","studio"]');
  expect(e.Option.getOrThrow(e.Array.get(replies, 1))).toContain('"organizationTeams":[{"organization":"acme","teams":["engineering"]}]');
  expect(e.Option.getOrThrow(e.Array.head(await answersFor("other", userIdentity)))).not.toContain("organization");
  server.reachable = false;
  expect(e.Option.getOrThrow(e.Array.head(await answers(userIdentity)))).not.toContain("organizations");
  expect(server.requestedMemberships).toEqual(["stored-session"]);
});

test("membership replies from an earlier session are discarded", async () => {
  signIn();
  server.replaceSession = true;
  expect(e.Option.getOrThrow(e.Array.head(await answers(userIdentity)))).not.toContain("organization");
  expect(server.requestedMemberships).toEqual(["stored-session"]);
});

test("the installed CLI can confirm logout only after the personal session and public keys are gone", async () => {
  signIn();
  mkdirSync(paths.organizationPublicKeyDirectory, { recursive: true });
  const organizationKey = path.join(paths.organizationPublicKeyDirectory, "acme.pub");
  const other = path.join(paths.organizationPublicKeyDirectory, "notes.txt");
  for (const file of [paths.obsoletePublicKeyFile, organizationKey, other]) writeFileSync(file, "cached");
  expect(e.Option.getOrThrow(e.Array.head(await answersFor("other", logout)))).toContain('"Refused"');
  expect(existsSync(paths.sessionFile)).toBe(true);
  expect(await answersFor("other", '{"_tag":"SignOut"}')).toEqual([answered('{"_tag":"SignedOut"}')]);
  signIn();
  expect(await answers('{"_tag":"SignOut"}')).toEqual([answered('{"_tag":"SignedOut"}')]);
  expect(existsSync(paths.sessionFile)).toBe(false);
  expect(existsSync(paths.obsoletePublicKeyFile)).toBe(true);
  expect(existsSync(organizationKey)).toBe(true);
  signIn();
  const done = answered('{"_tag":"SessionRemoved","sshKeyCacheCleared":true}');
  expect(await answers(logout, logout)).toEqual([done, done]);
  for (const file of [paths.sessionFile, paths.obsoletePublicKeyFile, organizationKey]) expect(existsSync(file)).toBe(false);
  expect(existsSync(other)).toBe(true);
});

test("an unsafe SSH cache cannot produce a successful logout or remove keys elsewhere", async () => {
  signIn();
  const outside = path.join(home, "other-keys");
  const other = path.join(outside, "acme.pub");
  mkdirSync(outside, { recursive: true });
  writeFileSync(other, "unrelated");
  mkdirSync(path.dirname(paths.organizationPublicKeyDirectory), {
    recursive: true,
  });
  rmSync(paths.organizationPublicKeyDirectory, {
    recursive: true,
    force: true,
  });
  symlinkSync(outside, paths.organizationPublicKeyDirectory, "dir");
  try {
    expect(e.Option.getOrThrow(e.Array.head(await answers(logout)))).toContain('"Failed"');
    expect(existsSync(paths.sessionFile)).toBe(false);
    expect(existsSync(other)).toBe(true);
  } finally {
    rmSync(paths.organizationPublicKeyDirectory);
  }
});

test("the installed worker can tell a server refusal from a transport failure", async () => {
  signIn();
  const request = JSON.stringify({
    _tag: "ProxyOrganizationWorkerHttp",
    organization: "acme",
    method: "GET",
    pathAndQuery: "/worker/files?ref=private-file",
  });
  const forbidden = answered('{"_tag":"ProxiedWorkerHttp","status":403,"bodyBase64":""}');
  expect(await answersFor("skill-sync", request)).toEqual([forbidden]);
  server.reachable = false;
  const unreachable = answered('{"_tag":"Refused","reason":"could not reach https://acme.convex.site: TransportError"}');
  expect(await answersFor("skill-sync", request)).toEqual([unreachable]);
});

describe("signed out", () => {
  const signedOut = "this machine is not signed in to Jive";
  const loginFirst = `${signedOut}; run \`jive user login\` first`;
  test("the CLI cannot proxy worker calls and a signed-out skill-sync daemon is refused", async () => {
    const fnRequest = '{"_tag":"ProxyOrganizationWorkerFunction","organization":"jive-sh","kind":"query","path":"workers:budgets","argsJson":"{}"}';
    expect(await answers(fnRequest)).toEqual([
      answered('{"_tag":"Refused","reason":"worker proxy requests are available only to the installed skill-sync daemon"}'),
    ]);
    expect(await answersFor("skill-sync", fnRequest)).toEqual([answered('{"_tag":"Refused","reason":"this machine is not signed in to Jive"}')]);
    const httpRequest = '{"_tag":"ProxyOrganizationWorkerHttp","organization":"jive-sh","method":"GET","pathAndQuery":"/worker/files?run=r1&ref=f1"}';
    expect(await answers(httpRequest)).toEqual([
      answered('{"_tag":"Refused","reason":"worker proxy requests are available only to the installed skill-sync daemon"}'),
    ]);
    expect(await answersFor("skill-sync", httpRequest)).toEqual([answered('{"_tag":"Refused","reason":"this machine is not signed in to Jive"}')]);
  });
  const refusals: ReadonlyArray<{
    readonly request: string;
    readonly response: string;
  }> = [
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
    {
      request: '{"_tag":"GetNpmConnectionReadiness"}',
      response: `{"_tag":"NotReady","reason":"${signedOut}"}`,
    },
    {
      request: '{"_tag":"ListConnectable","system":"github"}',
      response: '{"_tag":"Connectables","organizations":[]}',
    },
    {
      request: `{"_tag":"ConnectSystem","system":"github","oneTimeCode":{"code":"c","codeVerifier":"${"v".repeat(43)}","redirectUri":"http://127.0.0.1:51739/callback"}}`,
      response: `{"_tag":"SystemNotConnected","reason":"${signedOut}"}`,
    },
    {
      request: '{"_tag":"GetOrganizationSshPublicKey","organization":"acme"}',
      response: `{"_tag":"Refused","reason":"${loginFirst}"}`,
    },
    {
      request: '{"_tag":"ResolveGitHostOrganization","owner":"acme"}',
      response: '{"_tag":"Refused","reason":"Run `jive user login` to resolve a Git host organization."}',
    },
    {
      request: securityKey("create"),
      response: `{"_tag":"SecurityKeyRefused","reason":"${signedOut}"}`,
    },
    {
      request: securityKey("get"),
      response: `{"_tag":"SecurityKeyRefused","reason":"${signedOut}"}`,
    },
  ];
  test.each(refusals)("$request", async ({ request, response }) => {
    expect(await answers(request)).toEqual([answered(response)]);
  });

  test("with a live legacy pipeline session on a shared home, personal requests never send the job token and preserve the job file", async () => {
    const liveJob = JSON.stringify({ sessionToken: "job-live-token", expiresAt: Date.now() + 60_000, pipeline: true, fromALaterJive: true }) + "\n";
    writeFileSync(paths.sessionFile, liveJob, { mode: 0o600 });

    for (const { request, response } of refusals) {
      expect(await answers(request)).toEqual([answered(response)]);
    }

    const workerRefused = answered(`{"_tag":"Refused","reason":"${signedOut}"}`);
    for (const workerRequest of [
      '{"_tag":"ProxyOrganizationWorkerFunction","organization":"jive-sh","kind":"query","path":"workers:budgets","argsJson":"{}"}',
      JSON.stringify({ _tag: "ProxyOrganizationWorkerFunction", organization: "acme", kind: "action", path: CONNECTORS_ON_ACTION, argsJson: "{}" }),
      '{"_tag":"ProxyOrganizationWorkerHttp","organization":"jive-sh","method":"GET","pathAndQuery":"/worker/files?run=r1&ref=f1"}',
      '{"_tag":"AwaitOrganizationWorkerQuery","organization":"jive-sh","path":"workers:waiting","argsJson":"{}","waitSeconds":5}',
    ]) {
      expect(await answersFor("skill-sync", workerRequest)).toEqual([workerRefused]);
    }

    expect(await answers('{"_tag":"GetSession"}', '{"_tag":"WhoAmI"}', userIdentity)).toEqual([
      answered('{"_tag":"SignedOut"}'),
      answered('{"_tag":"SignedOut"}'),
      answered('{"_tag":"SignedOut"}'),
    ]);

    const [started = "", signedOutReply = "", confirmedLogout = ""] = await answers('{"_tag":"StartSignIn"}', '{"_tag":"SignOut"}', logout);
    expect(started).toContain('"_tag":"SigningIn"');
    expect(signedOutReply).toBe(answered('{"_tag":"SignedOut"}'));
    expect(confirmedLogout).toBe(answered('{"_tag":"SessionRemoved","sshKeyCacheCleared":true}'));

    expect(signInPreviousSessions).toEqual([e.Option.none()]);
    expect(classifierCalls).toEqual([]);
    expect(workerHttpCalls).toEqual([]);
    expect(gitHostRequests).toEqual([]);
    expect(server.requestedMemberships).toEqual([]);
    expect(readFileSync(paths.sessionFile, "utf8")).toBe(liveJob);
  });

  test("with an expired legacy pipeline session, starting sign-in omits previousSessionToken and preserves the job file", async () => {
    const expiredJob = JSON.stringify({ sessionToken: "job-expired-token", expiresAt: 1, pipeline: true }) + "\n";
    writeFileSync(paths.sessionFile, expiredJob, { mode: 0o600 });
    const [started = "", signedOutReply = ""] = await answers('{"_tag":"StartSignIn"}', '{"_tag":"SignOut"}');
    expect(started).toContain('"_tag":"SigningIn"');
    expect(signedOutReply).toBe(answered('{"_tag":"SignedOut"}'));
    expect(signInPreviousSessions).toEqual([e.Option.none()]);
    expect(readFileSync(paths.sessionFile, "utf8")).toBe(expiredJob);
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
