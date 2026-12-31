import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { BunServices } from "@effect/platform-bun";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { installedCommandPath, TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { currentEnvironment } from "jive-abstract-library";
import { platformWithHome } from "@/test-platform";
import { modules } from "@/modules";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { ConvexLiveQueryImpl } from "@/modules/live-query/convex";
import { LiveQueryFailed } from "@/modules/live-query/interface";
import {
  JiveServerRefused,
  JiveServerUnreachable,
  ProvisionAnswer,
  SignInClaim,
  SystemConnection,
  type NamedPipeline,
  type NewOrganization,
  type OpenedSignInRequest,
  type Session,
  type SignInCaller,
} from "@/modules/jive-server/interface";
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
import { CompletionCacheImpl } from "@/modules/completion-cache/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { connectionCheck } from "./socket-server";
import { peerIsInstalledJive, peerIsInstalledSkillSync } from "@/modules/caller-chain/peer-program";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { OrganizationRepositoryRequest } from "@/modules/organizations/repository";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { ExtensionDaemonImpl } from "./impl";
import { PROTOCOL_VERSION, RequestEnvelope, type DaemonRequest, type NpmCredential } from "./protocol";
import { cleanupLegacyNativeHostFiles, LEGACY_NATIVE_HOST_MANIFEST_FILENAME, legacyNativeMessagingDirs, runExtensionDaemon } from "./run";

/**
 * The daemon API socket (`~/.jive/jive-daemon.sock`): the daemon runs here, with a fake server in place
 * of `@jive-sh/server` and a recording npm credential poster; each test talks newline-delimited JSON directly over
 * the daemon's owner-only UNIX socket. HOME is a scratch directory (short, since a unix socket path must stay under
 * 104 bytes), so the session file and the socket are the test's own, and nothing touches a real browser profile or
 * the server.
 */

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jxd-")));
const paths = jiveHomePaths(scratch);
const manifestDir = path.join(scratch, "chrome", "NativeMessagingHosts");

const list = <A>(): Array<A> => [];
/** The last of what must hold one by now. */
const last = <A>(items: ReadonlyArray<A>): A => e.Option.getOrThrow(e.Array.last(items));
const only = <A>(items: ReadonlyArray<A>): A => {
  expect(items).toHaveLength(1);
  return last(items);
};

/** What the fake server and poster saw, and what the test lets them do. */
const server = {
  opened: list<OpenedSignInRequest>(),
  /** What each opened request named: the machine and the programs, and the signature over the open message. */
  openedFor: list<{
    readonly machine: MachineDescription;
    readonly callers: ReadonlyArray<SignInCaller>;
    readonly signedAt: number;
    readonly signature: string;
  }>(),
  /** Programs that joined a request already waiting, by request. */
  joined: list<{ readonly requestId: string; readonly caller: SignInCaller }>(),
  /** The machine signature each claim carried. */
  claimSignatures: list<{
    readonly requestId: string;
    readonly signature: string;
  }>(),
  approved: new Set<string>(),
  issuedTokens: list<string>(),
  refuseToOpen: false,
  /** How long opening a request takes, so two sign-ins can overlap. */
  openDelayMs: 0,
  /** What `provision` was asked, and what it answers next. */
  provisioned: list<{
    readonly sessionToken: string;
    readonly kind: string;
    readonly instance: unknown;
    readonly maybePipeline: e.Option.Option<NamedPipeline>;
  }>(),
  provisionAnswer: e.identity<ProvisionAnswer>(
    ProvisionAnswer.Ready({
      instanceId: "org",
      outputs: { deployKey: "prod:secret|key" },
    }),
  ),
  /** The organizations it was asked to create, and why it refuses the next, when it does. */
  organizationsAsked: list<NewOrganization & { readonly sessionToken: string }>(),
  repositoriesAsked: list<OrganizationRepositoryRequest & { readonly sessionToken: string }>(),
  maybeOrganizationRefusal: e.Option.none<string>(),
  posted: list<{
    readonly sessionToken: string;
    readonly credential: NpmCredential;
  }>(),
  /** What `connectSystem` was asked, and what it answers next. */
  connected: list<{
    readonly sessionToken: string;
    readonly oneTimeCode: unknown;
  }>(),
  connection: e.identity<SystemConnection>(
    SystemConnection.Connected({
      account: "octocat",
      maybePreviousNotEnded: e.Option.none(),
    }),
  ),
  /** Sessions the server honours besides the ones it issued here, such as one `jive user login` stored. */
  honoured: new Set<string>(),
  /** When the server says every live session now ends: each use has moved it past what the session file holds. */
  sessionEndsAt: Date.now() + 24 * 3_600_000,
  /** Organizations & rpIds that have a registered passkey on the org server. */
  registeredPasskeys: new Map<
    string,
    {
      readonly credentialId: string;
      readonly publicKeySpki: string;
      readonly rpId: string;
    }
  >(),
  /** Calls to `createOrganizationPasskey`, in order. */
  createdPasskeys: list<{
    readonly organization: string;
    readonly rpId: string;
    readonly origin: string;
  }>(),
  /** Bytes `signOrganizationPasskeyAssertion` was asked to sign, in order. */
  signed: list<{
    readonly organization: string;
    readonly rpId: string;
    readonly credentialId: string;
    readonly signedBytes: Uint8Array;
  }>(),
  /** Count of `clearOrganizationDirectoryCache` calls (on sign-out). */
  cacheClears: 0,
  /** Organization SSH public keys returned by `organizationSshPublicKey`. */
  orgSshPublicKeys: new Map<string, string>(),
  /** Whether the server answers at all, or the network fails as it does offline. */
  reachable: true,
  explicitRenewals: list<string>(),
};

/** Whether the daemon takes whoever connects for the installed jive; none to decide as it does for real. */
const peer: { maybeIsJive: e.Option.Option<boolean>; maybeIsSkillSync: e.Option.Option<boolean> } = {
  maybeIsSkillSync: e.Option.none(),
  maybeIsJive: e.Option.some(true),
};
let commandChecks = 0;

const CREDENTIAL_ID = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const { privateKey: signingKey, publicKey: verifyingKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const signingSpki = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey("spki", verifyingKey)));

/** The token the fake server derives for an organization's worker calls. */
const DERIVED_TOKEN = "jive_org_derived";

/**
 * The live queries the daemon holds: how many are open now, what each was asked, and how to answer the oldest still
 * waiting (with none, as a wait that ran out).
 */
const live = {
  open: 0,
  asked: list<{
    readonly url: string;
    readonly path: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly maybeSkipJson: e.Option.Option<string>;
    readonly untilMs: number;
  }>(),
  waiting: list<(answer: e.Effect.Effect<e.Option.Option<string>, LiveQueryFailed>) => void>(),
};
const fakeLiveQuery = ConvexLiveQueryImpl.mockLayer({
  *nextDifferent({ url, path, args, maybeSkipJson, untilMs }) {
    live.asked.push({ url, path, args, maybeSkipJson, untilMs });
    live.open += 1;
    return yield* e.Effect.ensuring(
      e.Effect.callback<e.Option.Option<string>, LiveQueryFailed>((resume) => {
        live.waiting.push(resume);
        // An interrupted wait is answered by nobody.
        return e.Effect.sync(() => {
          live.waiting.splice(live.waiting.indexOf(resume), 1);
        });
      }),
      e.Effect.sync(() => {
        live.open -= 1;
      }),
    );
  },
});
/** What the newest live query was asked. */
const lastAsked = () => e.Option.getOrThrow(e.Option.fromUndefinedOr(live.asked.at(-1)));
const decodeArgs = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));
/** Answers the oldest live query still waiting. */
const answerLive = (answer: e.Effect.Effect<e.Option.Option<string>, LiveQueryFailed>) => {
  const maybeResume = e.Option.fromUndefinedOr(live.waiting.shift());
  if (e.Option.isNone(maybeResume)) throw new Error("no live query waits");
  maybeResume.value(answer);
};

