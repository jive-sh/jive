import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import type { EffectGen } from "effective-modules";
import { BunServices } from "@effect/platform-bun";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { platformWithHome } from "@/test-platform";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, ProvisionAnswer, SignInClaim, SystemConnection, type NamedPipeline, type NewOrganization, type OpenedSignInRequest, type Session, type SignInCaller } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { bytesToBase64, bytesToBase64Url, readBase64 } from "@/modules/security-key/bytes";
import { buildCeremony } from "@/modules/security-key/webauthn";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { PackageNotCreatable } from "@/modules/create-cache/interface";
import type { CreatablePackage } from "@/modules/create-cache/schema";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { peerIsInstalledJive } from "@/modules/caller-chain/peer-program";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { OrganizationRepositoryRequest } from "@/modules/organizations/repository";
import type { WorkflowRead } from "@/modules/organizations/workflow-read";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { ExtensionDaemonImpl } from "./impl";
import { extensionIdOf } from "./native-messaging/extension-id";
import { encodeFrame, FrameReader } from "./native-messaging/framing";
import { EXTENSION_PUBLIC_KEY, NATIVE_HOST_NAME, PROTOCOL_VERSION, RequestEnvelope, type DaemonRequest, type NpmCredential } from "./protocol";
import { runExtensionDaemon } from "./run";

/**
 * The extension daemon and the native host the way Chrome uses them: the daemon runs here, with a fake server in place
 * of `@jive-sh/server` and a recording npm credential poster, and registers the native host in a test manifest
 * directory; each test starts the native host from that manifest as its own process and speaks Chrome's framing to it.
 * HOME is a scratch directory (short, since a unix socket path must stay under 104 bytes), so the session file and
 * the socket are the test's own, and nothing touches a real browser profile or the server.
 */

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jxd-")));
const paths = jiveHomePaths(scratch);
const manifestDir = path.join(scratch, "chrome", "NativeMessagingHosts");
const ORIGIN = `chrome-extension://${extensionIdOf(EXTENSION_PUBLIC_KEY)}/`;

/** What the fake server and poster saw, and what the test lets them do. */
const server = {
  opened: [] as Array<OpenedSignInRequest>,
  /** What each opened request named: the machine and the programs, and the signature over the open message. */
  openedFor: [] as Array<{ readonly machine: MachineDescription; readonly callers: ReadonlyArray<SignInCaller>; readonly signedAt: number; readonly signature: string }>,
  /** Programs that joined a request already waiting, by request. */
  joined: [] as Array<{ readonly requestId: string; readonly caller: SignInCaller }>,
  /** The machine signature each claim carried. */
  claimSignatures: [] as Array<{ readonly requestId: string; readonly signature: string }>,
  approved: new Set<string>(),
  issuedTokens: [] as Array<string>,
  refuseToOpen: false,
  /** How long opening a request takes, so two sign-ins can overlap. */
  openDelayMs: 0,
  /** What `provision` was asked, and what it answers next. */
  provisioned: [] as Array<{ readonly sessionToken: string; readonly kind: string; readonly instance: unknown; readonly maybePipeline: e.Option.Option<NamedPipeline> }>,
  provisionAnswer: ProvisionAnswer.Ready({ instanceId: "org", outputs: { deployKey: "prod:secret|key" } }) as ProvisionAnswer,
  /** The organizations it was asked to create, and why it refuses the next, when it does. */
  organizationsAsked: [] as Array<NewOrganization & { readonly sessionToken: string }>,
  repositoriesAsked: [] as Array<OrganizationRepositoryRequest & { readonly sessionToken: string }>,
  organizationRefusal: undefined as string | undefined,
  posted: [] as Array<{ readonly sessionToken: string; readonly credential: NpmCredential }>,
  /** What `connectSystem` was asked, and what it answers next. */
  connected: [] as Array<{ readonly sessionToken: string; readonly oneTimeCode: unknown }>,
  connection: SystemConnection.Connected({ account: "octocat", maybePreviousNotEnded: e.Option.none() }) as SystemConnection,
  /** Sessions the server honours besides the ones it issued here, such as one `jive login` stored. */
  honoured: new Set<string>(),
  /** When the server says every live session now ends: each use has moved it past what the session file holds. */
  sessionEndsAt: Date.now() + 24 * 3_600_000,
  /** Bytes `signWithSigningPasskey` was asked to sign, in order. */
  signed: [] as Array<Uint8Array>,
  /** Whether the server answers at all, or the network fails as it does offline. */
  reachable: true,
  explicitRenewals: [] as string[],
};

/** Whether the daemon takes whoever connects for the installed jive; undefined to decide as it does for real. */
const peer: { isJive: boolean | undefined } = { isJive: true };

const CREDENTIAL_ID = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
let signingKey: CryptoKey | undefined;
let verifyingKey: CryptoKey | undefined;
let signingSpki = "";

const whoamiSessions = {
  multiple: "fixture-whoami-memberships",
  empty: "fixture-no-organizations",
  timedOut: "fixture-stalled-directory",
  refused: "fixture-memberships-refused",
  revoked: "fixture-revoked-after-renewal",
  unreachable: "fixture-unreachable-directory",
  replaced: "fixture-account-changing",
  replacement: "fixture-new-account",
};
const accountChecks: boolean[] = [];
const organizationReads: Array<string> = [];
const connectorReads: Array<string> = [];
const connectorOperations: string[] = [];
const workflowReads: Array<WorkflowRead> = [];
const release = {
  version: "v1", budgets: { agents: 1, cpu: 2 },
  graph: { name: "release", steps: [], lines: [], events: [], endStates: [] },
};
const activity = { lines: [], steps: [{ step: "review", tasks: 1 }], ends: [] };
const releaseTask = { workflow: "release", id: "t1", fields: { name: "package" }, files: [], places: [], stepRuns: [] };
const notes = [{ step: "review", at: 5, note: "approved" }];
const pausedReads = new Map<string, { readonly started: PromiseWithResolvers<void>; readonly resume: PromiseWithResolvers<void> }>();

function* beginMemberRead(session: Session) {
  expect(session.sessionToken === storedSessionToken()).toBe(true);
  const pause = pausedReads.get(session.sessionToken);
  if (pause) {
    pause.started.resolve();
    yield* e.Effect.promise(() => pause.resume.promise);
  }
}

const fakeServer = JiveServerImpl.mockLayer({
  *memberOrganizations(session: Session) {
    yield* beginMemberRead(session);
    organizationReads.push("memberships");
    if (session.sessionToken === whoamiSessions.empty) return [];
    if (session.sessionToken === whoamiSessions.timedOut) return yield* e.Effect.never;
    if (session.sessionToken === whoamiSessions.unreachable) {
      return yield* new JiveServerUnreachable({ call: "organizations:list", url: "https://api.jive.example", transportFailure: "TransportError" });
    }
    if (session.sessionToken === whoamiSessions.revoked) server.honoured.delete(session.sessionToken);
    if (session.sessionToken === whoamiSessions.refused || session.sessionToken === whoamiSessions.revoked) {
      return yield* new JiveServerRefused({ call: "organizations:list", reason: "Private directory failure" });
    }
    if (session.sessionToken === whoamiSessions.replaced) {
      // A different account signs in after the server has received the original membership query.
      yield* saveSession({ sessionToken: whoamiSessions.replacement, expiresAt: server.sessionEndsAt });
    }
    if (session.sessionToken === whoamiSessions.replacement) return [{ name: "other", codeRepositories: [] }];
    return [
      { name: "studio", codeRepositories: [{ owner: "team", name: "site" }] },
      ...(session.sessionToken === whoamiSessions.multiple ? [{ name: "studio", codeRepositories: [] }] : []),
      { name: "dance", codeRepositories: [] },
    ];
  },
  *operate({ session, operation }) {
    yield* beginMemberRead(session);
    connectorOperations.push(operation._tag);
    // This older deployment provides the member list query but no management actions.
    return yield* e.Effect.fail("unsupported" as const);
  },
  *listConnectors({ session, name }) {
    yield* beginMemberRead(session);
    connectorReads.push(name);
    if (name === "studio") return ["github", "taskBoardJira"];
    if (name === "dance") return [];
    return yield* new JiveServerRefused({ call: "organizations:list", reason: "No access to this organization" });
  },
  *listWorkflows({ session, name }: { readonly session: Session; readonly name: string }) {
    yield* beginMemberRead(session);
    organizationReads.push(name);
    if (name !== "studio") return yield* new JiveServerRefused({ call: "organizations:list", reason: "No access to this organization" });
    return ["release", "review"];
  },
  *readWorkflow({ session, read }) {
    yield* beginMemberRead(session);
    workflowReads.push(read);
    if (read.name === "studio" && read.workflow === "list" && read._tag === "Counts") return { _tag: read._tag, value: activity };
    if (read.name !== "studio" || read.workflow !== "release" || ("task" in read && read.task !== "t1")) {
      return yield* new JiveServerRefused({ call: "workflowView:task", reason: "This workflow read was denied" });
    }
    switch (read._tag) {
      case "Workflow": return { _tag: read._tag, value: release };
      case "Counts": return { _tag: read._tag, value: activity };
      case "Tasks": return { _tag: read._tag, value: ["t1", "t2"] };
      case "Task": return { _tag: read._tag, value: releaseTask };
      case "Notes": return { _tag: read._tag, value: notes };
    }
  },
  *workerToken(input) {
    if (input.session.sessionToken !== storedSessionToken() || !(yield* input.sign("fixture organization proof"))) throw new Error("fixture did not receive a machine-signed request");
    return { deployment: "https://fixture.convex.cloud", token: "fixture.worker.token", expiresAt: Date.now() + 180_000 };
  },
  *openMachineSignInRequest(input: { readonly machine: MachineDescription; readonly callers: ReadonlyArray<SignInCaller>; readonly signedAt: number; readonly signature: string }) {
    if (server.refuseToOpen) return yield* new JiveServerRefused({ call: "POST /sign-in-requests", reason: "the test's server refused" });
    server.openedFor.push({ machine: input.machine, callers: input.callers, signedAt: input.signedAt, signature: input.signature });
    yield* e.Effect.sleep(server.openDelayMs);
    const requestId = `request-${server.opened.length + 1}`;
    const request: OpenedSignInRequest = {
      requestId,
      claimSecret: `claim-secret-${requestId}`,
      loginUrl: `https://jive.sh/login?request=${requestId}`,
      approvalDevices: 0,
      expiresAt: Date.now() + 10 * 60_000,
    };
    server.opened.push(request);
    return request;
  },
  *addSignInCaller({ request, caller }: { readonly request: OpenedSignInRequest; readonly caller: SignInCaller }) {
    server.joined.push({ requestId: request.requestId, caller });
    return true;
  },
  *claimSignInRequest({ request, signature }: { readonly request: OpenedSignInRequest; readonly signature: string }) {
    server.claimSignatures.push({ requestId: request.requestId, signature });
    if (!server.approved.has(request.requestId)) return SignInClaim.Pending();
    server.approved.delete(request.requestId);
    const sessionToken = `jive_session_${request.requestId}`;
    server.issuedTokens.push(sessionToken);
    return SignInClaim.Approved({ session: { sessionToken, expiresAt: Date.now() + 12 * 3_600_000 } });
  },
  *accountOf(session: Session, input?: { readonly renew?: boolean }) {
    accountChecks.push(input?.renew === true);
    if (input?.renew === true) server.explicitRenewals.push(session.sessionToken);
    if (!server.reachable) return yield* new JiveServerUnreachable({ call: "accounts:me", url: "https://api.jive.example", transportFailure: "TransportError" });
    const live = server.issuedTokens.includes(session.sessionToken) || server.honoured.has(session.sessionToken);
    const username = session.sessionToken === whoamiSessions.replacement ? "another" : "tester";
    return live ? e.Option.some({ username, sessionExpiresAt: server.sessionEndsAt }) : e.Option.none();
  },
  *provision({ session, kind, instance, maybePipeline }: { readonly session: Session; readonly kind: string; readonly instance: unknown; readonly maybePipeline: e.Option.Option<NamedPipeline> }) {
    if (!server.reachable) return yield* new JiveServerUnreachable({ call: "provision", url: "https://api.jive.example", transportFailure: "TransportError" });
    server.provisioned.push({ sessionToken: session.sessionToken, kind, instance, maybePipeline });
    return server.provisionAnswer;
  },
  *connectable() {
    return ["acme", "acme-labs"];
  },
  *connectSystem({ session, oneTimeCode }: { readonly session: Session; readonly oneTimeCode: unknown }) {
    if (!server.reachable) return yield* new JiveServerUnreachable({ call: "connections:connect", url: "https://api.jive.example", transportFailure: "TransportError" });
    server.connected.push({ sessionToken: session.sessionToken, oneTimeCode });
    return server.connection;
  },
  *createOrganization({ session, name, convexServer }: NewOrganization & { readonly session: Session }) {
    if (!server.reachable) return yield* new JiveServerUnreachable({ call: "organizations:create", url: "https://api.jive.example", transportFailure: "TransportError" });
    server.organizationsAsked.push({ sessionToken: session.sessionToken, name, convexServer });
    if (server.organizationRefusal !== undefined) return yield* new JiveServerRefused({ call: "organizations:create", reason: server.organizationRefusal });
    return { url: convexServer.hosting === "managed" ? "https://acme.convex.example" : convexServer.url };
  },
  *chooseOrganizationRepository({ session, ...request }: OrganizationRepositoryRequest & { readonly session: Session }) {
    server.repositoriesAsked.push({ ...request, sessionToken: session.sessionToken });
    return { status: "recorded" as const, repository: request.repository };
  },
  *ensureSigningPasskey() {
    return { credentialId: bytesToBase64Url(CREDENTIAL_ID), publicKeySpki: signingSpki };
  },
  *signWithSigningPasskey(input: { readonly challenge: Uint8Array }) {
    const key = signingKey;
    if (key === undefined) return yield* new JiveServerRefused({ call: "signingPasskey:sign", reason: "the test key was not generated" });
    const challenge = Uint8Array.from(input.challenge);
    server.signed.push(challenge);
    const signature = yield* e.Effect.tryPromise({
      try: () => crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, challenge),
      catch: () => new JiveServerRefused({ call: "signingPasskey:sign", reason: "the test key could not sign" }),
    });
    return new Uint8Array(signature);
  },
});

