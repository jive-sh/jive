import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { version } from "../../../package.json";
import { modules } from "@/modules";
import { RepositorySelection } from "@/modules/organizations/repository";
import { convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";
import type { IJiveServer, JiveServerError, OpenedSignInRequest } from "./interface";
import { deriveOrgSessionToken } from "./org-session-token";

/**
 * Every call jive makes to a server, sent over its real HTTP client and recorded: the address, the bearer token, the body
 * as it is written, and what came of the answer. The snapshots were recorded on 0.35.1.
 */

const session = { sessionToken: "person-session-0123456789", expiresAt: 1 };
const derivedAcmeToken = await deriveOrgSessionToken(session.sessionToken, "acme");
const machine = {
  publicKey: "machine-key",
  osName: "This computer",
  keyStorage: "file",
} as const;
const opened: OpenedSignInRequest = {
  requestId: "r1",
  claimSecret: "claim-secret-0123456789",
  loginUrl: "https://jive.sh/login?request=r1",
  expiresAt: 2,
  approvalDevices: 1,
};
const bytes = new Uint8Array([0, 1, 254, 255]);
/** Bytes in the middle of a longer buffer, as a program's own reads give them. */
const middle = new Uint8Array([9, 9, 1, 2, 3, 9]).subarray(2, 5);
const passkey = {
  credentialId: "Y3JlZA",
  publicKeySpki: "c3BraQ",
  rpId: "www.npmjs.com",
};
const idToken = function* (audience: string): EffectGen<string, string> {
  return `id-token-for-${audience}`;
};

const grant = { provider: "git-host", resourceType: "repository" };
const infrastructure = {
  name: "infrastructureRepository",
  provider: "git-host",
  type: "repository",
  label: "Infrastructure repository",
  chosen: false,
};
const forge = {
  mount: "forge",
  resourceTypes: [grant.resourceType],
  connectHosts: ["app"],
  connect: { steps: [{ kind: "device-code" }] },
};

/** The choice as the daemon writes it for the command that asked. */
const chooses = function* (server: IJiveServer): EffectGen<unknown, JiveServerError> {
  return e.Schema.encodeSync(RepositorySelection)(
    yield* server.chooseOrganizationRepository({
      session,
      name: "acme",
      repository: { owner: "acme", name: "infra" },
    }),
  );
};

const refusal = (errorMessage: string, data: Readonly<Record<string, unknown>> = {}) => Response.json({ status: "error", errorMessage, ...data });
const fromJson = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown));
const nothing = fromJson("null");
const servers = (convexServer: Readonly<Record<string, unknown>>) => convexSuccess([{ name: "other" }, { name: "acme", convexServer }]);
const managed = {
  hosting: "managed",
  url: "https://happy-otter-123.convex.cloud",
};
/** An organization's server, found via `organizations:list`. */
const onOrganization = (...answers: ReadonlyArray<Response>) => [servers(managed), ...answers];