const fakeServer = JiveServerImpl.mockLayer({
  *liveWorkerQuery(input) {
    if (input.session.sessionToken !== storedSessionToken()) throw new Error("fixture did not receive the stored session");
    if (input.path !== "workers:waiting")
      return yield* new JiveServerRefused({ call: input.path, reason: `Worker proxy does not allow watching ${input.path}.` });
    const args: Readonly<Record<string, unknown>> = { ...decodeArgs(input.argsJson), sessionToken: DERIVED_TOKEN };
    return { url: `https://${input.organization}.convex.cloud`, args, withheld: [input.session.sessionToken, DERIVED_TOKEN] };
  },
  *proxyOrganizationWorkerFunction(input) {
    if (input.session.sessionToken !== storedSessionToken()) throw new Error("fixture did not receive the stored session");
    return {
      status: 200,
      bodyJson: JSON.stringify({ status: "success", value: [] }),
    };
  },
  *proxyOrganizationWorkerHttp(input) {
    if (input.session.sessionToken !== storedSessionToken()) throw new Error("fixture did not receive the stored session");
    return {
      status: 200,
      maybeContentType: e.Option.some("application/json"),
      bodyBase64: Buffer.from('{"task":"t1","added":true}').toString("base64"),
    };
  },
  *openMachineSignInRequest(input: {
    readonly machine: MachineDescription;
    readonly callers: ReadonlyArray<SignInCaller>;
    readonly signedAt: number;
    readonly signature: string;
  }) {
    if (server.refuseToOpen)
      return yield* new JiveServerRefused({
        call: "POST /sign-in-requests",
        reason: "the test's server refused",
      });
    server.openedFor.push({
      machine: input.machine,
      callers: input.callers,
      signedAt: input.signedAt,
      signature: input.signature,
    });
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
    return SignInClaim.Approved({
      session: { sessionToken, expiresAt: Date.now() + 12 * 3_600_000 },
    });
  },
  *accountOf(session, { renew }) {
    if (renew) server.explicitRenewals.push(session.sessionToken);
    if (!server.reachable)
      return yield* new JiveServerUnreachable({
        call: "accounts:me",
        url: "https://api.jive.example",
        transportFailure: "TransportError",
      });
    const live = server.issuedTokens.includes(session.sessionToken) || server.honoured.has(session.sessionToken);
    return live
      ? e.Option.some({
          username: "tester",
          sessionExpiresAt: server.sessionEndsAt,
        })
      : e.Option.none();
  },
  *listOrganizations(session) {
    if (session.sessionToken !== storedSessionToken()) throw new Error("Unexpected directory session");
    return ["acme", "studio"];
  },
  *listMemberships(session) {
    if (session.sessionToken !== storedSessionToken()) throw new Error("Unexpected membership session");
    return {
      organizations: ["acme", "studio"],
      organizationTeams: [
        { organization: "acme", teams: ["admin", "engineering"] },
        { organization: "studio", teams: [] },
      ],
    };
  },
  *declaredGitHostOrganizations({ session, organization }) {
    if (session.sessionToken !== storedSessionToken()) throw new Error("Unexpected Git host session");
    return organization === "studio" ? ["acme-labs"] : [];
  },
  *provision({
    session,
    kind,
    instance,
    maybePipeline,
  }: {
    readonly session: Session;
    readonly kind: string;
    readonly instance: unknown;
    readonly maybePipeline: e.Option.Option<NamedPipeline>;
  }) {
    if (!server.reachable)
      return yield* new JiveServerUnreachable({
        call: "provision",
        url: "https://api.jive.example",
        transportFailure: "TransportError",
      });
    server.provisioned.push({
      sessionToken: session.sessionToken,
      kind,
      instance,
      maybePipeline,
    });
    return server.provisionAnswer;
  },
  *connectable() {
    return ["acme", "acme-labs"];
  },
  *connectSystem({ session, oneTimeCode }: { readonly session: Session; readonly oneTimeCode: unknown }) {
    if (!server.reachable)
      return yield* new JiveServerUnreachable({
        call: "connections:connect",
        url: "https://api.jive.example",
        transportFailure: "TransportError",
      });
    server.connected.push({ sessionToken: session.sessionToken, oneTimeCode });
    return server.connection;
  },
  *createOrganization({ session, name, convexServer }: NewOrganization & { readonly session: Session }) {
    if (!server.reachable)
      return yield* new JiveServerUnreachable({
        call: "organizations:create",
        url: "https://api.jive.example",
        transportFailure: "TransportError",
      });
    server.organizationsAsked.push({
      sessionToken: session.sessionToken,
      name,
      convexServer,
    });
    if (e.Option.isSome(server.maybeOrganizationRefusal))
      return yield* new JiveServerRefused({
        call: "organizations:create",
        reason: server.maybeOrganizationRefusal.value,
      });
    return {
      url: convexServer.hosting === "managed" ? "https://acme.convex.example" : convexServer.url,
    };
  },
  *chooseOrganizationRepository({ session, ...request }: OrganizationRepositoryRequest & { readonly session: Session }) {
    server.repositoriesAsked.push({
      ...request,
      sessionToken: session.sessionToken,
    });
    return {
      status: "recorded" as const,
      repository: request.repository,
      remaining: e.Option.none(),
    };
  },
  *createOrganizationPasskey(input) {
    const passkey = {
      credentialId: bytesToBase64Url(CREDENTIAL_ID),
      publicKeySpki: signingSpki,
      rpId: input.rpId,
    };
    server.createdPasskeys.push({
      organization: input.organization,
      rpId: input.rpId,
      origin: input.origin,
    });
    server.registeredPasskeys.set(`${input.organization}:${input.rpId}`, passkey);
    return passkey;
  },
  *lookupOrganizationPasskey(input: { readonly organization: string; readonly rpId: string }) {
    return e.Option.fromUndefinedOr(server.registeredPasskeys.get(`${input.organization}:${input.rpId}`));
  },
  *signOrganizationPasskeyAssertion(input: {
    readonly organization: string;
    readonly rpId: string;
    readonly credentialId: string;
    readonly signedBytes: Uint8Array;
  }) {
    const signedBytes = Uint8Array.from(input.signedBytes);
    server.signed.push({
      organization: input.organization,
      rpId: input.rpId,
      credentialId: input.credentialId,
      signedBytes,
    });
    const signature = yield* e.Effect.tryPromise({
      try: () => crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, signedBytes),
      catch: () =>
        new JiveServerRefused({
          call: "keys:signPasskeyAssertion",
          reason: "the test key could not sign",
        }),
    });
    return new Uint8Array(signature);
  },
  *organizationSshPublicKey(input: { readonly organization: string }) {
    return e.Option.fromUndefinedOr(server.orgSshPublicKeys.get(input.organization));
  },
  clearOrganizationDirectoryCache() {
    server.cacheClears += 1;
  },
});

const recordingPoster = NpmCredentialPosterNotDecidedImpl.mockLayer({
  *unavailableBecause() {
    return e.Option.none();
  },
  *postNpmCredential({ session, credential }: { session: Session; credential: NpmCredential }) {
    server.posted.push({ sessionToken: session.sessionToken, credential });
  },
});

/** A create cache holding one package `jive create` can use; any other name is none it can. */
const licensed: CreatablePackage = {
  name: "jive-abstract-licensed",
  version: "1.1.0",
  inputs: [
    { name: "packageName", input: { _tag: "FreeText" } },
    { name: "license", input: { _tag: "Choice", options: ["MIT", "ISC"] } },
  ],
  hasCreateCode: true,
  otherPublisher: e.Option.none(),
};
const heldCreateCache = WatchedCreateCacheImpl.mockLayer({
  *listPackages() {
    return [{ name: licensed.name, version: licensed.version }];
  },
  *getPackage({ name }: { readonly name: string }) {
    if (name !== licensed.name)
      return yield* new PackageNotCreatable({
        name,
        reason: `npm has no package named ${name}`,
      });
    return licensed;
  },
});

const daemonLayer = (poster: typeof recordingPoster | typeof NpmCredentialPosterNotDecidedImpl.Layer) =>
  e.pipe(
    ExtensionDaemonImpl.Layer,
    e.Layer.provideMerge(fakeLiveQuery),
    e.Layer.provideMerge(CompletionCacheImpl.Layer),
    e.Layer.provideMerge(OrganizationKeyImpl.Layer),
    e.Layer.provideMerge(heldCreateCache),
    e.Layer.provideMerge(poster),
    e.Layer.provideMerge(MachineSignInImpl.Layer),
    e.Layer.provideMerge(MachineIdentityImpl.Layer),
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(fakeServer),
    // Bun reads HOME once at startup, so the scratch home reaches the modules through the platform they ask.
    e.Layer.provideMerge(platformWithHome(scratch)),
    e.Layer.provideMerge(BunServices.layer),
  );

/** Starts the daemon in this process; the returned function stops it, as a restart or a stopped daemon would. */
const startDaemon = () =>
  startServing(
    runExtensionDaemon({ paths, legacyManifestDirs: [manifestDir] }, (fd, command) => {
      commandChecks++;
      // This test process stands in for the installed jive, unless a test says otherwise.
      return command === "jive"
        ? e.Option.getOrElse(peer.maybeIsJive, () => peerIsInstalledJive(fd))
        : e.Option.getOrElse(peer.maybeIsSkillSync, () => peerIsInstalledSkillSync(fd));
    }),
  );
async function startServing(serving: ReturnType<typeof runExtensionDaemon>): Promise<() => Promise<void>> {
  const scope = await e.Effect.runPromise(e.Scope.make());
  await e.Effect.runPromise(e.pipe(serving, e.Scope.provide(scope), e.Effect.provide(daemonLayer(recordingPoster))));
  return () => e.Effect.runPromise(e.Scope.close(scope, e.Exit.void));
}