const recordingPoster = NpmCredentialPosterNotDecidedImpl.mockLayer({
  *unavailableBecause() { return e.Option.none(); },
  *postNpmCredential({ session, credential }: { session: Session; credential: NpmCredential }) {
    server.posted.push({ sessionToken: session.sessionToken, credential });
  },
});

/** A create cache holding one package `jive create` can use; any other name is none it can. */
const licensed: CreatablePackage = {
  name: "jive-abstract-licensed",
  version: "1.1.0",
  inputs: [{ name: "packageName", input: { _tag: "FreeText" } }, { name: "license", input: { _tag: "Choice", options: ["MIT", "ISC"] } }],
  hasCreateCode: true,
};
const heldCreateCache = WatchedCreateCacheImpl.mockLayer({
  *listPackages() { return [{ name: licensed.name, version: licensed.version }]; },
  *getPackage({ name }: { readonly name: string }) {
    if (name !== licensed.name) return yield* new PackageNotCreatable({ name, reason: `npm has no package named ${name}` });
    return licensed;
  },
});

type Poster = typeof recordingPoster | typeof NpmCredentialPosterNotDecidedImpl.Layer;
const daemonWithServer = ({ poster, serverLayer }: { readonly poster: Poster; readonly serverLayer: typeof fakeServer }) => e.pipe(
  ExtensionDaemonImpl.Layer,
  e.Layer.provideMerge(heldCreateCache),
  e.Layer.provideMerge(poster),
  e.Layer.provideMerge(MachineSignInImpl.Layer),
  e.Layer.provideMerge(MachineIdentityImpl.Layer),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(serverLayer),
  // Bun reads HOME once at startup, so the scratch home reaches the modules through the platform they ask.
  e.Layer.provideMerge(platformWithHome(scratch)),
  e.Layer.provideMerge(BunServices.layer),
);
const daemonLayer = (poster: Poster) => daemonWithServer({ poster, serverLayer: fakeServer });

/** Starts the daemon in this process; the returned function stops it, as a restart or a stopped daemon would. */
async function startDaemon(options: Pick<Parameters<typeof runExtensionDaemon>[0], "isInstalledJive"> = { isInstalledJive: (fd) => peer.isJive ?? peerIsInstalledJive(fd) }): Promise<() => Promise<void>> {
  const scope = await e.Effect.runPromise(e.Scope.make());
  await e.Effect.runPromise(e.pipe(
    // This test process stands in for the installed jive, unless a test says otherwise.
    runExtensionDaemon({ paths, manifestDirs: [manifestDir], ...options }),
    e.Scope.provide(scope),
    e.Effect.provide(daemonLayer(recordingPoster)),
  ));
  return () => e.Effect.runPromise(e.Scope.close(scope, e.Exit.void));
}

interface NativeHost {
  request(request: DaemonRequest, protocolVersion?: number): Promise<any>;
  /** Messages that arrived without a matching request, such as `DaemonUnreachable`. */
  readonly unsolicited: ReadonlyArray<any>;
  readonly exited: Promise<number>;
  close(): void;
}

/** Starts the native host exactly as Chrome does: its manifest's executable, the extension's origin as the argument, framed JSON on stdio. */
function startNativeHost(): NativeHost {
  const manifest = JSON.parse(readFileSync(path.join(manifestDir, `${NATIVE_HOST_NAME}.json`), "utf8"));
  const child = Bun.spawn([manifest.path, ORIGIN], { env: { ...process.env, HOME: scratch }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const waiting = new Map<string, (response: any) => void>();
  const unsolicited: Array<any> = [];
  const frames = new FrameReader();
  void (async () => {
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      for (const json of frames.push(chunk)) {
        const message = JSON.parse(json);
        const resolve = message.requestId === undefined ? undefined : waiting.get(message.requestId);
        if (resolve === undefined) unsolicited.push(message);
        else {
          waiting.delete(message.requestId);
          resolve(message.response);
        }
      }
    }
  })();
  let next = 0;
  return {
    request: (request, protocolVersion = PROTOCOL_VERSION) => new Promise((resolve) => {
      next += 1;
      const requestId = `r${next}`;
      waiting.set(requestId, resolve);
      child.stdin.write(encodeFrame(JSON.stringify({ protocolVersion, requestId, request })));
      child.stdin.flush();
    }),
    unsolicited,
    exited: child.exited,
    close: () => { child.stdin.end(); },
  };
}

/** One request sent on the daemon's socket itself, as a program on this machine sends what the native host doesn't relay. */
const onSocket = (request: DaemonRequest) => new Promise<any>((resolve, reject) => {
  const socket = createConnection(paths.daemonSocket);
  let received = "";
  socket.setEncoding("utf8");
  socket.on("error", reject);
  socket.on("connect", () => socket.write(`${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "s", request })}\n`));
  socket.on("data", (chunk: string) => {
    received += chunk;
    if (!received.includes("\n")) return;
    socket.destroy();
    resolve(JSON.parse(received).response);
  });
});

async function waitFor<A>(input: { readonly probe: () => Promise<A | undefined>; readonly what: string }): Promise<A> {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const value = await input.probe();
    if (value !== undefined) return value;
    await Bun.sleep(200);
  }
  throw new Error(`timed out waiting for ${input.what}`);
}

/** A program that signs in through the daemon's socket the way `jive login` does. */
const SIGN_IN_FIXTURE = path.join(import.meta.dir, "sign-in-through-daemon.fixture.ts");

/** The caller a request answered in this process names: there is no socket peer to read. */
const TEST_CALLER: SignInCaller = { programs: ["extension-daemon.test"] };

const storedSessionToken = () => JSON.parse(readFileSync(paths.sessionFile, "utf8")).sessionToken as string;

/** These fixtures simulate fresh logins, including after logout, through the same generation change as the daemon. */
function saveSession(session: Session): e.Effect.Effect<void> {
  return e.pipe(
    e.Effect.gen(function* () { yield* (yield* modules.session).adopt(session); }),
    e.Effect.provide(daemonLayer(recordingPoster)),
    e.Effect.orDie,
  );
}

let stopDaemon: () => Promise<void>;
let host: NativeHost;

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  signingKey = pair.privateKey;
  verifyingKey = pair.publicKey;
  signingSpki = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  mkdirSync(path.dirname(manifestDir), { recursive: true });
  stopDaemon = await startDaemon();
  host = startNativeHost();
});