interface Case {
  readonly name: string;
  /** One answer to each request, in order. */
  readonly answers: ReadonlyArray<Response>;
  readonly ask: (server: IJiveServer) => EffectGen<unknown, unknown>;
}
const cases: ReadonlyArray<Case> = [
  // ---- signing in
  {
    name: "opens a sign-in with the session before it",
    answers: [Response.json({ status: "opened", request: opened })],
    ask: (server) =>
      server.openMachineSignInRequest({
        maybePreviousSession: e.Option.some(session),
        machine,
        signedAt: 3,
        signature: "sig",
        callers: [{ executableNames: ["zsh", "git"] }, { executableNames: [] }],
      }),
  },
  {
    name: "opens a sign-in at a server that knows no phones",
    answers: [
      Response.json({
        status: "opened",
        request: {
          requestId: "r1",
          claimSecret: "s",
          loginUrl: "u",
          expiresAt: 2,
        },
      }),
    ],
    ask: (server) =>
      server.openMachineSignInRequest({
        maybePreviousSession: e.Option.none(),
        machine,
        signedAt: 3,
        signature: "sig",
        callers: [],
      }),
  },
  {
    name: "a sign-in the server refuses",
    answers: [Response.json({ status: "refused", reason: "too many" }, { status: 403 })],
    ask: (server) =>
      server.openMachineSignInRequest({
        maybePreviousSession: e.Option.none(),
        machine,
        signedAt: 3,
        signature: "sig",
        callers: [],
      }),
  },
  {
    name: "a sign-in answered in another shape",
    answers: [Response.json({ status: "opened", request: nothing })],
    ask: (server) =>
      server.openMachineSignInRequest({
        maybePreviousSession: e.Option.none(),
        machine,
        signedAt: 3,
        signature: "sig",
        callers: [],
      }),
  },
  {
    name: "a sign-in answered with no JSON",
    answers: [new Response("<html>")],
    ask: (server) =>
      server.openMachineSignInRequest({
        maybePreviousSession: e.Option.none(),
        machine,
        signedAt: 3,
        signature: "sig",
        callers: [],
      }),
  },
  {
    name: "a computer checks in",
    answers: [Response.json({ status: "recorded" })],
    ask: (server) =>
      server.checkInMachine({
        session,
        machine,
        signedAt: 3,
        signature: "sig",
      }),
  },
  {
    name: "a computer's check-in is refused",
    answers: [Response.json({ status: "refused", reason: "unknown computer" }, { status: 403 })],
    ask: (server) =>
      server.checkInMachine({
        session,
        machine,
        signedAt: 3,
        signature: "sig",
      }),
  },
  {
    name: "a program joins a sign-in that is gone",
    answers: [convexSuccess("gone")],
    ask: (server) =>
      server.addSignInCaller({
        request: opened,
        caller: { executableNames: ["bun"] },
      }),
  },
  {
    name: "claims a sign-in still waiting",
    answers: [convexSuccess({ status: "pending" })],
    ask: (server) => server.claimSignInRequest({ request: opened, signature: "sig" }),
  },
  {
    name: "claims a sign-in approved",
    answers: [
      convexSuccess({
        status: "approved",
        sessionToken: "new-session",
        expiresAt: 4,
      }),
    ],
    ask: (server) => server.claimSignInRequest({ request: opened, signature: "sig" }),
  },
  {
    name: "claims a sign-in that is gone",
    answers: [convexSuccess({ status: "gone" })],
    ask: (server) => server.claimSignInRequest({ request: opened, signature: "sig" }),
  },
  {
    name: "a job signs in",
    answers: [
      convexSuccess({
        status: "signedIn",
        sessionToken: "job-session",
        expiresAt: 4,
      }),
    ],
    ask: (server) => server.signInPipeline("job-id-token-0123456789"),
  },
  {
    name: "a job is refused",
    answers: [convexSuccess({ status: "refused", reason: "not on main" })],
    ask: (server) => server.signInPipeline("job-id-token-0123456789"),
  },

  // ---- the account
  {
    name: "whose session it is",
    answers: [convexSuccess({ username: "ada", sessionExpiresAt: 4 })],
    ask: (server) => server.accountOf(session, { renew: false }),
  },
  {
    name: "whose session it is, renewing it",
    answers: [convexSuccess({ username: "ada", sessionExpiresAt: 4 })],
    ask: (server) => server.accountOf(session, { renew: true }),
  },
  {
    name: "a session the server ended",
    answers: [convexSuccess(nothing)],
    ask: (server) => server.accountOf(session, { renew: false }),
  },
  {
    name: "the account's Git name with no address",
    answers: [convexSuccess({ gitUsername: "Ada", gitEmail: nothing })],
    ask: (server) => server.gitIdentityOf(session),
  },
  {
    name: "the account's Git name nobody could commit with",
    answers: [convexSuccess({ gitUsername: "Ada\nEve", gitEmail: "ada@example.com" })],
    ask: (server) => server.gitIdentityOf(session),
  },
  {
    name: "the account's organizations",
    answers: [convexSuccess([{ name: "b" }, { name: "a", convexServer: managed }, { name: "b" }])],
    ask: (server) => server.listOrganizations(session),
  },

  // ---- systems and resources
  {
    name: "what the account may connect",
    answers: [convexSuccess({ organizations: ["acme"] })],
    ask: (server) => server.connectable({ session, system: "github" }),
  },
  ...[
    { status: "connected", account: "ada" },
    {
      status: "connected",
      account: "ada",
      previousNotEnded: "GitHub was down",
    },
    { status: "refused", reason: "used code" },
  ].map((value): Case => ({
    name: `connects a system: ${JSON.stringify(value)}`,
    answers: [convexSuccess(value)],
    ask: (server) =>
      server.connectSystem({
        session,
        system: "github",
        oneTimeCode: {
          code: "one-time-code-0123456789",
          codeVerifier: "verifier",
          redirectUri: "http://127.0.0.1:1/callback",
        },
      }),
  })),
  {
    name: "provisions as a job",
    answers: [
      convexSuccess({
        status: "ready",
        instanceId: "i",
        instance: {},
        outputs: { url: "u" },
      }),
    ],
    ask: (server) =>
      server.provision({
        session,
        kind: "k",
        instance: fromJson('{"name":"n","nothing":null,"list":[1,null]}'),
        maybePipeline: e.Option.none(),
      }),
  },
  {
    name: "provisions for a pipeline with an environment",
    answers: [convexSuccess({ status: "ready", instanceId: "i", instance: nothing })],
    ask: (server) =>
      server.provision({
        session,
        kind: "k",
        instance: nothing,
        maybePipeline: e.Option.some({
          repository: { owner: "o", name: "r" },
          maybeEnvironment: e.Option.some("latest"),
        }),
      }),
  },
  {
    name: "provisions for a pipeline with none",
    answers: [convexSuccess({ status: "inProgress", retryAfterSeconds: 5 })],
    ask: (server) =>
      server.provision({
        session,
        kind: "k",
        instance: "text",
        maybePipeline: e.Option.some({
          repository: { owner: "o", name: "r" },
          maybeEnvironment: e.Option.none(),
        }),
      }),
  },
  {
    name: "creates an organization the server names otherwise",
    answers: [convexSuccess({ name: "other", convexServer: managed })],
    ask: (server) =>
      server.createOrganization({
        session,
        name: "acme",
        convexServer: { hosting: "managed" },
      }),
  },
  {
    name: "creates an organization the server hosts otherwise",
    answers: [convexSuccess({ name: "acme", convexServer: managed })],
    ask: (server) =>
      server.createOrganization({
        session,
        name: "acme",
        convexServer: {
          hosting: "selfHosted",
          url: "https://convex.example",
          adminKey: "admin-key-0123456789",
        },
      }),
  },

  // ---- an organization's keys, on its own server
  {
    name: "makes an organization's passkey",
    answers: onOrganization(convexSuccess(passkey)),
    ask: (server) =>
      server.createOrganizationPasskey({
        session,
        organization: "acme",
        rpId: "www.npmjs.com",
        origin: "https://www.npmjs.com",
        challenge: "Y2hhbGxlbmdl",
      }),
  },
  {
    name: "finds an organization's passkey",
    answers: onOrganization(convexSuccess(passkey)),
    ask: (server) =>
      server.lookupOrganizationPasskey({
        session,
        organization: "acme",
        rpId: "www.npmjs.com",
      }),
  },
  {
    name: "finds no passkey",
    answers: onOrganization(convexSuccess(nothing)),
    ask: (server) =>
      server.lookupOrganizationPasskey({
        session,
        organization: "acme",
        rpId: "example.com",
      }),
  },
  {
    name: "lists an organization's passkeys",
    answers: onOrganization(convexSuccess([passkey])),
    ask: (server) => server.listOrganizationPasskeys({ session, organization: "acme" }),
  },
  {
    name: "signs with an organization's passkey",
    answers: onOrganization(convexSuccess({ signature: { $bytes: "AAH+/w==" } })),
    ask: (server) =>
      server.signOrganizationPasskeyAssertion({
        session,
        organization: "acme",
        rpId: "www.npmjs.com",
        credentialId: "Y3JlZA",
        signedBytes: middle,
      }),
  },
  {
    name: "an organization's SSH key",
    answers: onOrganization(convexSuccess({ publicKey: "ssh-ed25519 BBBB jive.sh" })),
    ask: (server) => server.organizationSshPublicKey({ session, organization: "acme" }),
  },
  {
    name: "an organization with no SSH key yet",
    answers: onOrganization(convexSuccess(nothing)),
    ask: (server) => server.organizationSshPublicKey({ session, organization: "acme" }),
  },
  {
    name: "signs with an organization's SSH key",
    answers: onOrganization(convexSuccess({ signature: { $bytes: "AAH+/w==" } })),
    ask: (server) =>
      server.signWithOrganizationSshKey({
        session,
        organization: "acme",
        data: bytes,
      }),
  },

  // ---- which server gets an organization's token
  ...[
    [{ name: "other" }],
    [{ name: "acme" }],
    [
      { name: "acme", convexServer: managed },
      { name: "acme", convexServer: managed },
    ],
    [
      {
        name: "acme",
        convexServer: { hosting: "managed", url: "https://convex.example" },
      },
    ],
    [
      {
        name: "acme",
        convexServer: { hosting: "selfHosted", url: "http://convex.example" },
      },
    ],
    [
      {
        name: "acme",
        convexServer: {
          hosting: "selfHosted",
          url: "https://user:word@convex.example",
        },
      },
    ],
    [{ name: "acme", convexServer: { hosting: "selfHosted", url: "nowhere" } }],
  ].map((directory): Case => ({
    name: `no token for ${JSON.stringify(directory)}`,
    answers: [convexSuccess(directory)],
    ask: (server) => server.listOrganizationPasskeys({ session, organization: "acme" }),
  })),
  {
    name: "a self-hosted server gets its derived session token",
    answers: [servers({ hosting: "selfHosted", url: "https://convex.example/at/" }), convexSuccess([])],
    ask: (server) => server.listOrganizationPasskeys({ session, organization: "acme" }),
  },
  {
    name: "another session, or signing out, clears cached organization directory",
    answers: [...onOrganization(convexSuccess([])), ...onOrganization(convexSuccess([])), ...onOrganization(convexSuccess([]))],
    *ask(server) {
      yield* server.listOrganizationPasskeys({ session, organization: "acme" });
      const other = {
        sessionToken: "another-session-0123456789",
        expiresAt: 1,
      };
      yield* server.listOrganizationPasskeys({
        session: other,
        organization: "acme",
      });
      server.clearOrganizationDirectoryCache();
      return yield* server.listOrganizationPasskeys({
        session: other,
        organization: "acme",
      });
    },
  },

  // ---- which connection may list repositories
  ...[
    {
      name: "one that has it enabled",
      eligible: true,
      connector: {},
      connection: { enabled: [grant] },
    },
    {
      name: "an older server's, enabled as a resource",
      eligible: true,
      connector: {},
      connection: { resources: [{ type: "repository" }, grant] },
    },
    {
      name: "an older server's, of a type without a provider",
      eligible: false,
      connector: {},
      connection: { resources: [{ type: "repository" }] },
    },
    {
      name: "an older server's, with null",
      eligible: false,
      connector: {},
      connection: { resources: nothing },
    },
    {
      name: "one that enables nothing, whatever its resources say",
      eligible: false,
      connector: {},
      connection: { enabled: [], resources: [grant] },
    },
    {
      name: "one that says nothing",
      eligible: false,
      connector: {},
      connection: {},
    },
    {
      name: "one nobody can connect",
      eligible: false,
      connector: { connect: nothing },
      connection: { enabled: [grant] },
    },
    {
      name: "one that connects in no steps",
      eligible: false,
      connector: { connect: { steps: [] } },
      connection: { enabled: [grant] },
    },
    {
      name: "one that starts with a form",
      eligible: false,
      connector: {
        connect: { steps: [{ kind: "form" }, { kind: "device-code" }] },
      },
      connection: { enabled: [grant] },
    },
    {
      name: "one that provides no resource types",
      eligible: false,
      connector: { resourceTypes: [] },
      connection: { enabled: [grant] },
    },
    {
      name: "one of another connector",
      eligible: false,
      connector: { mount: "other" },
      connection: { enabled: [grant] },
    },
  ].map(({ name, eligible, connector, connection }): Case => ({
    name: `chooses a repository from ${name}`,
    answers: [
      convexSuccess([infrastructure]),
      servers(managed),
      convexSuccess({
        canConnect: true,
        categories: [
          {
            kind: "git-host",
            connectors: [
              {
                ...forge,
                ...connector,
                connections: [{ connectionId: "forge:1", ...connection }],
              },
            ],
          },
        ],
      }),
      ...(eligible
        ? [
            convexSuccess({
              status: "listed",
              repositories: [{ id: "i1", name: "Acme/Infra", defaultBranch: "main" }],
            }),
            convexSuccess({
              status: "recorded",
              repository: { owner: "Acme", name: "Infra" },
            }),
          ]
        : []),
    ],
    ask: chooses,
  })),
  {
    name: "chooses a repository from a connector that doesn't list its resource types",
    answers: [
      convexSuccess([infrastructure]),
      servers(managed),
      convexSuccess({
        canConnect: true,
        categories: [
          {
            kind: "git-host",
            connectors: [
              {
                mount: "forge",
                connectHosts: ["app"],
                connect: forge.connect,
                connections: [{ connectionId: "forge:1", enabled: [grant] }],
              },
            ],
          },
        ],
      }),
    ],
    ask: chooses,
  },
  {
    name: "chooses a repository where two are required",
    answers: [convexSuccess([infrastructure, { ...infrastructure, label: "Another" }])],
    ask: chooses,
  },
  {
    name: "chooses a repository where the organization is listed twice",
    answers: [
      convexSuccess([infrastructure]),
      convexSuccess([
        { name: "acme", convexServer: managed },
        { name: "acme", convexServer: managed },
      ]),
    ],
    ask: chooses,
  },
  {
    name: "chooses a repository where the organization has no server",
    answers: [convexSuccess([infrastructure]), convexSuccess([{ name: "acme" }])],
    ask: chooses,
  },

  // ---- worker proxy
  {
    name: "a worker function proxied through jive-daemon",
    answers: [convexSuccess([{ name: "jive-sh", convexServer: managed }]), convexSuccess([{ workflow: "skillRefinement", budgets: { agents: 1, cpu: 1 } }])],
    ask: (server) =>
      server.proxyOrganizationWorkerFunction({
        session,
        organization: "jive-sh",
        kind: "query",
        path: "workers:budgets",
        argsJson: "{}",
      }),
  },
  {
    name: "a worker HTTP call proxied through jive-daemon",
    answers: [convexSuccess([{ name: "jive-sh", convexServer: managed }]), Response.json({ task: "task_1", added: true })],
    ask: (server) =>
      server.proxyOrganizationWorkerHttp({
        session,
        organization: "jive-sh",
        method: "POST",
        pathAndQuery: "/worker/feedback",
        maybeContentType: e.Option.some("application/json"),
        maybeBodyBase64: e.Option.some(Buffer.from('{"item":"i1","text":"hi"}').toString("base64")),
      }),
  },

  // ---- npm, as a job
  ...[e.Option.some("acme"), e.Option.none()].flatMap((maybeOrganization) =>
    [
      nothing,
      managed.url,
      "http://convex.example",
      "http://happy-otter-123.convex.cloud",
      "https://user:word@happy-otter-123.convex.cloud",
      "https://happy-otter-123.convex.cloud:8443",
      "https://happy-otter-123.convex.cloud/at",
      "https://happy-otter-123.convex.cloud/?q",
    ].map((url): Case => ({
      name: `npm for ${e.Option.isSome(maybeOrganization) ? "a named organization" : "the repository's organization"} at ${String(url)}`,
      answers: [
        convexSuccess(e.Option.isSome(maybeOrganization) || url === nothing ? url : { name: "acme", url }),
        ...(url === managed.url ? [Response.json({ status: "ready", instanceId: "i", instance: {} })] : []),
      ],
      ask: (server) =>
        server.provisionOrganizationNpm({
          packageName: "jive-thing",
          maybeOrganization,
          maybeRepositoryOwner: e.Option.some("Acme"),
          idToken,
        }),
    })),
  ),
  {
    name: "npm refused",
    answers: [convexSuccess("https://happy-otter-123.convex.cloud"), Response.json({ status: "refused", reason: "not yours" }, { status: 403 })],
    ask: (server) =>
      server.provisionOrganizationNpm({
        packageName: "jive-thing",
        maybeOrganization: e.Option.some("acme"),
        maybeRepositoryOwner: e.Option.none(),
        idToken,
      }),
  },
  {
    name: "npm answered with an error that reads as ready",
    answers: [convexSuccess("https://happy-otter-123.convex.cloud"), Response.json({ status: "ready", instanceId: "i", instance: {} }, { status: 500 })],
    ask: (server) =>
      server.provisionOrganizationNpm({
        packageName: "jive-thing",
        maybeOrganization: e.Option.some("acme"),
        maybeRepositoryOwner: e.Option.none(),
        idToken,
      }),
  },

  // ---- answers that aren't what was asked for
  ...[
    { name: "an error", answer: refusal("Server Error") },
    {
      name: "an error with its own words",
      answer: refusal("Server Error", { errorData: "not on this plan" }),
    },
    {
      name: "an error with a message",
      answer: refusal("Server Error", {
        errorData: { message: "not on this plan", code: 1 },
      }),
    },
    {
      name: "an error whose message is no text",
      answer: refusal("Server Error", { errorData: { message: 7 } }),
    },
    {
      name: "an error with null for data",
      answer: refusal("Server Error", { errorData: nothing }),
    },
    {
      name: "an error with a list for data",
      answer: refusal("Server Error", { errorData: ["not on this plan"] }),
    },
    {
      name: "a code",
      answer: Response.json({ code: "NoAuthProvider", message: "who?" }, { status: 401 }),
    },
    {
      name: "success with HTTP 500",
      answer: Response.json({ status: "success", value: { publicKey: "k" } }, { status: 500 }),
    },
    { name: "null", answer: Response.json(nothing) },
    { name: "null for a value", answer: convexSuccess(nothing) },
    { name: "a value of another shape", answer: convexSuccess({ key: "k" }) },
    {
      name: "a value nobody can decode",
      answer: convexSuccess({ publicKey: { $bytes: 5 } }),
    },
    {
      name: "a field Convex doesn't allow",
      answer: convexSuccess({ $other: 5 }),
    },
    { name: "no JSON", answer: new Response("<html>") },
  ].map(({ name, answer }): Case => ({
    name: `answered with ${name}`,
    answers: [answer],
    ask: (server) => server.listOrganizations(session),
  })),
  {
    name: "no answer",
    answers: [],
    ask: (server) => server.listOrganizations(session),
  },

  // ---- an answer that repeats a credential it was sent
  ...[
    {
      name: "a value",
      answer: convexSuccess(`key of ${session.sessionToken}`),
    },
    {
      name: "a list in an object",
      answer: convexSuccess({
        publicKey: "k",
        seen: [nothing, { by: session.sessionToken }],
      }),
    },
    { name: "an error", answer: refusal(`refused ${session.sessionToken}`) },
    {
      name: "an error's data",
      answer: refusal("refused", {
        errorData: { message: nothing, sent: [session.sessionToken] },
      }),
    },
  ].map(({ name, answer }): Case => ({
    name: `the session token in ${name}`,
    answers: [answer],
    ask: (server) => server.listOrganizations(session),
  })),
  {
    name: "the admin key in an answer",
    answers: [refusal("can't deploy with admin-key-0123456789")],
    ask: (server) =>
      server.createOrganization({
        session,
        name: "acme",
        convexServer: {
          hosting: "selfHosted",
          url: "https://convex.example",
          adminKey: "admin-key-0123456789",
        },
      }),
  },
  {
    name: "the one-time code in an answer",
    answers: [refusal('can\'t read {"code":"one-time-code-0123456789","codeVerifier":"v","redirectUri":"u"}')],
    ask: (server) =>
      server.connectSystem({
        session,
        system: "github",
        oneTimeCode: {
          code: "one-time-code-0123456789",
          codeVerifier: "v",
          redirectUri: "u",
        },
      }),
  },
  {
    name: "a job's id token in an answer",
    answers: [refusal("can't read job-id-token-0123456789")],
    ask: (server) => server.signInPipeline("job-id-token-0123456789"),
  },
  {
    name: "an organization's token in an answer",
    answers: onOrganization(refusal(`can't read ${derivedAcmeToken}`)),
    ask: (server) => server.organizationSshPublicKey({ session, organization: "acme" }),
  },
];