/** A request as a program that isn't jive would write it. */
interface WireRequest {
  readonly _tag: DaemonRequest["_tag"];
  readonly [field: string]: unknown;
}
type WireResponse = Readonly<Record<string, unknown>>;
const decodeResponse = e.Schema.decodeUnknownSync(
  e.Schema.fromJsonString(
    e.Schema.Struct({
      requestId: e.Schema.String,
      response: e.Schema.Record(e.Schema.String, e.Schema.Unknown),
    }),
  ),
);

interface SocketClient {
  request(request: WireRequest): Promise<WireResponse>;
  requestAt(protocolVersion: number, request: WireRequest): Promise<WireResponse>;
  close(): void;
}

/** Connects directly to the daemon's UNIX socket, sending newline-delimited JSON requests. */
function connectSocket(): SocketClient {
  const socket = createConnection(paths.daemonSocket);
  const waiting = new Map<
    string,
    {
      readonly resolve: (response: WireResponse) => void;
      readonly reject: (error: Error) => void;
    }
  >();
  let buffered = "";
  let next = 0;
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.trim() === "") continue;
      const { requestId, response } = decodeResponse(line);
      const maybePending = e.Option.fromUndefinedOr(waiting.get(requestId));
      waiting.delete(requestId);
      if (e.Option.isSome(maybePending)) maybePending.value.resolve(response);
    }
  });
  socket.on("error", (cause: Error) => {
    for (const pending of waiting.values()) pending.reject(cause);
    waiting.clear();
  });
  const requestAt = (protocolVersion: number, request: WireRequest) =>
    new Promise<WireResponse>((resolve, reject) => {
      next += 1;
      const requestId = `r${next}`;
      waiting.set(requestId, { resolve, reject });
      socket.write(`${JSON.stringify({ protocolVersion, requestId, request })}\n`);
    });
  return {
    request: (request) => requestAt(PROTOCOL_VERSION, request),
    requestAt,
    close: () => {
      socket.destroy();
    },
  };
}

/** One request sent on the daemon's socket itself, as a program on this machine sends what the native host doesn't relay. */
const onSocket = (request: WireRequest) =>
  new Promise<WireResponse>((resolve, reject) => {
    const socket = createConnection(paths.daemonSocket);
    let received = "";
    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "s", request })}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (!received.includes("\n")) return;
      socket.destroy();
      resolve(decodeResponse(received).response);
    });
  });

async function waitFor<A>(input: { readonly probe: () => Promise<e.Option.Option<A>>; readonly what: string }): Promise<A> {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const maybeValue = await input.probe();
    if (e.Option.isSome(maybeValue)) return maybeValue.value;
    await Bun.sleep(200);
  }
  throw new Error(`timed out waiting for ${input.what}`);
}

/** A program that signs in through the daemon's socket the way `jive user login` does. */
const SIGN_IN_FIXTURE = path.join(import.meta.dir, "sign-in-through-daemon.fixture.ts");

/** The caller a request answered in this process names: there is no socket peer to read. */
const TEST_CALLER: SignInCaller = {
  executableNames: ["extension-daemon.test"],
};

const decodeStored = e.Schema.decodeUnknownSync(
  e.Schema.fromJsonString(
    e.Schema.Struct({
      sessionToken: e.Schema.String,
      expiresAt: e.Schema.Number,
    }),
  ),
);
const storedSessionToken = () => decodeStored(readFileSync(paths.sessionFile, "utf8")).sessionToken;

let stopDaemon: () => Promise<void>;
let client: SocketClient;

beforeAll(async () => {
  mkdirSync(path.dirname(manifestDir), { recursive: true });
  stopDaemon = await startDaemon();
  client = connectSocket();
});

afterAll(async () => {
  client.close();
  await stopDaemon();
  rmSync(scratch, { recursive: true, force: true });
});

describe("legacy native-messaging manifest cleanup and socket permissions", () => {
  test("computes the Chrome and Chromium native-messaging directories per OS", () => {
    expect(legacyNativeMessagingDirs({ homeDirectory: "/Users/ada", os: "darwin" })).toEqual([
      "/Users/ada/Library/Application Support/Google/Chrome/NativeMessagingHosts",
      "/Users/ada/Library/Application Support/Chromium/NativeMessagingHosts",
    ]);
    expect(legacyNativeMessagingDirs({ homeDirectory: "/home/ada", os: "linux" })).toEqual([
      "/home/ada/.config/google-chrome/NativeMessagingHosts",
      "/home/ada/.config/chromium/NativeMessagingHosts",
    ]);
    expect(
      legacyNativeMessagingDirs({
        homeDirectory: "C:\\Users\\ada",
        os: "win32",
      }),
    ).toEqual([]);
  });

  test("does not write a Chrome native-messaging manifest on startup", () => {
    expect(existsSync(manifestDir)).toBe(false);
    expect(existsSync(path.join(manifestDir, LEGACY_NATIVE_HOST_MANIFEST_FILENAME))).toBe(false);
    expect(existsSync(path.join(paths.jiveHome, "jive-native-host-from-source"))).toBe(false);
  });

  test("removes stale Chrome and Chromium manifests and source launcher while leaving other manifests untouched", async () => {
    const cleanupRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "jxc-")));
    try {
      const cleanupPaths = jiveHomePaths(cleanupRoot);
      const chromeDir = path.join(cleanupRoot, "chrome", "NativeMessagingHosts");
      const chromiumDir = path.join(cleanupRoot, "chromium", "NativeMessagingHosts");
      const absentDir = path.join(cleanupRoot, "missing", "NativeMessagingHosts");
      mkdirSync(chromeDir, { recursive: true });
      mkdirSync(chromiumDir, { recursive: true });
      mkdirSync(cleanupPaths.jiveHome, { recursive: true });
      const staleChrome = path.join(chromeDir, LEGACY_NATIVE_HOST_MANIFEST_FILENAME);
      const staleChromium = path.join(chromiumDir, LEGACY_NATIVE_HOST_MANIFEST_FILENAME);
      const unrelated = path.join(chromeDir, "com.example.other.json");
      const staleLauncher = path.join(cleanupPaths.jiveHome, "jive-native-host-from-source");
      writeFileSync(staleChrome, '{"name":"sh.jive.daemon"}\n');
      writeFileSync(staleChromium, '{"name":"sh.jive.daemon"}\n');
      writeFileSync(unrelated, '{"name":"com.example.other"}\n');
      writeFileSync(staleLauncher, "#!/bin/sh\n");

      const removed = await e.Effect.runPromise(
        e.pipe(
          cleanupLegacyNativeHostFiles({
            paths: cleanupPaths,
            manifestDirs: [chromeDir, chromiumDir, absentDir],
          }),
          e.Effect.provide(BunServices.layer),
        ),
      );
      expect(removed).toEqual([staleChrome, staleChromium, staleLauncher]);
      expect(existsSync(staleChrome)).toBe(false);
      expect(existsSync(staleChromium)).toBe(false);
      expect(existsSync(staleLauncher)).toBe(false);
      expect(existsSync(unrelated)).toBe(true);
      expect(existsSync(absentDir)).toBe(false);

      // Re-running when absent is a safe no-op.
      const secondRun = await e.Effect.runPromise(
        e.pipe(
          cleanupLegacyNativeHostFiles({
            paths: cleanupPaths,
            manifestDirs: [chromeDir, chromiumDir, absentDir],
          }),
          e.Effect.provide(BunServices.layer),
        ),
      );
      expect(secondRun).toEqual([]);
      expect(existsSync(absentDir)).toBe(false);
    } finally {
      rmSync(cleanupRoot, { recursive: true, force: true });
    }
  });

  test("a stale manifest cleanup failure is non-fatal and daemon startup still serves the socket", async () => {
    const faultyRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "jxf-")));
    const faultyPaths = jiveHomePaths(faultyRoot);
    const faultyManifestDir = path.join(faultyRoot, "chrome", "NativeMessagingHosts");
    // A directory at the manifest file path makes non-recursive `fs.remove` fail with a non-NotFound error.
    mkdirSync(path.join(faultyManifestDir, LEGACY_NATIVE_HOST_MANIFEST_FILENAME), { recursive: true });
    const scope = await e.Effect.runPromise(e.Scope.make());
    try {
      await e.Effect.runPromise(
        e.pipe(
          runExtensionDaemon({
            paths: faultyPaths,
            legacyManifestDirs: [faultyManifestDir],
          }),
          e.Scope.provide(scope),
          e.Effect.provide(daemonLayer(recordingPoster)),
        ),
      );
      expect(statSync(faultyPaths.daemonSocket).mode & 0o777).toBe(0o600);
    } finally {
      await e.Effect.runPromise(e.Scope.close(scope, e.Exit.void));
      rmSync(faultyRoot, { recursive: true, force: true });
    }
  });

  test("keeps the socket owner-only", () => {
    expect(statSync(paths.daemonSocket).mode & 0o777).toBe(0o600);
  });
});