afterAll(async () => {
  host.close();
  await stopDaemon();
  rmSync(scratch, { recursive: true, force: true });
});

describe("registration with Chrome", () => {
  test("writes a host manifest that lets only the Jive extension start the native host", () => {
    const manifest = JSON.parse(readFileSync(path.join(manifestDir, `${NATIVE_HOST_NAME}.json`), "utf8"));
    expect(manifest).toMatchObject({ name: NATIVE_HOST_NAME, type: "stdio", allowed_origins: [ORIGIN] });
    expect(statSync(manifest.path).mode & 0o111).not.toBe(0);
  });

  test("keeps the socket owner-only", () => {
    expect(statSync(paths.daemonSocket).mode & 0o777).toBe(0o600);
  });
});

describe("signing in", () => {
  test("starts signed out", async () => {
    expect(await host.request({ _tag: "GetSession" })).toEqual({ _tag: "SignedOut" });
  });

  test("a sign-in request the server won't open is answered with why", async () => {
    server.refuseToOpen = true;
    const response = await host.request({ _tag: "StartSignIn" });
    server.refuseToOpen = false;
    expect(response).toMatchObject({ _tag: "SignInFailed", reason: expect.stringContaining("the test's server refused") });
    expect(await host.request({ _tag: "GetSession" })).toEqual({ _tag: "SignedOut" });
  });

  test("opens a sign-in request signed with this machine's key, naming the program that asked, and answers with its page, never its secret", async () => {
    const response = await host.request({ _tag: "StartSignIn" });
    const opened = server.opened.at(-1)!;
    expect(response).toEqual({ _tag: "SigningIn", loginUrl: opened.loginUrl, expiresAt: new Date(opened.expiresAt).toISOString(), approvalDevices: 0 });
    const openedFor = server.openedFor.at(-1)!;
    // The native host relays the extension, so it is the program on the socket's other end.
    expect(openedFor.callers).toHaveLength(1);
    expect(openedFor.callers[0]!.programs.at(-1)).toContain("jive-native-host");
    expect(openedFor.machine.keyStorage).toBe("file");
    const stored = JSON.parse(readFileSync(paths.machineKeyFile, "utf8"));
    expect(stored.publicKey).toBe(openedFor.machine.publicKey);
    expect(statSync(paths.machineKeyFile).mode & 0o777).toBe(0o600);
    const publicKey = await crypto.subtle.importKey("raw", Buffer.from(openedFor.machine.publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const verifies = (signature: string, message: string) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(message));
    expect(await verifies(openedFor.signature, `jive-sign-in-open\n${openedFor.machine.publicKey}\n${openedFor.signedAt}`)).toBe(true);
    const claim = await waitFor({ probe: async () => server.claimSignatures.find(({ requestId }) => requestId === opened.requestId), what: "the daemon's first claim" });
    expect(await verifies(claim.signature, `jive-sign-in-claim\n${opened.requestId}`)).toBe(true);
    expect(JSON.stringify(response).includes(opened.claimSecret)).toBe(false);
    expect(await host.request({ _tag: "GetSession" })).toMatchObject({ _tag: "SigningIn", loginUrl: opened.loginUrl });
  });

  test("a sign-in started while one waits joins it: the same page, no second request, and the program is added to it", async () => {
    const other = startNativeHost();
    const openedBefore = server.opened.length;
    const [first, second] = await Promise.all([host.request({ _tag: "StartSignIn" }), other.request({ _tag: "StartSignIn" })]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({ _tag: "SigningIn", loginUrl: server.opened.at(-1)!.loginUrl });
    expect(server.opened.length).toBe(openedBefore);
    expect(server.joined.filter(({ requestId }) => requestId === server.opened.at(-1)!.requestId)).toHaveLength(2);
    expect(await other.request({ _tag: "GetSession" })).toEqual(await host.request({ _tag: "GetSession" }));
    other.close();
  });

  test("stores the session in jive's own session file once the person approves, owner-only", { timeout: 30_000 }, async () => {
    server.approved.add(server.opened.at(-1)!.requestId);
    const signedIn = await waitFor({
      probe: async () => {
        const response = await host.request({ _tag: "GetSession" });
        return response._tag === "SignedIn" ? response : undefined;
      },
      what: "the daemon to claim the session",
    });
    expect(JSON.stringify(signedIn).includes(server.issuedTokens[0]!)).toBe(false);
    expect(storedSessionToken()).toBe(server.issuedTokens[0]!);
    expect(statSync(paths.sessionFile).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(paths.jiveHome, "daemon-session.json"))).toBe(false);
  });

  test("is still signed in after the daemon restarts", { timeout: 30_000 }, async () => {
    host.close();
    await stopDaemon();
    stopDaemon = await startDaemon();
    host = startNativeHost();
    expect(await host.request({ _tag: "GetSession" })).toMatchObject({ _tag: "SignedIn" });
  });

  test("a session the server has ended reads as signed out, before its saved end", async () => {
    await e.Effect.runPromise(saveSession({ sessionToken: "jive_session_ended", expiresAt: Date.now() + 3_600_000 }));
    expect(await host.request({ _tag: "GetSession" })).toEqual({ _tag: "SignedOut" });
    expect(JSON.parse(readFileSync(paths.sessionFile, "utf8"))).toMatchObject({ sessionToken: "jive_session_ended", endedByServer: true });
  });

  test("a session `jive login` stored is the one the extension sees, past its saved end, with the end the server gives", async () => {
    server.honoured.add("jive_session_from_jive_login");
    await e.Effect.runPromise(saveSession({ sessionToken: "jive_session_from_jive_login", expiresAt: Date.now() - 1000 }));
    expect(await host.request({ _tag: "GetSession" })).toEqual({
      _tag: "SignedIn", username: "tester", expiresAt: new Date(server.sessionEndsAt).toISOString(), confirmedByServer: true,
    });
    expect(JSON.parse(readFileSync(paths.sessionFile, "utf8"))).toMatchObject({ expiresAt: server.sessionEndsAt, username: "tester" });
  });

  test("a direct whoami renews its account session and extension status checks do not", async () => {
    const sessionToken = "jive_session_whoami";
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 1000 }));
    const renewals = server.explicitRenewals.length;
    expect(await host.request({ _tag: "GetSession" })).toMatchObject({ _tag: "SignedIn" });
    expect(await host.request({ _tag: "WhoAmI" })).toMatchObject({ _tag: "Failed" });
    expect(server.explicitRenewals).toHaveLength(renewals);
    expect(await onSocket({ _tag: "WhoAmI" })).toMatchObject({ _tag: "SignedIn" });
    expect(server.explicitRenewals.slice(renewals)).toEqual([sessionToken]);
  });

  test("with the server unreachable, the stored session is signed in but unconfirmed, with the saved username and the server's address", async () => {
    const stored = JSON.parse(readFileSync(paths.sessionFile, "utf8"));
    server.reachable = false;
    try {
      expect(await host.request({ _tag: "GetSession" })).toEqual({
        _tag: "SignedIn",
        username: "tester",
        expiresAt: new Date(stored.expiresAt).toISOString(),
        confirmedByServer: false,
        unreachableServerUrl: "https://api.jive.example",
      });
      expect(JSON.parse(readFileSync(paths.sessionFile, "utf8"))).toEqual(stored);
    } finally {
      server.reachable = true;
    }
  });
});

describe("two programs signing in at once", () => {
  test("each its own process: one request names both, and both get the session once it is approved", { timeout: 60_000 }, async () => {
    await host.request({ _tag: "SignOut" });
    const openedBefore = server.opened.length;
    const joinedBefore = server.joined.length;
    const start = () => Bun.spawn(["bun", SIGN_IN_FIXTURE], { env: { ...process.env, HOME: scratch }, stdout: "pipe", stderr: "pipe" });
    const programs = [start(), start()];
    const request = await waitFor({
      probe: async () => server.opened.length === openedBefore + 1 && server.joined.length === joinedBefore + 1 ? server.opened.at(-1) : undefined,
      what: "one request, with the second program joined to it",
    });
    server.approved.add(request.requestId);
    const finished = await Promise.all(programs.map(async (child) => ({
      exitCode: await child.exited,
      stdout: await new Response(child.stdout).text(),
      stderr: await new Response(child.stderr).text(),
    })));
    expect(finished).toEqual([0, 1].map(() => ({
      exitCode: 0,
      stdout: `page ${request.loginUrl}\nsigned in jive_session_${request.requestId}\n`,
      stderr: "",
    })));
    expect(server.opened.length).toBe(openedBefore + 1);
    const fixtureName = path.basename(SIGN_IN_FIXTURE).replace(/\.ts$/, "");
    expect(server.openedFor.at(-1)!.callers.map(({ programs: names }) => names.at(-1))).toEqual([fixtureName]);
    expect(server.joined.at(-1)).toEqual({ requestId: request.requestId, caller: expect.objectContaining({ programs: expect.arrayContaining([fixtureName]) }) });
    expect(storedSessionToken()).toBe(`jive_session_${request.requestId}`);
  });
});