const signature = "machine-signature-0123456789";
test.each([
  { name: "claim secret in a tag", echo: { tag: opened.claimSecret, message: "Rejected" } },
  { name: "signature in a tag", echo: { tag: signature, message: "Rejected" } },
  { name: "claim secret in a message", echo: { tag: "Denied", message: opened.claimSecret } },
  { name: "signature in a nested key", echo: { tag: "Denied", message: "Rejected", detail: { [signature]: true } } },
])("a sign-in response cannot reveal the $name", async ({ echo }) => {
  const { layer, requests } = fakeServers(() => refusal("Server Error", { errorData: echo }));
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return yield* server.claimSignInRequest({ request: opened, signature });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
    ),
  );
  expect(requests).toHaveLength(1);
  expect(e.Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "JiveServerRefused",
    call: "signInRequests:claim",
    reason: "The server returned a credential in its reply.",
  });
  expect(JSON.stringify(result)).not.toContain(opened.claimSecret);
  expect(JSON.stringify(result)).not.toContain(signature);
});

const reflectedTagCases: ReadonlyArray<{
  readonly name: string;
  readonly secret: string;
  readonly call: string;
  readonly ask: (server: IJiveServer) => EffectGen<unknown, JiveServerError>;
}> = [
  {
    name: "session token in a tag",
    secret: session.sessionToken,
    call: "organizations:list",
    ask: (server: IJiveServer) => server.listOrganizations(session),
  },
  {
    name: "admin key in a tag",
    secret: "admin-key-0123456789",
    call: "organizations:create",
    ask: (server: IJiveServer) =>
      server.createOrganization({
        session,
        name: "acme",
        convexServer: { hosting: "selfHosted", url: "https://convex.example", adminKey: "admin-key-0123456789" },
      }),
  },
  {
    name: "job id token in a tag",
    secret: "job-id-token-0123456789",
    call: "pipelineSessions:signIn",
    ask: (server: IJiveServer) => server.signInPipeline("job-id-token-0123456789"),
  },
];