describe("signing in", () => {
  test("starts signed out", async () => {
    expect(await client.request({ _tag: "GetSession" })).toEqual({
      _tag: "SignedOut",
    });
  });

  test("a sign-in request the server won't open is answered with why", async () => {
    server.refuseToOpen = true;
    const response = await client.request({ _tag: "StartSignIn" });
    server.refuseToOpen = false;
    expect(response).toMatchObject({
      _tag: "SignInFailed",
      reason: expect.stringContaining("the test's server refused"),
    });
    expect(await client.request({ _tag: "GetSession" })).toEqual({
      _tag: "SignedOut",
    });
  });

  test("opens a sign-in request signed with this machine's key, naming the program that asked, and answers with its page, never its secret", async () => {
    const response = await client.request({ _tag: "StartSignIn" });
    const opened = last(server.opened);
    expect(response).toEqual({
      _tag: "SigningIn",
      loginUrl: opened.loginUrl,
      expiresAt: new Date(opened.expiresAt).toISOString(),
      approvalDevices: 0,
    });
    const openedFor = last(server.openedFor);
    // This test process runs under Bun.
    expect(last(only(openedFor.callers).executableNames)).toBe(path.basename(realpathSync(process.execPath)));
    expect(openedFor.machine.keyStorage).toBe("file");
    expect(JSON.parse(readFileSync(paths.machineKeyFile, "utf8"))).toMatchObject({ publicKey: openedFor.machine.publicKey });
    expect(statSync(paths.machineKeyFile).mode & 0o777).toBe(0o600);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      Buffer.from(openedFor.machine.publicKey, "base64url"),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const verifies = (signature: string, message: string) =>
      crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signature, "base64url"), new TextEncoder().encode(message));
    expect(await verifies(openedFor.signature, `jive-sign-in-open\n${openedFor.machine.publicKey}\n${openedFor.signedAt}`)).toBe(true);
    const claim = await waitFor({
      probe: async () => e.Array.findFirst(server.claimSignatures, ({ requestId }) => requestId === opened.requestId),
      what: "the daemon's first claim",
    });
    expect(await verifies(claim.signature, `jive-sign-in-claim\n${opened.requestId}`)).toBe(true);
    expect(JSON.stringify(response).includes(opened.claimSecret)).toBe(false);
    expect(await client.request({ _tag: "GetSession" })).toMatchObject({
      _tag: "SigningIn",
      loginUrl: opened.loginUrl,
    });
  });

  test("a sign-in started while one waits joins it: the same page, no second request, and the program is added to it", async () => {
    const other = connectSocket();
    const openedBefore = server.opened.length;
    const [first, second] = await Promise.all([client.request({ _tag: "StartSignIn" }), other.request({ _tag: "StartSignIn" })]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      _tag: "SigningIn",
      loginUrl: last(server.opened).loginUrl,
    });
    expect(server.opened.length).toBe(openedBefore);
    expect(server.joined.filter(({ requestId }) => requestId === last(server.opened).requestId)).toHaveLength(2);
    expect(await other.request({ _tag: "GetSession" })).toEqual(await client.request({ _tag: "GetSession" }));
    other.close();
  });

  test("stores the session in jive's own session file once the person approves, owner-only", { timeout: 30_000 }, async () => {
    server.approved.add(last(server.opened).requestId);
    const signedIn = await waitFor({
      probe: async () => {
        const response = await client.request({ _tag: "GetSession" });
        return e.Option.liftPredicate(response, ({ _tag }) => _tag === "SignedIn");
      },
      what: "the daemon to claim the session",
    });
    expect(JSON.stringify(signedIn).includes(only(server.issuedTokens))).toBe(false);
    expect(storedSessionToken()).toBe(only(server.issuedTokens));
    expect(statSync(paths.sessionFile).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(paths.jiveHome, "daemon-session.json"))).toBe(false);
  });

  test("is still signed in after the daemon restarts", { timeout: 30_000 }, async () => {
    client.close();
    await stopDaemon();
    stopDaemon = await startDaemon();
    client = connectSocket();
    expect(await client.request({ _tag: "GetSession" })).toMatchObject({
      _tag: "SignedIn",
    });
  });

  test("a session the server has ended reads as signed out, before its saved end", async () => {
    writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_session_ended", expiresAt: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });
    expect(await client.request({ _tag: "GetSession" })).toEqual({
      _tag: "SignedOut",
    });
    expect(JSON.parse(readFileSync(paths.sessionFile, "utf8"))).toMatchObject({
      sessionToken: "jive_session_ended",
      endedByServer: true,
    });
  });

  test("a session `jive user login` stored is visible on the daemon socket, past its saved end, with the end the server gives", async () => {
    server.honoured.add("jive_session_from_jive_login");
    writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_session_from_jive_login", expiresAt: Date.now() - 1000 })}\n`, { mode: 0o600 });
    expect(await client.request({ _tag: "GetSession" })).toEqual({
      _tag: "SignedIn",
      username: "tester",
      expiresAt: new Date(server.sessionEndsAt).toISOString(),
      confirmedByServer: true,
    });
    expect(JSON.parse(readFileSync(paths.sessionFile, "utf8"))).toMatchObject({
      expiresAt: server.sessionEndsAt,
      username: "tester",
    });
  });

  test("a direct whoami renews its account session and GetSession checks do not", async () => {
    const sessionToken = "jive_session_whoami";
    server.honoured.add(sessionToken);
    writeFileSync(paths.sessionFile, JSON.stringify({ sessionToken, expiresAt: Date.now() + 1000 }), { mode: 0o600 });
    const renewals = server.explicitRenewals.length;
    expect(await client.request({ _tag: "GetSession" })).toMatchObject({
      _tag: "SignedIn",
    });
    expect(server.explicitRenewals).toHaveLength(renewals);
    expect(await onSocket({ _tag: "WhoAmI" })).toMatchObject({
      _tag: "SignedIn",
    });
    expect(server.explicitRenewals.slice(renewals)).toEqual([sessionToken]);
  });

  test("with the server unreachable, the stored session is signed in but unconfirmed, with the saved username and the server's address", async () => {
    const before = readFileSync(paths.sessionFile, "utf8");
    server.reachable = false;
    try {
      expect(await client.request({ _tag: "GetSession" })).toEqual({
        _tag: "SignedIn",
        username: "tester",
        expiresAt: new Date(decodeStored(before).expiresAt).toISOString(),
        confirmedByServer: false,
        unreachableServerUrl: "https://api.jive.example",
      });
      expect(readFileSync(paths.sessionFile, "utf8")).toBe(before);
    } finally {
      server.reachable = true;
    }
  });
});