describe("provisioning as the person", () => {
  const request = { _tag: "Provision", kind: "convex-deployment", instance: { name: "acme" }, repositoryOwner: "acme", repositoryName: "acme-organization", environment: "latest" } as const;
  const named: NamedPipeline = { repository: { owner: "acme", name: "acme-organization" }, maybeEnvironment: e.Option.some("latest") };
  /** `jive provision`'s client, over the daemon's real socket: this test process is the program on its other end. */
  const ask = () => e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.daemonClient).provision({ kind: request.kind, instance: request.instance, pipeline: named });
    }),
    e.Effect.provide(DaemonClientImpl.Layer),
    e.Effect.provide(platformWithHome(scratch)),
  ));

  test("a program on this machine provisions with the stored session for the pipeline it names, and the token stays in the daemon", async () => {
    const answer = await ask();
    expect(answer).toEqual(ProvisionAnswer.Ready({ instanceId: "org", outputs: { deployKey: "prod:secret|key" } }));
    expect(server.provisioned).toEqual([{ sessionToken: storedSessionToken(), kind: "convex-deployment", instance: { name: "acme" }, maybePipeline: e.Option.some(named) }]);
    expect(JSON.stringify(answer)).not.toContain(storedSessionToken());
  });

  test("with nothing passed to it, as jive-daemon starts it, the daemon refuses a program that isn't the installed jive", { timeout: 30_000 }, async () => {
    const asked = server.provisioned.length;
    host.close();
    await stopDaemon();
    stopDaemon = await startDaemon({});
    try {
      expect(await ask()).toMatchObject({ _tag: "Refused", reason: expect.stringContaining("only for the jive installed beside it") });
      expect(server.provisioned.length).toBe(asked);
    } finally {
      await stopDaemon();
      stopDaemon = await startDaemon();
      host = startNativeHost();
    }
  });

  test("the server's other answers and an unreachable server come back as they are", async () => {
    for (const answer of [ProvisionAnswer.Refused({ reason: "not yours" }), ProvisionAnswer.InProgress({ retryAfterSeconds: 3 }), ProvisionAnswer.PersonNeeded({ reason: "npm asks", url: "https://npm.example" }), ProvisionAnswer.PasskeyApproval({ reason: "npm asks", url: "https://npm.example", rpId: "www.npmjs.com", passkeyId: "org-passkey" })]) {
      server.provisionAnswer = answer;
      expect(await ask()).toEqual(answer);
    }
    server.reachable = false;
    expect(await ask()).toEqual(ProvisionAnswer.Refused({ reason: "could not reach https://api.jive.example: TransportError" }));
    server.reachable = true;
  });

  test("the native host itself relays no Provision: the daemon never sees it, even where it would take the host for jive", async () => {
    const asked = server.provisioned.length;
    expect(await host.request(request)).toEqual({ _tag: "Failed", message: "jive-native-host relays only what the Jive extension asks" });
    expect(server.provisioned.length).toBe(asked);
  });

  test("any program but the installed jive is refused before the server is asked, whatever its programs are called", async () => {
    const asked = server.provisioned.length;
    for (const programs of [["zsh", "jive"], ["Google Chrome", "jive-native-host"], ["an unidentified program"], []]) {
      const answer = await e.Effect.runPromise(e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.extensionDaemon).answerLine({ line: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "r", request }), caller: { programs }, isInstalledJive: false });
        }),
        e.Effect.provide(daemonLayer(recordingPoster)),
      ));
      expect(answer.response).toMatchObject({ _tag: "ProvisionRefused", reason: expect.stringContaining("only for the jive installed beside it") });
    }
    expect(server.provisioned.length).toBe(asked);
  });

  test("a real connection from a program that isn't the installed jive is refused, decided from the socket", async () => {
    const asked = server.provisioned.length;
    peer.isJive = undefined;
    try {
      expect(await ask()).toMatchObject({ _tag: "Refused", reason: expect.stringContaining("only for the jive installed beside it") });
    } finally {
      peer.isJive = true;
    }
    expect(server.provisioned.length).toBe(asked);
  });

  test("a machine signed out of Jive provisions nothing", async () => {
    const stored = readFileSync(paths.sessionFile, "utf8");
    const asked = server.provisioned.length;
    rmSync(paths.sessionFile);
    try {
      expect(await ask()).toEqual(ProvisionAnswer.Refused({ reason: "this machine is not signed in to Jive; run `jive login` first" }));
    } finally {
      writeFileSync(paths.sessionFile, stored, { mode: 0o600 });
    }
    expect(server.provisioned.length).toBe(asked);
  });
});

describe("creating an organization as the person", () => {
  const selfHosted: NewOrganization = { name: "acme", convexServer: { hosting: "selfHosted", url: "http://127.0.0.1:3210", adminKey: "acme|admin-secret" } };
  const managed: NewOrganization = { name: "acme", convexServer: { hosting: "managed" } };
  /** `jive create`'s client, over the daemon's real socket: this test process is the program on its other end. */
  const ask = (organization: NewOrganization) => e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () { return yield* (yield* modules.daemonClient).createOrganization(organization); }),
    e.Effect.result,
    e.Effect.provide(DaemonClientImpl.Layer),
    e.Effect.provide(platformWithHome(scratch)),
  ));
  const refusal = (reason: unknown) => e.Result.fail(expect.objectContaining({ _tag: "DaemonRefused", message: reason }));

  test("only the installed CLI can choose a repository through the daemon's saved session", async () => {
    const input = { name: "acme", repository: { owner: "another-owner", name: "infra" } };
    const choose = () => e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () { return yield* (yield* modules.daemonClient).chooseOrganizationRepository(input); }),
      e.Effect.result, e.Effect.provide(DaemonClientImpl.Layer), e.Effect.provide(platformWithHome(scratch)),
    ));
    const before = server.repositoriesAsked.length;
    peer.isJive = undefined;
    try {
      expect(await choose()).toEqual(refusal(expect.stringContaining("only for the jive installed beside it")));
    } finally {
      peer.isJive = true;
    }
    expect(await host.request({ _tag: "ChooseOrganizationRepository", ...input })).toEqual({ _tag: "Failed", message: "jive-native-host relays only what the Jive extension asks" });
    expect(server.repositoriesAsked.length).toBe(before);
    expect(await choose()).toEqual(e.Result.succeed({ status: "recorded", repository: input.repository }));
    expect(server.repositoriesAsked.slice(before)).toEqual([{ ...input, sessionToken: storedSessionToken() }]);
  });

  test("a managed one is created with the stored session, which stays in the daemon", async () => {
    const answer = await ask(managed);
    expect(answer).toEqual(e.Result.succeed({ url: "https://acme.convex.example" }));
    expect(server.organizationsAsked).toEqual([{ sessionToken: storedSessionToken(), ...managed }]);
    expect(JSON.stringify(answer)).not.toContain(storedSessionToken());
  });

  test("a self-hosted one reaches the server with the address and admin key given, and the key never comes back", async () => {
    const answer = await ask(selfHosted);
    expect(answer).toEqual(e.Result.succeed({ url: "http://127.0.0.1:3210" }));
    expect(server.organizationsAsked.at(-1)).toEqual({ sessionToken: storedSessionToken(), ...selfHosted });
    expect(JSON.stringify(answer)).not.toContain("admin-secret");
  });

  test("the server's refusal and an unreachable server come back with their reason", async () => {
    server.organizationRefusal = "This account may not create an organization.";
    expect(await ask(managed)).toEqual(refusal("This account may not create an organization."));
    server.organizationRefusal = undefined;
    server.reachable = false;
    expect(await ask(selfHosted)).toEqual(refusal("could not reach https://api.jive.example: TransportError"));
    server.reachable = true;
  });

  test("any program but the installed jive is refused before the server is asked, decided from the socket", async () => {
    const asked = server.organizationsAsked.length;
    peer.isJive = undefined;
    try {
      expect(await ask(managed)).toEqual(refusal(expect.stringContaining("only for the jive installed beside it")));
    } finally {
      peer.isJive = true;
    }
    expect(server.organizationsAsked.length).toBe(asked);
  });

  test("the native host relays no CreateOrganization: the daemon never sees it, even where it would take the host for jive", async () => {
    const asked = server.organizationsAsked.length;
    expect(await host.request({ _tag: "CreateOrganization", ...managed })).toEqual({ _tag: "Failed", message: "jive-native-host relays only what the Jive extension asks" });
    expect(server.organizationsAsked.length).toBe(asked);
  });

  test("a machine signed out of Jive creates nothing", async () => {
    const stored = readFileSync(paths.sessionFile, "utf8");
    const asked = server.organizationsAsked.length;
    rmSync(paths.sessionFile);
    try {
      expect(await ask(managed)).toEqual(refusal("this machine is not signed in to Jive; run `jive login` first"));
    } finally {
      writeFileSync(paths.sessionFile, stored, { mode: 0o600 });
    }
    expect(server.organizationsAsked.length).toBe(asked);
  });
});

test("only the installed skill-sync daemon receives a worker grant, even when the caller is installed jive", async () => {
  const ask = (isInstalledSkillSync: boolean) => e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.extensionDaemon).answerLine({
        line: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "worker", request: { _tag: "GetWorkerToken", organization: "jive-sh", purpose: "work" } }),
        caller: { programs: ["skill-sync-daemon"] },
        isInstalledJive: true, isInstalledSkillSync,
      });
    }),
    e.Effect.provide(daemonLayer(recordingPoster)),
  ));
  expect((await ask(false)).response).toMatchObject({ _tag: "Refused" });
  const answer = await ask(true);
  expect(answer.response).toMatchObject({ _tag: "WorkerToken", organization: "jive-sh", purpose: "work", token: "fixture.worker.token" });
  expect(JSON.stringify(answer)).not.toContain(storedSessionToken());
});

describe("the npm credential", () => {
  test("is ready to post once signed in", async () => {
    expect(await host.request({ _tag: "GetNpmConnectionReadiness" })).toEqual({ _tag: "Ready" });
  });

  test("is posted with this machine's session, and nothing about it comes back", async () => {
    const credential = { npmUser: "chaine.dance", token: "npm_test-token" };
    expect(await host.request({ _tag: "PostNpmCredential", credential })).toEqual({ _tag: "Posted" });
    expect(server.posted.at(-1)).toEqual({ sessionToken: storedSessionToken(), credential });
  });

  test("is not ready while which Jive service takes it is undecided, the poster jive ships", async () => {
    const answer = await e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        const daemon = yield* modules.extensionDaemon;
        return yield* daemon.answerLine({ line: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "r", request: { _tag: "GetNpmConnectionReadiness" } }), caller: TEST_CALLER, isInstalledJive: false });
      }),
      e.Effect.provide(daemonLayer(NpmCredentialPosterNotDecidedImpl.Layer)),
    ));
    expect(answer.response).toMatchObject({ _tag: "NotReady", reason: expect.stringContaining("still being decided") });
  });
});