test.each(reflectedTagCases)("a refusal cannot reveal the $name", async ({ secret, call, ask }) => {
  const { layer, requests } = fakeServers(() => refusal("Server Error", { errorData: { tag: secret, message: "Rejected" } }));
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return yield* ask(server);
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
    ),
  );
  expect(requests).toHaveLength(1);
  expect(e.Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "JiveServerRefused",
    call,
    reason: "The server returned a credential in its reply.",
  });
  expect(JSON.stringify(result)).not.toContain(secret);
});

test("each case has its own name", () => {
  expect(new Set(cases.map(({ name }) => name)).size).toBe(cases.length);
});

test.each(cases)("$name", async ({ answers, ask }) => {
  const waiting = [...answers];
  const { requests, layer } = fakeServers(() => {
    const [answer = Response.error()] = waiting.splice(0, 1);
    return answer;
  });
  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const server = yield* modules.jiveServer;
        return yield* e.Effect.result(e.Effect.gen(() => ask(server)));
      }),
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
    ),
  );
  expect(waiting).toHaveLength(0);
  expect({
    sent: requests.map(
      ({ method, url, maybeAuthorization, redirect, text }) =>
        `${method} ${url} ${e.Option.getOrElse(maybeAuthorization, () => "no token")} ${redirect}\n${text.replaceAll(version, "<version>")}`,
    ),
    outcome: JSON.stringify(outcome),
  }).toMatchSnapshot();
});