test("user whoami and logout use the daemon socket and the same personal session", { timeout: 30_000 }, async () => {
  // Paired CI puts the compiled CLI beside a private copy of Bun so the daemon can check the real peer.
  const installed = e.Option.contains(e.Option.fromUndefinedOr(process.env["JIVE_TEST_INSTALLED_CLI"]), "1");
  const program = installed
    ? [installedCommandPath(process.execPath, TOOL_NAME)]
    : [process.execPath, path.join(import.meta.dir, "..", "..", "entrypoints", "jive.ts")];
  const run = async (command: string) => {
    const child = Bun.spawn([...program, "user", command], {
      env: { ...currentEnvironment(), HOME: scratch },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exitCode, stdout, stderr };
  };
  const sessionToken = "jive_session_user_commands";
  const maybeOriginal = existsSync(paths.sessionFile) ? e.Option.some(readFileSync(paths.sessionFile)) : e.Option.none();
  const maybePreviousPeer = peer.maybeIsJive;
  if (installed) peer.maybeIsJive = e.Option.none();
  server.honoured.add(sessionToken);
  try {
    writeFileSync(paths.sessionFile, JSON.stringify({ sessionToken, expiresAt: server.sessionEndsAt }), { mode: 0o600 });
    expect(await run("whoami")).toEqual({
      exitCode: 0,
      stdout: "tester\n\nOrganizations\n  acme (admin, engineering)\n  studio (no teams)\n",
      stderr: "",
    });
    expect(await run("logout")).toEqual({
      exitCode: 0,
      stdout: "Signed out of Jive on this machine\n",
      stderr: "",
    });
    expect(await onSocket({ _tag: "GetSession" })).toEqual({
      _tag: "SignedOut",
    });
  } finally {
    peer.maybeIsJive = maybePreviousPeer;
    server.honoured.delete(sessionToken);
    if (e.Option.isSome(maybeOriginal)) writeFileSync(paths.sessionFile, maybeOriginal.value, { mode: 0o600 });
    else rmSync(paths.sessionFile, { force: true });
  }
});

describe("two programs signing in at once", () => {
  test("each its own process: one request names both, and both get the session once it is approved", { timeout: 60_000 }, async () => {
    await client.request({ _tag: "SignOut" });
    const openedBefore = server.opened.length;
    const checksBefore = commandChecks;
    const joinedBefore = server.joined.length;
    const start = () =>
      Bun.spawn([process.execPath, SIGN_IN_FIXTURE, "synthetic-credential"], {
        argv0: "synthetic-launch-name",
        env: { ...currentEnvironment(), HOME: scratch },
        stdout: "pipe",
        stderr: "pipe",
      });
    const programs = [start(), start()];
    const request = await waitFor({
      probe: async () =>
        server.opened.length === openedBefore + 1 && server.joined.length === joinedBefore + 1 ? e.Array.last(server.opened) : e.Option.none(),
      what: "one request, with the second program joined to it",
    });
    server.approved.add(request.requestId);
    const finished = await Promise.all(
      programs.map(async (child) => ({
        exitCode: await child.exited,
        stdout: await new Response(child.stdout).text(),
        stderr: await new Response(child.stderr).text(),
      })),
    );
    expect(finished).toEqual(
      [0, 1].map(() => ({
        exitCode: 0,
        stdout: `page ${request.loginUrl}\nsigned in jive_session_${request.requestId}\n`,
        stderr: "",
      })),
    );
    expect(server.opened.length).toBe(openedBefore + 1);
    expect(commandChecks).toBe(checksBefore);
    expect(last(server.joined).requestId).toBe(request.requestId);
    const executable = path.basename(realpathSync(process.execPath));
    for (const caller of [only(last(server.openedFor).callers), last(server.joined).caller]) {
      expect(caller.executableNames.slice(-2)).toEqual([executable, executable]);
      expect(JSON.stringify(caller)).not.toContain("synthetic-credential");
      expect(JSON.stringify(caller)).not.toContain("synthetic-launch-name");
      expect(JSON.stringify(caller)).not.toContain(path.basename(SIGN_IN_FIXTURE, ".ts"));
    }
    expect(storedSessionToken()).toBe(`jive_session_${request.requestId}`);
  });
});

test("a missing or changed socket peer cannot gain privileges, even during a command check", () => {
  let identity = "connected";
  const check = connectionCheck(
    () => identity,
    () => true,
  );
  expect(check("jive")).toBe(true);
  identity = "replaced";
  expect(check("jive")).toBe(false);
  const changesDuringCheck = connectionCheck(
    () => identity,
    () => {
      identity = "replaced again";
      return true;
    },
  );
  expect(changesDuringCheck("skill-sync")).toBe(false);
  const unavailable = connectionCheck(
    () => {
      throw new Error("exited");
    },
    () => true,
  );
  expect(unavailable("jive")).toBe(false);
});

describe("provisioning as the person", () => {
  const request = {
    _tag: "Provision",
    kind: "convex-deployment",
    instance: { name: "acme" },
    repositoryOwner: "acme",
    repositoryName: "acme-organization",
    environment: "latest",
  } as const;
  const named: NamedPipeline = {
    repository: { owner: "acme", name: "acme-organization" },
    maybeEnvironment: e.Option.some("latest"),
  };
  /** `jive provision`'s client, over the daemon's real socket: this test process is the program on its other end. */
  const ask = () =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.daemonClient).provision({
            kind: request.kind,
            instance: request.instance,
            pipeline: named,
          });
        }),
        e.Effect.provide(DaemonClientImpl.Layer),
        e.Effect.provide(platformWithHome(scratch)),
      ),
    );

  test("a program on this machine provisions with the stored session for the pipeline it names, and the token stays in the daemon", async () => {
    const answer = await ask();
    expect(answer).toEqual(
      ProvisionAnswer.Ready({
        instanceId: "org",
        outputs: { deployKey: "prod:secret|key" },
      }),
    );
    expect(server.provisioned).toEqual([
      {
        sessionToken: storedSessionToken(),
        kind: "convex-deployment",
        instance: { name: "acme" },
        maybePipeline: e.Option.some(named),
      },
    ]);
    expect(JSON.stringify(answer)).not.toContain(storedSessionToken());
  });

  test("with nothing passed to it, as jive-daemon starts it, the daemon refuses a program that isn't the installed jive", { timeout: 30_000 }, async () => {
    const asked = server.provisioned.length;
    client.close();
    await stopDaemon();
    stopDaemon = await startServing(runExtensionDaemon({ paths, legacyManifestDirs: [] }));
    try {
      expect(await ask()).toMatchObject({
        _tag: "Refused",
        reason: expect.stringContaining("only for the jive installed beside it"),
      });
      expect(server.provisioned.length).toBe(asked);
    } finally {
      await stopDaemon();
      stopDaemon = await startDaemon();
      client = connectSocket();
    }
  });

  test("the server's other answers and an unreachable server come back as they are", async () => {
    for (const answer of [
      ProvisionAnswer.Refused({ reason: "not yours" }),
      ProvisionAnswer.InProgress({ retryAfterSeconds: 3 }),
      ProvisionAnswer.PersonNeeded({
        reason: "npm asks",
        url: "https://npm.example",
      }),
      ProvisionAnswer.PasskeyApproval({
        reason: "npm asks",
        url: "https://npm.example",
        rpId: "www.npmjs.com",
        maybePasskeyId: e.Option.some("org-passkey"),
      }),
      ProvisionAnswer.PasskeyApproval({
        reason: "npm asks",
        url: "https://npm.example",
        rpId: "www.npmjs.com",
        maybePasskeyId: e.Option.none(),
      }),
    ]) {
      server.provisionAnswer = answer;
      expect(await ask()).toEqual(answer);
    }
    server.reachable = false;
    expect(await ask()).toEqual(
      ProvisionAnswer.Refused({
        reason: "could not reach https://api.jive.example: TransportError",
      }),
    );
    server.reachable = true;
  });

  test("any program but the installed jive is refused before the server is asked, whatever its programs are called", async () => {
    const asked = server.provisioned.length;
    for (const programs of [["zsh", "jive"], ["zsh", "jive-ssh"], ["an unidentified program"], []]) {
      const answer = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            return yield* (yield* modules.extensionDaemon).answerLine({
              line: JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                requestId: "r",
                request,
              }),
              caller: { executableNames: programs },
              isInstalled: () => false,
            });
          }),
          e.Effect.provide(daemonLayer(recordingPoster)),
        ),
      );
      expect(answer.response).toMatchObject({
        _tag: "ProvisionRefused",
        reason: expect.stringContaining("only for the jive installed beside it"),
      });
    }
    expect(server.provisioned.length).toBe(asked);
  });

  test("a real connection from a program that isn't the installed jive is refused, decided from the socket", async () => {
    const asked = server.provisioned.length;
    peer.maybeIsJive = e.Option.none();
    try {
      expect(await ask()).toMatchObject({
        _tag: "Refused",
        reason: expect.stringContaining("only for the jive installed beside it"),
      });
    } finally {
      peer.maybeIsJive = e.Option.some(true);
    }
    expect(server.provisioned.length).toBe(asked);
  });

  test("a machine signed out of Jive provisions nothing", async () => {
    const stored = readFileSync(paths.sessionFile, "utf8");
    const asked = server.provisioned.length;
    rmSync(paths.sessionFile);
    try {
      expect(await ask()).toEqual(
        ProvisionAnswer.Refused({
          reason: "this machine is not signed in to Jive; run `jive user login` first",
        }),
      );
    } finally {
      writeFileSync(paths.sessionFile, stored, { mode: 0o600 });
    }
    expect(server.provisioned.length).toBe(asked);
  });
});

describe("creating an organization as the person", () => {
  const selfHosted: NewOrganization = {
    name: "acme",
    convexServer: {
      hosting: "selfHosted",
      url: "http://127.0.0.1:3210",
      adminKey: "acme|admin-secret",
    },
  };
  const managed: NewOrganization = {
    name: "acme",
    convexServer: { hosting: "managed" },
  };
  /** `jive create`'s client, over the daemon's real socket: this test process is the program on its other end. */
  const ask = (organization: NewOrganization) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.daemonClient).createOrganization(organization);
        }),
        e.Effect.result,
        e.Effect.provide(DaemonClientImpl.Layer),
        e.Effect.provide(platformWithHome(scratch)),
      ),
    );
  const refusal = (reason: unknown) => e.Result.fail(expect.objectContaining({ _tag: "DaemonRefused", message: reason }));

  test("only the installed CLI can choose a repository through the daemon's saved session", async () => {
    const input = {
      name: "acme",
      repository: { owner: "another-owner", name: "infra" },
    };
    const choose = () =>
      e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            return yield* (yield* modules.daemonClient).chooseOrganizationRepository(input);
          }),
          e.Effect.result,
          e.Effect.provide(DaemonClientImpl.Layer),
          e.Effect.provide(platformWithHome(scratch)),
        ),
      );
    const before = server.repositoriesAsked.length;
    peer.maybeIsJive = e.Option.none();
    try {
      expect(await choose()).toEqual(refusal(expect.stringContaining("only for the jive installed beside it")));
    } finally {
      peer.maybeIsJive = e.Option.some(true);
    }
    expect(server.repositoriesAsked.length).toBe(before);
    expect(await choose()).toEqual(
      e.Result.succeed({
        status: "recorded",
        repository: input.repository,
        remaining: e.Option.none(),
      }),
    );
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
    expect(last(server.organizationsAsked)).toEqual({
      sessionToken: storedSessionToken(),
      ...selfHosted,
    });
    expect(JSON.stringify(answer)).not.toContain("admin-secret");
  });

  test("the server's refusal and an unreachable server come back with their reason", async () => {
    server.maybeOrganizationRefusal = e.Option.some("This account may not create an organization.");
    expect(await ask(managed)).toEqual(refusal("This account may not create an organization."));
    server.maybeOrganizationRefusal = e.Option.none();
    server.reachable = false;
    expect(await ask(selfHosted)).toEqual(refusal("could not reach https://api.jive.example: TransportError"));
    server.reachable = true;
  });

  test("any program but the installed jive is refused before the server is asked, decided from the socket", async () => {
    const asked = server.organizationsAsked.length;
    peer.maybeIsJive = e.Option.none();
    try {
      expect(await ask(managed)).toEqual(refusal(expect.stringContaining("only for the jive installed beside it")));
    } finally {
      peer.maybeIsJive = e.Option.some(true);
    }
    expect(server.organizationsAsked.length).toBe(asked);
  });

  test("a machine signed out of Jive creates nothing", async () => {
    const stored = readFileSync(paths.sessionFile, "utf8");
    const asked = server.organizationsAsked.length;
    rmSync(paths.sessionFile);
    try {
      expect(await ask(managed)).toEqual(refusal("this machine is not signed in to Jive; run `jive user login` first"));
    } finally {
      writeFileSync(paths.sessionFile, stored, { mode: 0o600 });
    }
    expect(server.organizationsAsked.length).toBe(asked);
  });
});