describe("connecting a system", () => {
  const oneTimeCode = { code: "the-code", codeVerifier: "v".repeat(43), redirectUri: "http://127.0.0.1:51739/callback" };
  const request = { _tag: "ConnectSystem", system: "github", oneTimeCode } as const;

  beforeAll(async () => {
    const sessionToken = "jive_session_github_fixture";
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 3_600_000 }));
  });

  test("lists the organizations the account owns", async () => {
    expect(await host.request({ _tag: "ListConnectable", system: "github" })).toEqual({ _tag: "Connectables", organizations: ["acme", "acme-labs"] });
  });

  test("sends the one-time code with this machine's session, and answers the account only", async () => {
    expect(await host.request(request)).toEqual({ _tag: "SystemConnected", account: "octocat" });
    expect(server.connected.at(-1)).toEqual({ sessionToken: storedSessionToken(), oneTimeCode });
  });

  test("extra credentials and a caller-selected organization go no further", async () => {
    await host.request({ ...request, organization: "other", token: "gho_token", oneTimeCode: { ...oneTimeCode, accessToken: "gho_token" } } as never);
    expect(server.connected.at(-1)).toEqual({ sessionToken: storedSessionToken(), oneTimeCode });
  });

  test.each([
    { name: "a token in place of the code's parts", oneTimeCode: { accessToken: "gho_token" } },
    { name: "a verifier GitHub would refuse", oneTimeCode: { ...oneTimeCode, codeVerifier: "short" } },
    { name: "a redirect to another machine", oneTimeCode: { ...oneTimeCode, redirectUri: "https://example.com/callback" } },
    { name: "a code too long to be one", oneTimeCode: { ...oneTimeCode, code: "c".repeat(513) } },
  ])("refuses $name, and the server isn't asked", async ({ oneTimeCode }) => {
    const before = server.connected.length;
    // Asked of the daemon itself: it answers an unreadable request with no id, which a caller waiting on its own never gets.
    const answer = await e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        const daemon = yield* modules.extensionDaemon;
        return yield* daemon.answerLine({ line: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "r", request: { ...request, oneTimeCode } }), caller: TEST_CALLER, isInstalledJive: false });
      }),
      e.Effect.provide(daemonLayer(NpmCredentialPosterNotDecidedImpl.Layer)),
    ));
    expect(answer.response._tag).toBe("Failed");
    expect(JSON.stringify(answer)).not.toContain("gho_token");
    expect(server.connected.length).toBe(before);
  });

  test("says why the server refused, and what of the sign-in before it still works", async () => {
    server.connection = SystemConnection.Refused({ reason: "This account doesn't own this organization." });
    expect(await host.request(request)).toEqual({ _tag: "SystemNotConnected", reason: "This account doesn't own this organization." });
    server.connection = SystemConnection.Connected({ account: "octocat", maybePreviousNotEnded: e.Option.some("GitHub didn't answer") });
    expect(await host.request(request)).toEqual({ _tag: "SystemConnected", account: "octocat", previousNotEnded: "GitHub didn't answer" });
  });
});

describe("the create cache", () => {
  /** Asks the daemon on its socket the way `jive create` does, through jive's own daemon client. */
  const ask = <A, E>(question: (client: IDaemonClient) => EffectGen<A, E>) => e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () { return yield* question(yield* modules.daemonClient); }),
    e.Effect.result,
    e.Effect.provide(e.pipe(DaemonClientImpl.Layer, e.Layer.provideMerge(platformWithHome(scratch)))),
  ));

  test("lists the packages jive create can use, on the socket", async () => {
    expect(await ask((client) => client.listCreatablePackages())).toEqual(e.Result.succeed([{ name: "jive-abstract-licensed", version: "1.1.0" }]));
  });

  test("answers one package with its inputs and each choice's options, on the socket", async () => {
    expect(await ask((client) => client.getCreatablePackage({ name: "jive-abstract-licensed" }))).toEqual(e.Result.succeed(licensed));
  });

  test("answers a name that is no package jive create can use with why, on the socket", async () => {
    expect(await ask((client) => client.getCreatablePackage({ name: "jive-abstract-missing" })))
      .toEqual(e.Result.fail(new PackageNotCreatable({ name: "jive-abstract-missing", reason: "npm has no package named jive-abstract-missing" })));
  });
});

describe("the signing passkey", () => {
  const challenge = Uint8Array.from([9, 8, 7, 6]);
  const rpId = "www.npmjs.com";
  const origin = "https://www.npmjs.com";

  const remember = async () => {
    server.honoured.add("jive_session_passkey");
    await e.Effect.runPromise(saveSession({ sessionToken: "jive_session_passkey", expiresAt: Date.now() + 3_600_000 }));
  };

  test("refuses when no repository was prepared, and the reason does not contain the challenge", async () => {
    await remember();
    const response = await host.request({
      _tag: "AnswerSecurityKey",
      kind: "get",
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    expect(response._tag).toBe("SecurityKeyRefused");
    expect(response.reason).toBe("this machine has not been told which repository's signing passkey answers npm");
    expect(String(response.reason).includes(bytesToBase64Url(challenge))).toBe(false);
    expect(server.signed).toEqual([]);
  });

  test("refuses when this machine is signed out", async () => {
    await e.Effect.runPromise(saveSession({ sessionToken: "jive_session_passkey_dead", expiresAt: Date.now() + 3_600_000 }));
    expect(await onSocket({ _tag: "PrepareSigningPasskey", repositoryOwner: "jive-sh", repositoryName: "example" })).toEqual({ _tag: "SigningPasskeyPrepared" });
    const response = await host.request({
      _tag: "AnswerSecurityKey",
      kind: "get",
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    expect(response).toEqual({ _tag: "SecurityKeyRefused", reason: "this machine is not signed in to Jive" });
  });

  test("a get is signed over authenticatorData concatenated with sha256(clientDataJSON)", async () => {
    await remember();
    expect(await onSocket({ _tag: "PrepareSigningPasskey", repositoryOwner: "jive-sh", repositoryName: "example" })).toEqual({ _tag: "SigningPasskeyPrepared" });
    const response = await host.request({
      _tag: "AnswerSecurityKey",
      kind: "get",
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    const spki = readBase64(signingSpki);
    if (spki._tag !== "Read") throw new Error("the test key is not base64");
    const built = buildCeremony({ kind: "get", challenge, rpId, origin, crossOrigin: false, credentialId: CREDENTIAL_ID, publicKeySpki: spki.bytes });
    expect(built._tag).toBe("Built");
    if (built._tag !== "Built") return;
    expect(server.signed.at(-1)).toEqual(built.ceremony.signedBytes);
    expect(response._tag).toBe("SecurityKeyAnswer");
    expect(response.attestationObject).toBeUndefined();
    const signature = readBase64(response.signature);
    const key = verifyingKey;
    expect(signature._tag).toBe("Read");
    if (signature._tag !== "Read" || key === undefined) return;
    expect(readBase64(response.authenticatorData)).toEqual({ _tag: "Read", bytes: built.ceremony.authenticatorData });
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature.bytes, built.ceremony.signedBytes)).toBe(true);
  });

  test("a create answer's attestation wraps that authenticator data and the signature verifies", async () => {
    const response = await host.request({
      _tag: "AnswerSecurityKey",
      kind: "create",
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    const spki = readBase64(signingSpki);
    expect(spki._tag).toBe("Read");
    if (spki._tag !== "Read") return;
    const built = buildCeremony({ kind: "create", challenge, rpId, origin, crossOrigin: false, credentialId: CREDENTIAL_ID, publicKeySpki: spki.bytes });
    expect(built._tag).toBe("Built");
    if (built._tag !== "Built" || built.ceremony._tag !== "create") return;
    expect(server.signed.at(-1)).toEqual(built.ceremony.signedBytes);
    const attestation = readBase64(response.attestationObject);
    expect(attestation).toEqual({ _tag: "Read", bytes: built.ceremony.attestationObject });
    const signature = readBase64(response.signature);
    const key = verifyingKey;
    if (signature._tag !== "Read" || key === undefined) throw new Error("missing signature");
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature.bytes, built.ceremony.signedBytes)).toBe(true);
  });

  test("a new daemon answers with the repository the last prepare stored", async () => {
    await remember();
    const prepare = await e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        const daemon = yield* modules.extensionDaemon;
        return yield* daemon.answerLine({ caller: TEST_CALLER, isInstalledJive: false, line: JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          requestId: "prepare-stored",
          request: { _tag: "PrepareSigningPasskey", repositoryOwner: "jive-sh", repositoryName: "stored-example" },
        }) });
      }),
      e.Effect.provide(daemonLayer(recordingPoster)),
    ));
    expect(prepare.response).toEqual({ _tag: "SigningPasskeyPrepared" });
    expect(JSON.parse(readFileSync(paths.signingPasskeyRepositoryFile, "utf8"))).toEqual({
      repositoryOwner: "jive-sh",
      repositoryName: "stored-example",
    });
    const answer = await e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        const daemon = yield* modules.extensionDaemon;
        return yield* daemon.answerLine({ caller: TEST_CALLER, isInstalledJive: false, line: JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          requestId: "answer-stored",
          request: {
            _tag: "AnswerSecurityKey",
            kind: "get",
            challenge: bytesToBase64Url(challenge),
            rpId,
            origin,
            crossOrigin: false,
          },
        }) });
      }),
      e.Effect.provide(daemonLayer(recordingPoster)),
    ));
    expect(answer.response._tag).toBe("SecurityKeyAnswer");
  });
});