test("only the installed skill-sync daemon can proxy worker calls, even when the caller is installed jive", async () => {
  const ask = (request: DaemonRequest, isInstalledSkillSync: boolean) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.extensionDaemon).answerLine({
            line: e.Schema.encodeSync(e.Schema.fromJsonString(RequestEnvelope))({
              protocolVersion: PROTOCOL_VERSION,
              requestId: "worker",
              request,
            }),
            caller: { executableNames: ["skill-sync-daemon"] },
            isInstalled: (command) => command === "jive" || (command === "skill-sync" && isInstalledSkillSync),
          });
        }),
        e.Effect.provide(daemonLayer(recordingPoster)),
      ),
    );
  const fnReq: DaemonRequest = {
    _tag: "ProxyOrganizationWorkerFunction",
    organization: "ozyman42",
    kind: "query",
    path: "workers:budgets",
    argsJson: "{}",
  };
  const httpReq: DaemonRequest = {
    _tag: "ProxyOrganizationWorkerHttp",
    organization: "ozyman42",
    method: "POST",
    pathAndQuery: "/worker/feedback",
    contentType: e.Option.some("application/json"),
    bodyBase64: e.Option.some(Buffer.from('{"item":"i1","text":"hi"}').toString("base64")),
  };
  expect((await ask(fnReq, false)).response).toMatchObject({ _tag: "Refused" });
  expect((await ask(httpReq, false)).response).toMatchObject({
    _tag: "Refused",
  });
  const fnAnswer = await ask(fnReq, true);
  expect(fnAnswer.response).toMatchObject({
    _tag: "ProxiedWorkerFunction",
    status: 200,
  });
  expect(JSON.stringify(fnAnswer)).not.toContain(storedSessionToken());
  const httpAnswer = await ask(httpReq, true);
  expect(httpAnswer.response).toMatchObject({
    _tag: "ProxiedWorkerHttp",
    status: 200,
  });
  expect(JSON.stringify(httpAnswer)).not.toContain(storedSessionToken());
});

describe("a live wait on a worker query", () => {
  const waitRequest = (more: object = {}): WireRequest => ({
    _tag: "AwaitOrganizationWorkerQuery",
    organization: "acme",
    path: "workers:waiting",
    argsJson: JSON.stringify({ steps: [{ workflow: "review", step: "write" }] }),
    waitSeconds: 600,
    ...more,
  });
  const ANSWER = JSON.stringify([{ workflow: "review", step: "write", heads: ["f1"] }]);
  /** Runs `run` with this test process taken for the installed skill-sync daemon. */
  const asSkillSync = async <A>(run: () => Promise<A>): Promise<A> => {
    const maybePrevious = peer.maybeIsSkillSync;
    peer.maybeIsSkillSync = e.Option.some(true);
    try {
      return await run();
    } finally {
      peer.maybeIsSkillSync = maybePrevious;
    }
  };
  /** Waits for what the daemon does on its own time, a second at most. */
  const until = async (check: () => boolean) => {
    for (let tries = 0; tries < 200 && !check(); tries++) await Bun.sleep(5);
    expect(check()).toBe(true);
  };

  test("answers the first answer that differs, with the session added inside the daemon and never in its answer", () =>
    asSkillSync(async () => {
      const waiter = connectSocket();
      try {
        const pending = waiter.request(waitRequest({ skipJson: "[]" }));
        await until(() => live.open === 1);
        expect(lastAsked()).toMatchObject({
          url: "https://acme.convex.cloud",
          path: "workers:waiting",
          args: { steps: [{ workflow: "review", step: "write" }], sessionToken: DERIVED_TOKEN },
          maybeSkipJson: e.Option.some("[]"),
        });
        answerLive(e.Effect.succeed(e.Option.some(ANSWER)));
        const response = await pending;
        expect(response).toEqual({ _tag: "WorkerQueryAnswer", valueJson: ANSWER });
        expect(JSON.stringify(response)).not.toContain(DERIVED_TOKEN);
        expect(JSON.stringify(response)).not.toContain(storedSessionToken());
        await until(() => live.open === 0);
      } finally {
        waiter.close();
      }
    }));

  test("waits ten minutes at most, and then says it ended", () =>
    asSkillSync(async () => {
      const waiter = connectSocket();
      try {
        const pending = waiter.request(waitRequest({ waitSeconds: 86_400 }));
        await until(() => live.open === 1);
        expect(lastAsked().untilMs).toBeLessThanOrEqual(Date.now() + 600_000);
        answerLive(e.Effect.succeed(e.Option.none()));
        expect(await pending).toEqual({ _tag: "WorkerQueryWaitEnded" });
      } finally {
        waiter.close();
      }
    }));

  test("holds one wait per organization: a newer one ends the one before it", () =>
    asSkillSync(async () => {
      const first = connectSocket();
      const second = connectSocket();
      try {
        const earlier = first.request(waitRequest());
        await until(() => live.open === 1);
        const later = second.request(waitRequest());
        expect(await earlier).toEqual({ _tag: "WorkerQueryWaitEnded" });
        await until(() => live.open === 1 && live.waiting.length === 1);
        answerLive(e.Effect.succeed(e.Option.some(ANSWER)));
        expect(await later).toEqual({ _tag: "WorkerQueryAnswer", valueJson: ANSWER });
        await until(() => live.open === 0);
      } finally {
        first.close();
        second.close();
      }
    }));

  test("ends its subscription as soon as the connection that asked closes", () =>
    asSkillSync(async () => {
      const waiter = connectSocket();
      // Never answered: its connection closes first.
      const abandoned = waiter.request(waitRequest());
      await until(() => live.open === 1);
      waiter.close();
      await until(() => live.open === 0 && live.waiting.length === 0);
      expect(abandoned).toBeInstanceOf(Promise);
    }));

  test("passes on the deployment's refusal, and refuses an answer holding a credential", () =>
    asSkillSync(async () => {
      const waiter = connectSocket();
      try {
        const refused = waiter.request(waitRequest());
        await until(() => live.open === 1);
        answerLive(e.Effect.fail(new LiveQueryFailed({ reason: "WorkerRefused: This worker's token doesn't allow this." })));
        expect(await refused).toEqual({ _tag: "Refused", reason: "WorkerRefused: This worker's token doesn't allow this." });
        const echoed = waiter.request(waitRequest());
        await until(() => live.open === 1);
        answerLive(e.Effect.succeed(e.Option.some(JSON.stringify([DERIVED_TOKEN]))));
        expect(await echoed).toEqual({ _tag: "Refused", reason: "The server returned a credential in its reply." });
      } finally {
        waiter.close();
      }
    }));

  test("is refused to any program but the installed skill-sync daemon, and for a query it may not watch", async () => {
    const asked = live.asked.length;
    expect(await client.request(waitRequest())).toMatchObject({ _tag: "Refused", reason: expect.stringContaining("installed skill-sync daemon") });
    await asSkillSync(async () => {
      expect(await client.request(waitRequest({ path: "workers:take" }))).toEqual({
        _tag: "Refused",
        reason: "Worker proxy does not allow watching workers:take.",
      });
    });
    expect(live.asked.length).toBe(asked);
  });
});

describe("signing as this machine for skill-sync", () => {
  const ask = (request: DaemonRequest, isInstalledSkillSync: boolean) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.extensionDaemon).answerLine({
            line: JSON.stringify({
              protocolVersion: PROTOCOL_VERSION,
              requestId: "machine",
              request,
            }),
            caller: { executableNames: ["skill-sync-daemon"] },
            isInstalled: (command) => command === "jive" || (command === "skill-sync" && isInstalledSkillSync),
          });
        }),
        e.Effect.provide(daemonLayer(recordingPoster)),
      ),
    );
  const verifies = async (input: { readonly publicKey: string; readonly signature: string; readonly message: string }) =>
    crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await crypto.subtle.importKey("raw", Buffer.from(input.publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]),
      Buffer.from(input.signature, "base64url"),
      new TextEncoder().encode(input.message),
    );

  const publicKeyOf = async (isInstalledSkillSync: boolean): Promise<string> => {
    const { response } = await ask({ _tag: "DescribeMachine" }, isInstalledSkillSync);
    if (response._tag !== "MachineDescribed") throw new Error(`DescribeMachine answered ${JSON.stringify(response)}`);
    return response.publicKey;
  };

  test("any program gets the machine's public key, the one Jive's own sign-in names", async () => {
    const publicKey = await publicKeyOf(false);
    expect(Buffer.from(publicKey, "base64url")).toHaveLength(65);
    const own = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.machineIdentity).describe();
        }),
        e.Effect.provide(daemonLayer(recordingPoster)),
      ),
    );
    expect(publicKey).toBe(own.publicKey);
  });

  test("the installed skill-sync daemon gets the key's signature of its message under skill-sync's prefix, never of the message alone", async () => {
    const publicKey = await publicKeyOf(true);
    const { response } = await ask(
      {
        _tag: "SignAsMachine",
        program: "skill-sync",
        message: "skill-sync-session\nchallenge",
      },
      true,
    );
    if (response._tag !== "MachineSigned") throw new Error(`SignAsMachine answered ${JSON.stringify(response)}`);
    expect(
      await verifies({
        publicKey,
        signature: response.signature,
        message: "jive-program-signature\nskill-sync\nskill-sync-session\nchallenge",
      }),
    ).toBe(true);
    expect(
      await verifies({
        publicKey,
        signature: response.signature,
        message: "skill-sync-session\nchallenge",
      }),
    ).toBe(false);
  });

  test("any other program is refused a signature, the installed jive included", async () => {
    const { response } = await ask(
      {
        _tag: "SignAsMachine",
        program: "skill-sync",
        message: "jive-sign-in-claim\nrequest",
      },
      false,
    );
    expect(response._tag).toBe("Refused");
  });
});

describe("the npm credential", () => {
  test("is ready to post once signed in", async () => {
    expect(await client.request({ _tag: "GetNpmConnectionReadiness" })).toEqual({ _tag: "Ready" });
  });

  test("is posted with this machine's session, and nothing about it comes back", async () => {
    const credential = { npmUser: "chaine.dance", token: "npm_test-token" };
    expect(await client.request({ _tag: "PostNpmCredential", credential })).toEqual({ _tag: "Posted" });
    expect(last(server.posted)).toEqual({
      sessionToken: storedSessionToken(),
      credential,
    });
  });

  test("is not ready while which Jive service takes it is undecided, the poster jive ships", async () => {
    const answer = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const daemon = yield* modules.extensionDaemon;
          return yield* daemon.answerLine({
            line: JSON.stringify({
              protocolVersion: PROTOCOL_VERSION,
              requestId: "r",
              request: { _tag: "GetNpmConnectionReadiness" },
            }),
            caller: TEST_CALLER,
            isInstalled: () => false,
          });
        }),
        e.Effect.provide(daemonLayer(NpmCredentialPosterNotDecidedImpl.Layer)),
      ),
    );
    expect(answer.response).toMatchObject({
      _tag: "NotReady",
      reason: expect.stringContaining("still being decided"),
    });
  });
});

describe("connecting a system", () => {
  const oneTimeCode = {
    code: "the-code",
    codeVerifier: "v".repeat(43),
    redirectUri: "http://127.0.0.1:51739/callback",
  };
  const request = {
    _tag: "ConnectSystem",
    system: "github",
    oneTimeCode,
  } as const;

  beforeAll(() => {
    const sessionToken = "jive_session_github_fixture";
    server.honoured.add(sessionToken);
    writeFileSync(paths.sessionFile, JSON.stringify({ sessionToken, expiresAt: Date.now() + 3_600_000 }), { mode: 0o600 });
  });

  test("lists the organizations the account owns", async () => {
    expect(await client.request({ _tag: "ListConnectable", system: "github" })).toEqual({ _tag: "Connectables", organizations: ["acme", "acme-labs"] });
  });

  test("sends the one-time code with this machine's session, and answers the account only", async () => {
    expect(await client.request(request)).toEqual({
      _tag: "SystemConnected",
      account: "octocat",
    });
    expect(last(server.connected)).toEqual({
      sessionToken: storedSessionToken(),
      oneTimeCode,
    });
  });

  test("extra credentials and a caller-selected organization go no further", async () => {
    await client.request({
      ...request,
      organization: "other",
      token: "gho_token",
      oneTimeCode: { ...oneTimeCode, accessToken: "gho_token" },
    });
    expect(last(server.connected)).toEqual({
      sessionToken: storedSessionToken(),
      oneTimeCode,
    });
  });

  test.each([
    {
      name: "a token in place of the code's parts",
      oneTimeCode: { accessToken: "gho_token" },
    },
    {
      name: "a verifier GitHub would refuse",
      oneTimeCode: { ...oneTimeCode, codeVerifier: "short" },
    },
    {
      name: "a redirect to another machine",
      oneTimeCode: {
        ...oneTimeCode,
        redirectUri: "https://example.com/callback",
      },
    },
    {
      name: "a code too long to be one",
      oneTimeCode: { ...oneTimeCode, code: "c".repeat(513) },
    },
  ])("refuses $name, and the server isn't asked", async ({ oneTimeCode }) => {
    const before = server.connected.length;
    // Asked of the daemon itself: it answers an unreadable request with no id, which a caller waiting on its own never gets.
    const answer = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          const daemon = yield* modules.extensionDaemon;
          return yield* daemon.answerLine({
            line: JSON.stringify({
              protocolVersion: PROTOCOL_VERSION,
              requestId: "r",
              request: { ...request, oneTimeCode },
            }),
            caller: TEST_CALLER,
            isInstalled: () => false,
          });
        }),
        e.Effect.provide(daemonLayer(NpmCredentialPosterNotDecidedImpl.Layer)),
      ),
    );
    expect(answer.response._tag).toBe("Failed");
    expect(JSON.stringify(answer)).not.toContain("gho_token");
    expect(server.connected.length).toBe(before);
  });

  test("says why the server refused, and what of the sign-in before it still works", async () => {
    server.connection = SystemConnection.Refused({
      reason: "This account doesn't own this organization.",
    });
    expect(await client.request(request)).toEqual({
      _tag: "SystemNotConnected",
      reason: "This account doesn't own this organization.",
    });
    server.connection = SystemConnection.Connected({
      account: "octocat",
      maybePreviousNotEnded: e.Option.some("GitHub didn't answer"),
    });
    expect(await client.request(request)).toEqual({
      _tag: "SystemConnected",
      account: "octocat",
      previousNotEnded: "GitHub didn't answer",
    });
  });
});

describe("the create cache", () => {
  /** Asks the daemon on its socket the way `jive create` does, through jive's own daemon client. */
  const ask = <A, E>(question: (client: IDaemonClient) => EffectGen<A, E>) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* question(yield* modules.daemonClient);
        }),
        e.Effect.result,
        e.Effect.provide(e.pipe(DaemonClientImpl.Layer, e.Layer.provideMerge(platformWithHome(scratch)))),
      ),
    );

  test("lists the packages jive create can use, on the socket", async () => {
    expect(await ask((client) => client.listCreatablePackages())).toEqual(e.Result.succeed([{ name: "jive-abstract-licensed", version: "1.1.0" }]));
  });

  test("answers one package with its inputs and each choice's options, on the socket", async () => {
    expect(await ask((client) => client.getCreatablePackage({ name: "jive-abstract-licensed" }))).toEqual(e.Result.succeed(licensed));
  });

  test("answers a name that is no package jive create can use with why, on the socket", async () => {
    expect(await ask((client) => client.getCreatablePackage({ name: "jive-abstract-missing" }))).toEqual(
      e.Result.fail(
        new PackageNotCreatable({
          name: "jive-abstract-missing",
          reason: "npm has no package named jive-abstract-missing",
        }),
      ),
    );
  });
});