describe("refusals", () => {
  test("a request of another protocol version is refused with which side to upgrade", async () => {
    expect(await host.request({ _tag: "GetSession" }, 2)).toMatchObject({ _tag: "Failed", message: expect.stringContaining("upgrade jive") });
  });

  test("signing out forgets jive's session, and then nothing can be posted", async () => {
    expect(await host.request({ _tag: "SignOut" })).toEqual({ _tag: "SignedOut" });
    expect(existsSync(paths.sessionFile)).toBe(false);
    expect(await host.request({ _tag: "GetNpmConnectionReadiness" })).toMatchObject({ _tag: "NotReady" });
    expect(await host.request({ _tag: "PostNpmCredential", credential: { npmUser: "u", token: "t" } }))
      .toMatchObject({ _tag: "Refused" });
  });

  const commandIn = async ({ home, args }: { readonly home: string; readonly args: ReadonlyArray<string> }) => {
    const cli = Bun.spawn(["bun", path.join(import.meta.dir, "..", "..", "entrypoints", "jive.ts"), ...args], {
      env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
    return { exitCode, stdout, stderr };
  };
  const command = (...args: ReadonlyArray<string>) => commandIn({ home: scratch, args });

  const requests: ReadonlyArray<DaemonRequest> = [
    { _tag: "ListConnectors", name: "studio" },
    { _tag: "ListMemberOrganizations" },
    { _tag: "ListWorkflows", name: "studio" },
    { _tag: "ReadWorkflow", read: { _tag: "Notes", name: "studio", workflow: "release", task: "t1" } },
  ];

  test("only the installed CLI can read memberships, connectors or workflows, and typing an unoffered name cannot grant access", { timeout: 30_000 }, async () => {
    const sessionToken = "jive_session_member_commands";
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 60_000 }));
    try {
      const before = workflowReads.length;
      peer.isJive = false;
      for (const request of requests) {
        expect(await host.request(request)).toMatchObject({ _tag: "Failed" });
        expect(await onSocket(request)).toMatchObject({ _tag: "Refused", reason: expect.stringContaining("only for the jive installed") });
      }
      expect(organizationReads).toEqual([]);
      peer.isJive = true;
      expect(await command("--compgen", "org", "")).toEqual({ exitCode: 0, stdout: "dance\nstudio\n", stderr: "" });
      expect(await command("org", "studio", "workflow", "list")).toEqual({ exitCode: 0, stdout: "release\nreview\n", stderr: "" });
      const denied = await command("org", "team", "workflow", "list");
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain("No access to this organization");
      expect(denied.stdout + denied.stderr).not.toContain(sessionToken);
      expect(organizationReads).toEqual(["memberships", "studio", "team"]);
      rmSync(paths.sessionFile);
      for (const request of requests) expect(await onSocket(request)).toMatchObject({ _tag: "Refused", reason: expect.stringContaining("not signed in") });
      expect(connectorReads).toEqual([]);
      expect(organizationReads).toHaveLength(3);
      expect(workflowReads).toHaveLength(before);
    } finally {
      peer.isJive = true;
      rmSync(paths.sessionFile, { force: true });
    }
  });

  test.each([{ change: "logout" }, { change: "account switch" }, { change: "token reissue" }])(
    "the daemon discards delayed member replies after $change",
    async ({ change }) => {
      const sessionToken = "fixture-delayed-member";
      const expiresAt = server.sessionEndsAt;
      const original = { sessionToken, expiresAt };
      const replacement = { sessionToken: change === "token reissue" ? sessionToken : whoamiSessions.replacement, expiresAt };
      const before = { organizations: organizationReads.length, connectors: connectorReads.length, workflows: workflowReads.length };
      server.honoured.add(sessionToken);
      server.honoured.add(replacement.sessionToken);
      try {
        for (const request of [...requests, { _tag: "WhoAmI", includeOrganizations: true } as const]) {
          await e.Effect.runPromise(saveSession(original));
          const started = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          pausedReads.set(sessionToken, { started, resume });
          const pending = onSocket(request);
          try {
            expect(await Promise.race([started.promise.then(() => true), pending.then(() => false)])).toBe(true);
            if (change !== "account switch") {
              expect(await onSocket({ _tag: "SignOutAndConfirm" })).toEqual({ _tag: "SessionRemoved", sshKeyCacheCleared: true });
            }
            if (change !== "logout") await e.Effect.runPromise(saveSession(replacement));
          } finally {
            pausedReads.delete(sessionToken);
            resume.resolve();
          }
          const response = await pending;
          if (change === "logout" && request._tag === "WhoAmI") {
            expect(response).toEqual({ _tag: "SignedOut" });
          } else {
            const reason = change === "logout" ? "this machine is not signed in to Jive; run `jive login` first" : "the Jive session changed";
            expect(response).toEqual({ _tag: "Refused", reason });
          }
          if (change === "logout") expect(existsSync(paths.sessionFile)).toBe(false);
          else expect(storedSessionToken() === replacement.sessionToken).toBe(true);
        }
      } finally {
        server.honoured.delete(sessionToken);
        server.honoured.delete(replacement.sessionToken);
        organizationReads.splice(before.organizations);
        connectorReads.splice(before.connectors);
        workflowReads.splice(before.workflows);
        await onSocket({ _tag: "SignOutAndConfirm" });
      }
    }, 30_000,
  );

  const connectors = { _tag: "ListConnectors", name: "studio" } as const;
  const workflows = { _tag: "ListWorkflows", name: "studio" } as const;
  const tasks = { _tag: "ReadWorkflow", read: { _tag: "Tasks", name: "studio", workflow: "release" } } as const;
  const directory = "organizations:list";
  const issue = "organizations:accessToken";
  const page = "workflowView:taskIds";
  test.each([
    { step: "renewal", request: { _tag: "WhoAmI", includeOrganizations: true }, change: "logout", expected: ["sessions:renew"] },
    { step: "directory refusal", request: { _tag: "WhoAmI", includeOrganizations: true }, change: "account switch", expected: ["sessions:renew", directory] },
    { step: "connector directory", request: connectors, change: "account switch", expected: [directory] },
    { step: "workflow directory", request: workflows, change: "logout", expected: [directory] },
    { step: "connector token", request: connectors, change: "reissue", expected: [directory, issue] },
    { step: "workflow token", request: workflows, change: "account switch", expected: [directory, issue] },
    { step: "first page", request: tasks, change: "logout", expected: [directory, issue, directory, page] },
    { step: "second page", request: tasks, change: "account switch", expected: [directory, issue, directory, page, directory, directory, page] },
    { step: "split page", request: tasks, change: "reissue", expected: [directory, issue, directory, page] },
  ] as const)("no further authenticated call after $change during $step", async ({ step, request, change, expected }) => {
    const original = { sessionToken: "fixture-interrupted", expiresAt: server.sessionEndsAt };
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const calls: string[] = [];
    const fetch: typeof globalThis.fetch = Object.assign(async (target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
      const http = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
      const { path } = e.Schema.decodeUnknownSync(e.Schema.Struct({ path: e.Schema.String }))(await http.json());
      calls.push(path);
      if (calls.length === expected.length) {
        started.resolve();
        await resume.promise;
      }
      if (calls.length > expected.length) return Response.json({ status: "error", errorMessage: "unexpected follow-up" });
      if (path === directory && step === "directory refusal") return Response.json({ status: "error", errorMessage: "refused" });
      const success = (value: unknown) => Response.json({ status: "success", value });
      switch (path) {
        case "sessions:renew": return success({ username: "previous", sessionExpiresAt: server.sessionEndsAt });
        case directory: return success([{ name: "studio", convexServer: { hosting: "managed", url: "https://studio.convex.cloud" }, codeRepositories: [] }]);
        case issue: return success({ token: "fixture-scoped", expiresAt: Date.now() + 60_000 });
        case page: return success({
          page: ["previous-task"], isDone: false, continueCursor: `next-${calls.length}`,
          ...(step === "split page" ? { pageStatus: "SplitRequired" } : {}),
        });
        default: return Response.json({ status: "error", errorMessage: "unexpected request" });
      }
    }, { preconnect: globalThis.fetch.preconnect });
    await e.Effect.runPromise(saveSession(original));
    const pending = e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.extensionDaemon).answerLine({
          caller: TEST_CALLER, isInstalledJive: true,
          line: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "delayed", request }),
        });
      }),
      e.Effect.provide(daemonWithServer({ poster: recordingPoster, serverLayer: e.Layer.provide(JiveServerImpl.Layer, FetchHttpClient.layer) })),
      e.Effect.provideService(FetchHttpClient.Fetch, fetch),
    ));
    try {
      try {
        expect(await Promise.race([started.promise.then(() => true), pending.then(() => false)])).toBe(true);
        if (change === "logout") {
          expect(await onSocket({ _tag: "SignOutAndConfirm" })).toEqual({ _tag: "SessionRemoved", sshKeyCacheCleared: true });
        } else await e.Effect.runPromise(saveSession(change === "reissue" ? original : { ...original, sessionToken: whoamiSessions.replacement }));
      } finally {
        resume.resolve();
      }
      const { response } = await pending;
      expect(calls).toEqual([...expected]);
      if (request._tag === "WhoAmI" && change === "logout") expect(response).toEqual({ _tag: "SignedOut" });
      else expect(response).toEqual({
        _tag: "Refused", reason: change === "logout" ? "this machine is not signed in to Jive; run `jive login` first" : "the Jive session changed",
      });
    } finally {
      await onSocket({ _tag: "SignOutAndConfirm" });
    }
  }, 30_000);

  test("connector list checks typed names even after completion and only prints mount names", { timeout: 60_000 }, async () => {
    const sessionToken = "jive_session_connector_commands";
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 60_000 }));
    const root = ["org", "studio", "connector"];
    const before = connectorReads.length;
    const beforeOperations = connectorOperations.length;
    const previousOrganizations = organizationReads.length;
    try {
      expect((await command("--compgen", "org", "")).stdout).toBe("dance\nstudio\n");
      const choices = await command("--compgen", ...root, "");
      expect(choices.stdout.trim().split("\n").map((line) => line.split("\t")[0])).toEqual(["list"]);
      expect(await command(...root, "list")).toEqual({ exitCode: 0, stdout: "github\ntaskBoardJira\n", stderr: "" });
      expect(await command("org", "dance", "connector", "list")).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      const denied = await command("org", "team", "connector", "list");
      expect(denied.exitCode).toBe(1);
      expect(denied.stdout).toBe("");
      expect(denied.stderr).toContain("No access to this organization");
      expect(denied.stderr).not.toContain(sessionToken);
      for (const args of [["list", "extra"], ["list", "--url", "https://other.invalid"], ["install"], ["uninstall", "github", "extra"]]) {
        expect((await command(...root, ...args)).exitCode).toBe(2);
      }
      for (const action of ["install", "uninstall"]) {
        const unsupported = await command(...root, action, "github");
        expect(unsupported.exitCode).toBe(1);
        expect(unsupported.stdout).toBe("");
        expect(unsupported.stderr).toContain("does not support the requested connector operation");
        expect(unsupported.stderr).not.toContain(sessionToken);
      }
      expect(connectorOperations.slice(beforeOperations)).toEqual([
        "CommandSupport", "CommandSupport", "ConnectorIndex", "ConnectorIndex",
      ]);
      expect(connectorReads.slice(before)).toEqual(["studio", "dance", "team"]);
    } finally {
      connectorOperations.splice(beforeOperations);
      connectorReads.splice(before);
      organizationReads.splice(previousOrganizations);
      server.honoured.delete(sessionToken);
      rmSync(paths.sessionFile, { force: true });
    }
  });

  test("workflow commands route typed names through the installed peer, including after completion", { timeout: 60_000 }, async () => {
    const sessionToken = "jive_session_workflow_commands";
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 60_000 }));
    const root = ["org", "studio", "workflow"];
    const target = { name: "studio", workflow: "release" };
    const previousOrganizations = organizationReads.length;
    const previousWorkflows = workflowReads.length;
    try {
      expect((await command("--compgen", ...root, "")).stdout.split("\n").filter(Boolean).sort()).toEqual(["list", "release", "review"]);
      expect((await command("--compgen", ...root, "release", "task", "t")).stdout).toBe("t1\nt2\n");
      for (const { args, expected, read } of [
        { args: ["get"], expected: release, read: { _tag: "Workflow", ...target } },
        { args: ["counts"], expected: activity, read: { _tag: "Counts", ...target } },
        { args: ["task", "t1", "get"], expected: releaseTask, read: { _tag: "Task", ...target, task: "t1" } },
        { args: ["task", "t1", "notes"], expected: notes, read: { _tag: "Notes", ...target, task: "t1" } },
      ] as const) {
        const response = await command(...root, "release", ...args);
        expect(response.exitCode).toBe(0);
        expect(response.stderr).toBe("");
        expect(JSON.parse(response.stdout)).toEqual(expected);
        expect(workflowReads.at(-1)).toEqual(read);
        expect(response.stdout).not.toContain(sessionToken);
      }
      expect(await command(...root, "release", "task", "list")).toEqual({ exitCode: 0, stdout: "t1\nt2\n", stderr: "" });
      const namedList = await command(...root, "list", "counts");
      expect(namedList.exitCode).toBe(0);
      expect(JSON.parse(namedList.stdout)).toEqual(activity);
      expect(workflowReads.at(-1)).toEqual({ _tag: "Counts", name: "studio", workflow: "list" });
      const denied = await command(...root, "release", "task", "t2", "get");
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain("This workflow read was denied");
      expect(denied.stdout).toBe("");
      expect(denied.stderr).not.toContain(sessionToken);
      const before = workflowReads.length;
      for (const args of [["get", "extra"], ["task", "list", "extra"], ["task", "t1", "move-to", "review"], ["task", "create", "--fields", "{}"]]) {
        expect((await command(...root, "release", ...args)).exitCode).toBe(2);
      }
      expect(workflowReads).toHaveLength(before);
    } finally {
      organizationReads.splice(previousOrganizations);
      workflowReads.splice(previousWorkflows);
      rmSync(paths.sessionFile, { force: true });
    }
  });

  const signedOut = { exitCode: 3, stdout: "", stderr: "ERROR: You are not logged in\nERROR: Fix: Run `jive login`\n" };
  const signedIn = (message: string) => ({ exitCode: 0, stdout: `tester\n\n${message}\n`, stderr: "" });

  test.each([
    { failure: "lock", file: paths.sessionFile + ".sqlite" },
    { failure: "read", file: paths.sessionFile },
  ])("both whoami commands ask for a retry on a local $failure failure", async ({ failure, file }) => {
    const sessionToken = "fixture-check-unavailable";
    const message = `Could not ${failure} the saved Jive session on this machine`;
    const checks = accountChecks.length;
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: server.sessionEndsAt }));
    const backup = file + ".held";
    try {
      // A directory in place of the file fails even when the test runner can bypass permission bits.
      renameSync(file, backup);
      try {
        mkdirSync(file);
        expect(await onSocket({ _tag: "GetSession" })).toEqual({ _tag: "Failed", message });
        for (const args of [["whoami"], ["user", "whoami"]]) {
          expect(await command(...args)).toEqual({
            exitCode: 1, stdout: "",
            stderr: `ERROR: jive's daemon could not check your session: ${message}\nERROR: Fix: run the command again\n`,
          });
        }
        expect(await onSocket({ _tag: "ListMemberOrganizations" })).toEqual({ _tag: "Refused", reason: message });
        expect(accountChecks).toHaveLength(checks);
      } finally {
        rmdirSync(file);
        renameSync(backup, file);
      }
      expect(storedSessionToken() === sessionToken).toBe(true);
      expect(await command("whoami")).toEqual({ exitCode: 0, stdout: "tester\n", stderr: "" });
    } finally {
      server.honoured.delete(sessionToken);
      await onSocket({ _tag: "SignOutAndConfirm" });
    }
  }, 30_000);

  test("only the installed user whoami gets Jive names, and legacy whoami never asks for them", { timeout: 30_000 }, async () => {
    const sessionToken = whoamiSessions.multiple;
    const before = organizationReads.length;
    const request = { _tag: "WhoAmI", includeOrganizations: true } as const;
    const status = { _tag: "SignedIn", username: "tester", expiresAt: new Date(server.sessionEndsAt).toISOString(), confirmedByServer: true };
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: server.sessionEndsAt }));
    try {
      expect(await host.request(request)).toMatchObject({ _tag: "Failed" });
      expect(await host.request({ _tag: "GetSession" })).toEqual(status);
      peer.isJive = false;
      expect(await onSocket(request)).toEqual(status);
      expect(await command("user", "whoami")).toEqual({ exitCode: 0, stdout: "tester\n\nOrganizations unavailable\n", stderr: "" });
      peer.isJive = true;
      expect(await command("whoami")).toEqual({ exitCode: 0, stdout: "tester\n", stderr: "" });
      expect(organizationReads).toHaveLength(before);
      expect(await onSocket(request)).toEqual({ ...status, organizations: ["dance", "studio"] });
      expect(await command("user", "whoami")).toEqual({ exitCode: 0, stdout: "tester\n\nOrganizations\n  dance\n  studio\n", stderr: "" });
      expect(organizationReads.slice(before)).toEqual(["memberships", "memberships"]);

      server.reachable = false;
      const offline = "tester (not confirmed: can't reach Jive's server)\n";
      expect(await command("user", "whoami")).toEqual({ exitCode: 0, stdout: offline + "\nOrganizations unavailable\n", stderr: "" });
      expect(await command("whoami")).toEqual({ exitCode: 0, stdout: offline, stderr: "" });
      expect(organizationReads).toHaveLength(before + 2);
    } finally {
      server.reachable = true;
      peer.isJive = true;
      organizationReads.splice(before);
      server.honoured.delete(sessionToken);
      rmSync(paths.sessionFile, { force: true });
    }
  });

  test.each([
    { name: "a confirmed empty list", sessionToken: whoamiSessions.empty, expected: signedIn("No organizations") },
    { name: "a stalled directory lookup", sessionToken: whoamiSessions.timedOut, expected: signedIn("Organizations unavailable") },
    { name: "a refused directory lookup", sessionToken: whoamiSessions.refused, expected: signedIn("Organizations unavailable") },
    { name: "an unreachable directory", sessionToken: whoamiSessions.unreachable, expected: signedIn("Organizations unavailable") },
    { name: "revocation between renewal and the directory query", sessionToken: whoamiSessions.revoked, expected: signedOut },
    { name: "a session replaced during the lookup", sessionToken: whoamiSessions.replaced, expected: {
      exitCode: 1, stdout: "",
      stderr: "ERROR: jive's daemon could not check your session: the Jive session changed\nERROR: Fix: run the command again\n",
    } },
  ])("user whoami distinguishes $name", async ({ sessionToken, expected }) => {
    const before = organizationReads.length;
    const checks = accountChecks.length;
    server.honoured.add(sessionToken);
    server.honoured.add(whoamiSessions.replacement);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: server.sessionEndsAt }));
    try {
      expect(await command("user", "whoami")).toEqual(expected);
      expect(organizationReads.slice(before)).toEqual(["memberships"]);
      const refused = sessionToken === whoamiSessions.refused || sessionToken === whoamiSessions.revoked;
      expect(accountChecks.slice(checks)).toEqual(refused ? [true, false] : [true]);
      if (sessionToken === whoamiSessions.revoked) {
        expect(await command("whoami")).toEqual(signedOut);
        expect(accountChecks).toHaveLength(checks + 2);
      }
      if (sessionToken === whoamiSessions.replaced) {
        expect(storedSessionToken() === whoamiSessions.replacement).toBe(true);
        expect(await command("user", "whoami")).toEqual({ exitCode: 0, stdout: "another\n\nOrganizations\n  other\n", stderr: "" });
      }
    } finally {
      organizationReads.splice(before);
      server.honoured.delete(sessionToken);
      server.honoured.delete(whoamiSessions.replacement);
      rmSync(paths.sessionFile, { force: true });
    }
  }, 30_000);

  test("a malformed daemon reply cannot inject organization names into user whoami or completion", { timeout: 30_000 }, async () => {
    const home = mkdtempSync(path.join(scratch, "m"));
    const local = jiveHomePaths(home);
    mkdirSync(local.jiveHome);
    const requests: string[] = [];
    const daemon = createServer((socket) => {
      let line = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        line += chunk;
        if (!line.includes("\n")) return;
        const { requestId, request } = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope))(line);
        requests.push(request._tag);
        const names = ["dance", "studio\nforged\u001b[2J"];
        const response = request._tag === "WhoAmI"
          ? { _tag: "SignedIn", confirmedByServer: true, username: "tester", expiresAt: new Date(server.sessionEndsAt).toISOString(), organizations: names }
          : { _tag: "MemberOrganizations", organizations: names.map((name) => ({ name, codeRepositories: [] })) };
        socket.end(`${JSON.stringify({ requestId, response })}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => daemon.once("error", reject).listen(local.daemonSocket, resolve));
    try {
      const whoami = await commandIn({ home, args: ["user", "whoami"] });
      expect(whoami.exitCode).toBe(1);
      expect(whoami.stdout).toBe("");
      expect(whoami.stderr).toContain("not a response of this jive's protocol");
      expect(whoami.stderr).not.toContain("forged");
      expect(await commandIn({ home, args: ["--compgen", "org", ""] })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      expect(requests).toEqual(["WhoAmI", "ListMemberOrganizations"]);
    } finally {
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("user whoami renews the session and user logout signs this machine out for both clients", { timeout: 30_000 }, async () => {
    const sessionToken = "jive_session_user_commands";
    server.honoured.add(sessionToken);
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 60_000 }));
    const renewed = server.explicitRenewals.length;
    const account = await command("user", "whoami");
    expect(account.exitCode).toBe(0);
    expect(account.stdout).toContain("tester");
    expect(server.explicitRenewals.slice(renewed)).toEqual([sessionToken]);
    expect((await command("user", "logout", "another-person")).exitCode).toBe(2);
    expect(existsSync(paths.sessionFile)).toBe(true);
    const logout = await command("user", "logout");
    expect(logout.exitCode).toBe(0);
    expect(logout.stdout + logout.stderr).not.toContain(sessionToken);
    expect(existsSync(paths.sessionFile)).toBe(false);
    expect(await host.request({ _tag: "GetSession" })).toEqual({ _tag: "SignedOut" });
    const reads = organizationReads.length;
    expect(await command("user", "whoami")).toEqual(signedOut);
    expect(await command("whoami")).toEqual(signedOut);
    expect(organizationReads).toHaveLength(reads);
    expect((await command("user", "logout")).exitCode).toBe(0);
  });

  test("only the v1 SignOut path is open to the installed native host", async () => {
    const answer = (request: DaemonRequest) => e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.extensionDaemon).answerLine({
          caller: TEST_CALLER, isInstalledJive: false, isInstalledNativeHost: true,
          line: JSON.stringify({ protocolVersion: 1, requestId: "v1", request }),
        });
      }),
      e.Effect.provide(daemonLayer(recordingPoster)),
    ));
    await e.Effect.runPromise(saveSession({ sessionToken: "fixture-host", expiresAt: 1 }));
    expect((await answer({ _tag: "SignOutAndConfirm" })).response._tag).toBe("Refused");
    expect(existsSync(paths.sessionFile)).toBe(true);
    expect(await answer({ _tag: "SignOut" })).toEqual({ requestId: "v1", response: { _tag: "SignedOut" } });
    expect(existsSync(paths.sessionFile)).toBe(false);
  });

  test("neither a relayed confirmation nor an untrusted socket can cancel sign-in or delete the session", async () => {
    const request = { _tag: "SignOutAndConfirm" } as const;
    const sessionToken = "fixture-peer";
    await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 60_000 }));
    try {
      expect(await host.request({ _tag: "StartSignIn" })).toMatchObject({ _tag: "SigningIn" });
      expect(await host.request(request)).toMatchObject({ _tag: "Failed" });
      peer.isJive = false;
      expect(await onSocket(request)).toMatchObject({ _tag: "Refused" });
      expect(await onSocket({ _tag: "SignOut" })).toMatchObject({ _tag: "Refused" });
      expect(storedSessionToken()).toBe(sessionToken);
      rmSync(paths.sessionFile);
      expect(await host.request({ _tag: "GetSession" })).toMatchObject({ _tag: "SigningIn" });
    } finally {
      peer.isJive = true;
      await onSocket(request);
    }
  });

  test("user logout cancels a pending machine sign-in", { timeout: 15_000 }, async () => {
    expect(await host.request({ _tag: "StartSignIn" })).toMatchObject({ _tag: "SigningIn" });
    const pending = {
      exitCode: 1, stdout: "",
      stderr: "ERROR: Jive sign-in is in progress\nERROR: Fix: Finish the sign-in, then run the command again\n",
    };
    expect(await command("user", "whoami")).toEqual(pending);
    expect(await command("whoami")).toEqual(pending);
    expect((await command("user", "logout")).exitCode).toBe(0);
    expect(await host.request({ _tag: "GetSession" })).toEqual({ _tag: "SignedOut" });
    expect(existsSync(paths.sessionFile)).toBe(false);
  });

  test.each([
    { name: "0.29.0", requestId: "", response: { _tag: "Failed", message: "the daemon could not read that request" } },
    { name: "a legacy SignedOut acknowledgement", response: { _tag: "SignedOut" } },
    { name: "a development daemon that only removed the session", response: { _tag: "SessionRemoved" } },
    { name: "unconfirmed key cleanup", response: { _tag: "SessionRemoved", sshKeyCacheCleared: false } },
    { name: "a malformed cleanup acknowledgement", response: { _tag: "SessionRemoved", sshKeyCacheCleared: "true" } },
    { name: "an unterminated cleanup acknowledgement", unterminated: true, response: { _tag: "SessionRemoved", sshKeyCacheCleared: true } },
    { name: "another request's cleanup acknowledgement", requestId: "wrong", response: { _tag: "SessionRemoved", sshKeyCacheCleared: true } },
  ])("user logout fails closed against $name", async (reply) => {
    const home = mkdtempSync(path.join(scratch, "v"));
    const old = jiveHomePaths(home);
    mkdirSync(old.jiveHome);
    mkdirSync(old.sshDirectory);
    writeFileSync(old.accountPublicKeyFile, "fixture key");
    if (reply.response._tag === "Failed") {
      mkdirSync(old.sessionFile); // 0.29.0 ignored a removal failure.
      writeFileSync(path.join(old.sessionFile, "keep"), "fixture");
    }
    const requests: Array<string> = [];
    const daemon = createServer((socket) => {
      let line = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        line += chunk;
        if (!line.includes("\n")) return;
        const { requestId, request, protocolVersion } = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope))(line);
        requests.push(`${protocolVersion}:${request._tag}`);
        const answer = { requestId: "requestId" in reply ? reply.requestId : requestId, response: reply.response };
        socket.end("unterminated" in reply ? JSON.stringify(answer) : `${JSON.stringify(answer)}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => daemon.once("error", reject).listen(old.daemonSocket, resolve));
    try {
      const logout = await commandIn({ home, args: ["user", "logout"] });
      expect(requests).toEqual(["1:SignOutAndConfirm"]);
      expect(logout.exitCode).toBe(1);
      expect(logout.stderr).toContain("Cached SSH public keys may remain");
      expect(logout.stderr).toContain("Run `jive upgrade`, restart jive-daemon and retry `jive user logout`");
      expect(logout.stdout).not.toContain("Signed out");
      expect(readFileSync(old.accountPublicKeyFile, "utf8")).toBe("fixture key");
      if (reply.response._tag === "Failed") expect(existsSync(path.join(old.sessionFile, "keep"))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  const writer = (pauseAt: "refresh" | "pipeline" | "rename") =>
    Bun.spawn(["bun", path.join(import.meta.dir, "..", "session", "paused-writer.fixture.ts"), pauseAt], {
      env: { ...process.env, HOME: scratch }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });

  test.each([{ name: "refresh" }, { name: "pipeline" }] as const)(
    "a paused $name response in another process cannot sign the machine back in after logout",
    async ({ name }) => {
      if (name === "refresh") {
        const sessionToken = "fixture-paused-refresh";
        server.honoured.add(sessionToken);
        await e.Effect.runPromise(saveSession({ sessionToken, expiresAt: Date.now() + 60_000 }));
      }
      const child = writer(name);
      try {
        expect((await child.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("!"));
        expect((await command("user", "logout")).exitCode).toBe(0);
        expect(existsSync(paths.sessionFile)).toBe(false);
        child.stdin.end();
        expect(await child.exited).toBe(0);
        expect(existsSync(paths.sessionFile)).toBe(false);
        host.close();
        await stopDaemon();
        stopDaemon = await startDaemon();
        host = startNativeHost();
        expect(await host.request({ _tag: "GetSession" })).toEqual({ _tag: "SignedOut" });
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    }, 30_000,
  );

  test.each([{ name: "completes" }, { name: "crashes" }])(
    "logout contends with a refresh at rename, then deletes the session when that process $name",
    async ({ name }) => {
      await e.Effect.runPromise(saveSession({ sessionToken: "fixture-crash", expiresAt: 1 }));
      const child = writer("rename");
      let contended = false;
      try {
        expect((await child.stdout.getReader().read()).value).toEqual(new TextEncoder().encode("!"));
        expect(statSync(`${paths.sessionFile}.pending`).mode & 0o777).toBe(0o600);
        // Release the writer on logout's first lock retry, never on a timer. This forces the original
        // check/rename interleaving and fails if either writer stops taking the shared lock.
        await e.Effect.runPromise(e.pipe(
          e.Effect.gen(function* () { yield* (yield* modules.machineSignIn).signOut(); }),
          e.Effect.provide(daemonLayer(recordingPoster)),
          e.Effect.updateService(e.Clock.Clock, (clock) => ({
            ...clock,
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: () => e.Effect.promise(async () => {
              if (contended) return;
              contended = true;
              if (name === "crashes") child.kill("SIGKILL");
              else child.stdin.end();
              await child.exited;
            }),
          })),
        ));
        expect(contended).toBe(true);
        if (name === "completes") expect(child.exitCode).toBe(0);
        else expect(child.signalCode).toBe("SIGKILL");
        expect(existsSync(paths.sessionFile)).toBe(false);
        expect(existsSync(`${paths.sessionFile}.pending`)).toBe(false);
      } finally {
        if (!contended) child.kill();
        await child.exited;
      }
    }, 30_000,
  );

  test("user logout surfaces a failure to remove the local session", { timeout: 15_000 }, async () => {
    mkdirSync(paths.sessionFile);
    try {
      writeFileSync(path.join(paths.sessionFile, "keep"), "not a session");
      const result = await command("user", "logout");
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Could not remove the saved Jive session");
      expect(result.stdout).not.toContain("Signed out");
    } finally {
      rmSync(paths.sessionFile, { recursive: true, force: true });
    }
  });

  test("a second daemon stands down while the pidfile names a live one, and leaves its socket", { timeout: 30_000 }, async () => {
    // This test process stands in for the live daemon the pidfile names.
    writeFileSync(paths.daemonPidFile, String(process.pid));
    const second = Bun.spawn(["bun", path.join(import.meta.dir, "..", "..", "daemons", "jive-daemon.ts")], {
      env: { ...process.env, HOME: scratch },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await second.exited).toBe(0);
    expect(await new Response(second.stderr).text()).toContain("standing down");
    expect(existsSync(paths.daemonSocket)).toBe(true);
    rmSync(paths.daemonPidFile);
  });

  test("one process serves the agent socket and the extension socket", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jxd-")));
    const child = Bun.spawn(["bun", path.join(import.meta.dir, "..", "..", "daemons", "jive-daemon.ts")], {
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const childPaths = jiveHomePaths(home);
    try {
      await waitFor({
        probe: async () => existsSync(childPaths.agentSocket) && existsSync(childPaths.daemonSocket) ? true : undefined,
        what: "jive-daemon to serve both sockets",
      });
      expect(existsSync(childPaths.daemonPidFile)).toBe(true);
    } finally {
      child.kill();
      await child.exited;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the native host tells the extension when the daemon is not running", { timeout: 30_000 }, async () => {
    host.close();
    await stopDaemon();
    stopDaemon = async () => {};
    const orphan = startNativeHost();
    host = orphan;
    expect(await orphan.exited).toBe(0);
    expect(orphan.unsolicited).toEqual([{ _tag: "DaemonUnreachable", message: "jive-daemon is not running" }]);
  });
});