describe("the organization passkey and SSH key", () => {
  const organization = "jive-sh";
  const challenge = Uint8Array.from([9, 8, 7, 6]);
  const rpId = "www.npmjs.com";
  const origin = "https://www.npmjs.com";
  const orgCredentialIdUrl = bytesToBase64Url(CREDENTIAL_ID);
  const personalCredentialIdUrl = bytesToBase64Url(Uint8Array.from([99, 98, 97, 96, 95, 94, 93, 92]));

  const remember = () => {
    server.honoured.add("jive_session_passkey");
    writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_session_passkey", expiresAt: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });
  };

  test("refuses when this machine is signed out", async () => {
    writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_session_passkey_dead", expiresAt: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });
    const response = await client.request({
      _tag: "AnswerSecurityKey",
      kind: "get",
      organization,
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    expect(response).toEqual({
      _tag: "SecurityKeyRefused",
      reason: "this machine is not signed in to Jive",
    });
  });

  test("a get refuses when no passkey is registered for the relying party so personal passkeys fall through", async () => {
    remember();
    server.registeredPasskeys.clear();
    const signedBefore = server.signed.length;
    const response = await client.request({
      _tag: "AnswerSecurityKey",
      kind: "get",
      organization,
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    expect(response).toMatchObject({ _tag: "SecurityKeyRefused" });
    expect(String(response["reason"]).includes(bytesToBase64Url(challenge))).toBe(false);
    expect(server.signed).toHaveLength(signedBefore);
  });

  test("a create calls keys:createPasskey only, never signs, and returns fmt none attestation without a signature", async () => {
    remember();
    server.registeredPasskeys.clear();
    const signedBefore = server.signed.length;
    const response = await client.request({
      _tag: "AnswerSecurityKey",
      kind: "create",
      organization,
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
    });
    expect(response).toMatchObject({ _tag: "SecurityKeyAnswer" });
    expect(response).not.toHaveProperty("signature");
    expect(server.signed).toHaveLength(signedBefore);
    expect(last(server.createdPasskeys)).toEqual({
      organization,
      rpId,
      origin,
    });
    const spki = readBase64(signingSpki);
    expect(spki._tag).toBe("Read");
    if (spki._tag !== "Read") return;
    const built = buildCeremony({
      kind: "create",
      challenge,
      rpId,
      origin,
      crossOrigin: false,
      credentialId: CREDENTIAL_ID,
      publicKeySpki: spki.bytes,
    });
    expect(built._tag).toBe("Built");
    if (built._tag !== "Built" || built.ceremony._tag !== "create") return;
    expect(readBase64(String(response["attestationObject"]))).toEqual({
      _tag: "Read",
      bytes: built.ceremony.attestationObject,
    });
    expect(readBase64(String(response["authenticatorData"]))).toEqual({
      _tag: "Read",
      bytes: built.ceremony.authenticatorData,
    });
  });

  test("a get refuses when allowCredentials excludes the organization's passkey so personal passkeys fall through", async () => {
    remember();
    const signedBefore = server.signed.length;
    const response = await client.request({
      _tag: "AnswerSecurityKey",
      kind: "get",
      organization,
      challenge: bytesToBase64Url(challenge),
      rpId,
      origin,
      crossOrigin: false,
      allowCredentials: [personalCredentialIdUrl],
    });
    expect(response).toMatchObject({
      _tag: "SecurityKeyRefused",
      reason: expect.stringContaining("allowCredentials"),
    });
    expect(server.signed).toHaveLength(signedBefore);
  });

  test("a get signs when allowCredentials includes the organization's passkey (and when allowCredentials is omitted)", async () => {
    remember();
    const built = buildCeremony({
      kind: "get",
      challenge,
      rpId,
      origin,
      crossOrigin: false,
      credentialId: CREDENTIAL_ID,
    });
    expect(built._tag).toBe("Built");
    if (built._tag !== "Built" || built.ceremony._tag !== "get") return;

    for (const allowed of [{ allowCredentials: [personalCredentialIdUrl, orgCredentialIdUrl] }, {}, { allowCredentials: [] }]) {
      const response = await client.request({
        _tag: "AnswerSecurityKey",
        kind: "get",
        organization,
        challenge: bytesToBase64Url(challenge),
        rpId,
        origin,
        crossOrigin: false,
        ...allowed,
      });
      expect(response).toMatchObject({ _tag: "SecurityKeyAnswer" });
      expect(response).not.toHaveProperty("attestationObject");
      expect(last(server.signed)).toEqual({
        organization,
        rpId,
        credentialId: orgCredentialIdUrl,
        signedBytes: built.ceremony.signedBytes,
      });
      const signature = readBase64(String(response["signature"]));
      expect(signature._tag).toBe("Read");
      if (signature._tag !== "Read") return;
      expect(readBase64(String(response["authenticatorData"]))).toEqual({
        _tag: "Read",
        bytes: built.ceremony.authenticatorData,
      });
      expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyingKey, signature.bytes, built.ceremony.signedBytes)).toBe(true);
    }
  });

  test("automated browser processes can call AnswerSecurityKey directly over the daemon socket via DaemonClient", async () => {
    remember();
    const response = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.daemonClient).answerSecurityKey({
            kind: "get",
            organization,
            challenge: bytesToBase64Url(challenge),
            rpId,
            origin,
            crossOrigin: false,
            allowCredentials: e.Option.some([orgCredentialIdUrl]),
          });
        }),
        e.Effect.provide(e.pipe(DaemonClientImpl.Layer, e.Layer.provideMerge(platformWithHome(scratch)))),
      ),
    );
    expect(response._tag).toBe("SecurityKeyAnswer");
  });

  test("the daemon client receives the declaring organization or a refusal over the socket", async () => {
    remember();
    const resolve = (owner: string) =>
      e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            return yield* (yield* modules.daemonClient).resolveGitHostOrganization(owner);
          }),
          e.Effect.result,
          e.Effect.provide(e.pipe(DaemonClientImpl.Layer, e.Layer.provideMerge(platformWithHome(scratch)))),
        ),
      );
    expect(await resolve("ACME-LABS")).toEqual(e.Result.succeed("studio"));
    expect(await resolve("studio")).toEqual(e.Result.fail(expect.objectContaining({ _tag: "DaemonRefused" })));
  });

  test("GetOrganizationSshPublicKey caches the org SSH key on the local socket", async () => {
    remember();
    const orgPub = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockOrgSshPublicKey123456789012345678901234 jive.sh";
    server.orgSshPublicKeys.set("acme", orgPub);
    const fetched = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.daemonClient).getOrganizationSshPublicKey({ organization: "acme" });
        }),
        e.Effect.provide(e.pipe(DaemonClientImpl.Layer, e.Layer.provideMerge(platformWithHome(scratch)))),
      ),
    );
    expect(fetched).toEqual({
      organization: "acme",
      publicKey: orgPub,
      publicKeyFile: path.join(paths.organizationPublicKeyDirectory, "acme.pub"),
    });
    expect(readFileSync(fetched.publicKeyFile, "utf8").trim()).toBe(orgPub);
  });
});

describe("refusals", () => {
  test("a request of another protocol version is refused with which side to upgrade", async () => {
    expect(await client.requestAt(2, { _tag: "GetSession" })).toMatchObject({
      _tag: "Failed",
      message: expect.stringContaining("upgrade jive"),
    });
  });

  test("signing out forgets jive's session, clears cached organization tokens, and then nothing can be posted", async () => {
    const clearsBefore = server.cacheClears;
    expect(await client.request({ _tag: "SignOut" })).toEqual({
      _tag: "SignedOut",
    });
    expect(server.cacheClears).toBeGreaterThan(clearsBefore);
    expect(existsSync(paths.sessionFile)).toBe(false);
    expect(await client.request({ _tag: "GetNpmConnectionReadiness" })).toMatchObject({ _tag: "NotReady" });
    expect(
      await client.request({
        _tag: "PostNpmCredential",
        credential: { npmUser: "u", token: "t" },
      }),
    ).toMatchObject({ _tag: "Refused" });
  });

  test("a second daemon stands down while the pidfile names a live one, and leaves its socket", { timeout: 30_000 }, async () => {
    // This test process stands in for the live daemon the pidfile names.
    writeFileSync(paths.daemonPidFile, String(process.pid));
    const second = Bun.spawn(["bun", path.join(import.meta.dir, "..", "..", "daemons", "jive-daemon.ts")], {
      env: { ...currentEnvironment(), HOME: scratch },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await second.exited).toBe(0);
    expect(await new Response(second.stderr).text()).toContain("standing down");
    expect(existsSync(paths.daemonSocket)).toBe(true);
    rmSync(paths.daemonPidFile);
  });

  test("one process serves the agent socket and the daemon API socket", async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jxd-")));
    const child = Bun.spawn(["bun", path.join(import.meta.dir, "..", "..", "daemons", "jive-daemon.ts")], {
      env: { ...currentEnvironment(), HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const childPaths = jiveHomePaths(home);
    try {
      await waitFor({
        probe: async () => (existsSync(childPaths.agentSocket) && existsSync(childPaths.daemonSocket) ? e.Option.some("both") : e.Option.none()),
        what: "jive-daemon to serve both sockets",
      });
      expect(existsSync(childPaths.daemonPidFile)).toBe(true);
    } finally {
      child.kill();
      await child.exited;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
