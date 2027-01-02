import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import type { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, type ConvexServerChoice } from "@/modules/jive-server/interface";
import type {
  DeployingRepository,
  PendingGitHostConnectionSummary,
  PendingGitHostConnector,
  PendingGitHostRepositoriesResult,
  PendingGitHostRepository,
  PendingGitHostSignInResult,
} from "@/modules/jive-server/org-init";
import { OrgConnectorsImpl } from "@/modules/org-connectors/impl";
import { defaultOrgNameFromRepo, missingNonInteractiveFlags, validateOrgInitPresets } from "@/modules/organizations/init-args";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { jive } from "@/program";

const GITHUB_CONNECTOR: PendingGitHostConnector = {
  system: "github",
  name: "GitHub",
  packageName: "jive-connector-github",
  mount: "github",
  connect: { inputs: [], steps: [{ kind: "device-code" }] },
};

const GITLAB_CONNECTOR: PendingGitHostConnector = {
  system: "gitlab",
  name: "GitLab",
  packageName: "jive-connector-gitlab",
  mount: "gitlab",
  connect: { inputs: [], steps: [{ kind: "device-code" }] },
};

const WRITABLE_REPO: PendingGitHostRepository = {
  owner: "Acme-Labs",
  name: "Platform.Org",
  fullName: "Acme-Labs/Platform.Org",
  immutableId: "1492064573",
  ownerImmutableId: "5025138",
  ownerType: "organization",
  visibility: "private",
  defaultBranch: "main",
  url: "https://github.com/Acme-Labs/Platform.Org",
  canPush: true,
};

const READONLY_REPO: PendingGitHostRepository = {
  owner: "Acme-Labs",
  name: "Archived",
  fullName: "Acme-Labs/Archived",
  immutableId: "9999999999",
  ownerImmutableId: "5025138",
  ownerType: "organization",
  visibility: "public",
  defaultBranch: "main",
  url: "https://github.com/Acme-Labs/Archived",
  canPush: false,
};

describe("pure org init flag validation and slug derivation", () => {
  test("defaultOrgNameFromRepo turns owner/name into a valid lowercase hyphenated slug", () => {
    expect(defaultOrgNameFromRepo({ owner: "Acme-Labs", name: "Platform.Org" })).toEqual(e.Option.some("acme-labs-platform-org"));
    expect(defaultOrgNameFromRepo({ owner: "ozyman42", name: "jive_org" })).toEqual(e.Option.some("ozyman42-jive-org"));
    expect(defaultOrgNameFromRepo({ owner: "a", name: "b" })).toEqual(e.Option.some("a-b"));
    expect(defaultOrgNameFromRepo({ owner: "_", name: "_" })).toEqual(e.Option.none());
    const maybeLongSlug = defaultOrgNameFromRepo({ owner: "a".repeat(40), name: "b".repeat(40) });
    expect(e.Option.isSome(maybeLongSlug)).toBe(true);
    if (e.Option.isSome(maybeLongSlug)) {
      expect(maybeLongSlug.value.length).toBeLessThanOrEqual(64);
      expect(maybeLongSlug.value.endsWith("-")).toBe(false);
    }
  });

  test("validateOrgInitPresets accepts valid managed and self-hosted flags and rejects malformed or conflicting ones", () => {
    const empty = {
      connector: e.Option.none<string>(),
      repo: e.Option.none<string>(),
      name: e.Option.none<string>(),
      hosting: e.Option.none<string>(),
      selfHostedUrl: e.Option.none<string>(),
      adminKey: e.Option.none<string>(),
    };
    expect(
      validateOrgInitPresets({
        ...empty,
        connector: e.Option.some("GitHub"),
        repo: e.Option.some("acme/org"),
        name: e.Option.some("acme-org"),
        hosting: e.Option.some("managed"),
      }),
    ).toEqual(
      e.Result.succeed({
        maybeConnector: e.Option.some("github"),
        maybeRepo: e.Option.some({ owner: "acme", name: "org" }),
        maybeName: e.Option.some("acme-org"),
        maybeHosting: e.Option.some("managed"),
        maybeSelfHostedUrl: e.Option.none(),
        maybeAdminKey: e.Option.none(),
      }),
    );

    expect(
      e.Result.isFailure(
        validateOrgInitPresets({
          ...empty,
          hosting: e.Option.some("managed"),
          selfHostedUrl: e.Option.some("https://convex.example"),
        }),
      ),
    ).toBe(true);
    expect(e.Result.isFailure(validateOrgInitPresets({ ...empty, hosting: e.Option.some("cloud") }))).toBe(true);
    expect(e.Result.isFailure(validateOrgInitPresets({ ...empty, name: e.Option.some("AB") }))).toBe(true);
    expect(e.Result.isFailure(validateOrgInitPresets({ ...empty, repo: e.Option.some("just-one-segment") }))).toBe(true);
    expect(e.Result.isFailure(validateOrgInitPresets({ ...empty, selfHostedUrl: e.Option.some("ftp://bad") }))).toBe(true);
    expect(e.Result.isFailure(validateOrgInitPresets({ ...empty, adminKey: e.Option.some("   ") }))).toBe(true);
  });

  test("missingNonInteractiveFlags lists every required missing flag including self-hosted extras", () => {
    const noneGiven = e.Result.getOrThrow(
      validateOrgInitPresets({
        connector: e.Option.none(),
        repo: e.Option.none(),
        name: e.Option.none(),
        hosting: e.Option.none(),
        selfHostedUrl: e.Option.none(),
        adminKey: e.Option.none(),
      }),
    );
    expect(missingNonInteractiveFlags(noneGiven)).toEqual(["--connector", "--repo", "--name", "--hosting"]);

    const selfHostedMissing = e.Result.getOrThrow(
      validateOrgInitPresets({
        connector: e.Option.some("github"),
        repo: e.Option.some("acme/org"),
        name: e.Option.some("acme-org"),
        hosting: e.Option.some("self-hosted"),
        selfHostedUrl: e.Option.none(),
        adminKey: e.Option.none(),
      }),
    );
    expect(missingNonInteractiveFlags(selfHostedMissing)).toEqual(["--self-hosted-url", "--admin-key"]);

    const selfHostedComplete = e.Result.getOrThrow(
      validateOrgInitPresets({
        connector: e.Option.some("github"),
        repo: e.Option.some("acme/org"),
        name: e.Option.some("acme-org"),
        hosting: e.Option.some("self-hosted"),
        selfHostedUrl: e.Option.some("https://convex.example"),
        adminKey: e.Option.some("secret-admin-key"),
      }),
    );
    expect(missingNonInteractiveFlags(selfHostedComplete)).toEqual([]);
  });
});

interface HarnessState {
  readonly mode: "user" | "ci" | "signedOut";
  readonly interactive: boolean;
  readonly connectors: ReadonlyArray<PendingGitHostConnector>;
  readonly existingPending: ReadonlyArray<PendingGitHostConnectionSummary>;
  readonly startReply: PendingGitHostSignInResult;
  readonly pollReplies: ReadonlyArray<PendingGitHostSignInResult>;
  readonly repoReply: PendingGitHostRepositoriesResult;
  readonly maybeFailOptionsWith: e.Option.Option<JiveServerRefused>;
  readonly chooseAnswers: ReadonlyArray<e.Option.Option<string>>;
  readonly askAnswers: ReadonlyArray<string>;
  readonly secretAnswers: ReadonlyArray<string>;
}

const DEFAULT_COMPLETED: PendingGitHostSignInResult = {
  status: "completed",
  step: { kind: "done", connectionId: "pending-conn-1" },
};

const DEFAULT_HARNESS: HarnessState = {
  mode: "user",
  interactive: false,
  connectors: [GITHUB_CONNECTOR, GITLAB_CONNECTOR],
  existingPending: [],
  startReply: {
    status: "waiting",
    requestId: "req-1",
    step: {
      kind: "device-code",
      verificationUrl: "https://github.com/login/device",
      verificationUrlComplete: e.Option.none(),
      userCode: "ABCD-1234",
      expiresAt: Date.now() + 60_000,
      pollAfterMs: 1,
    },
  },
  pollReplies: [DEFAULT_COMPLETED],
  repoReply: {
    status: "ok",
    account: { id: "1", name: "alex" },
    repositories: [READONLY_REPO, WRITABLE_REPO],
  },
  maybeFailOptionsWith: e.Option.none(),
  chooseAnswers: [],
  askAnswers: [],
  secretAnswers: [],
};

type RecordedPrompt =
  | { readonly kind: "ask"; readonly question: string }
  | { readonly kind: "askSecret"; readonly question: string }
  | { readonly kind: "choose"; readonly question: string; readonly options: ReadonlyArray<string> };

async function runOrgInit(args: ReadonlyArray<string>, state: HarnessState = DEFAULT_HARNESS) {
  const { mode, interactive } = state;
  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const logs: Array<string> = [];
  const prompts: Array<RecordedPrompt> = [];
  const createdCalls: Array<{
    readonly name: string;
    readonly convexServer: ConvexServerChoice;
    readonly repository: DeployingRepository;
    readonly pendingConnectionId: string;
  }> = [];
  const listedOwners: Array<e.Option.Option<string>> = [];
  let optionsCalls = 0;
  let startCalls = 0;
  let pollCalls = 0;

  const chooseQueue = [...state.chooseAnswers];
  const askQueue = [...state.askAnswers];
  const secretQueue = [...state.secretAnswers];

  const fakeSession = SessionImpl.mockLayer({
    *current() {
      return mode === "signedOut" ? e.Option.none() : e.Option.some({ sessionToken: "user-session-secret-xyz", expiresAt: Date.now() + 3_600_000 });
    },
    *currentUser() {
      return mode === "user" ? e.Option.some({ sessionToken: "user-session-secret-xyz", expiresAt: Date.now() + 3_600_000 }) : e.Option.none();
    },
    *currentPipeline() {
      return mode === "ci" ? e.Option.some({ sessionToken: "ci-session-secret-xyz", expiresAt: Date.now() + 3_600_000 }) : e.Option.none();
    },
    *checkWithServer(session) {
      return e.Option.some({ username: "alex", session });
    },
  });

  const fakePrompt = TerminalPromptImpl.mockLayer({
    *isInteractive() {
      return interactive;
    },
    *ask(question: string) {
      if (!interactive) return yield* new NoTerminalToAsk();
      prompts.push({ kind: "ask", question });
      return e.Option.getOrElse(e.Option.fromUndefinedOr(askQueue.shift()), () => "");
    },
    *askSecret(question: string) {
      if (!interactive) return yield* new NoTerminalToAsk();
      prompts.push({ kind: "askSecret", question });
      return e.Option.getOrElse(e.Option.fromUndefinedOr(secretQueue.shift()), () => "");
    },
    *choose(input) {
      if (!interactive) return yield* new NoTerminalToAsk();
      prompts.push({ kind: "choose", question: input.question, options: input.options });
      return e.Option.flatten(e.Option.fromUndefinedOr(chooseQueue.shift()));
    },
  });

  const fakeServer = JiveServerImpl.mockLayer({
    *listPendingGitHostConnectors() {
      optionsCalls += 1;
      if (e.Option.isSome(state.maybeFailOptionsWith)) return yield* state.maybeFailOptionsWith.value;
      return state.connectors;
    },
    *listPendingGitHostConnections() {
      return state.existingPending;
    },
    *startPendingGitHostSignIn() {
      startCalls += 1;
      return state.startReply;
    },
    *pollPendingGitHostSignIn() {
      pollCalls += 1;
      return e.Option.getOrElse(e.Array.get(state.pollReplies, pollCalls - 1), () => DEFAULT_COMPLETED);
    },
    *listPendingGitHostRepositories(input) {
      listedOwners.push(input.maybeOwner);
      return state.repoReply;
    },
    *createOrganizationWithRepository(input) {
      createdCalls.push({
        name: input.name,
        convexServer: input.convexServer,
        repository: input.repository,
        pendingConnectionId: input.pendingConnectionId,
      });
      return {
        url: input.convexServer.hosting === "managed" ? "https://acme-labs.convex.cloud" : input.convexServer.url,
        maybeRepository: e.Option.some({ owner: input.repository.owner, name: input.repository.name }),
        maybeStarterCommitSha: e.Option.some("deadbeef1234"),
      };
    },
  });

  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.provide(fakePrompt),
      e.Effect.provide(
        e.pipe(
          OrgConnectorsImpl.Layer,
          e.Layer.provideMerge(fakeSession),
          e.Layer.provideMerge(fakeServer),
          e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
        ),
      ),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *completions() {
            const snapshot: CompletionSnapshot = { index: { format: 1, packages: [] }, organizations: ["jive-sh"] };
            return snapshot;
          },
        }),
      ),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(OSPlatformImpl.Layer),
      e.Effect.provide(
        e.Stdio.layerTest({
          args: e.Effect.succeed(args),
          stdout: () =>
            e.Sink.forEach((chunk: string | Uint8Array) =>
              e.Effect.sync(() => {
                stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
              }),
            ),
          stderr: () =>
            e.Sink.forEach((chunk: string | Uint8Array) =>
              e.Effect.sync(() => {
                stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
              }),
            ),
        }),
      ),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );

  const combined = stdout.join("") + stderr.join("") + logs.join("\n");
  expect(combined).not.toContain("user-session-secret-xyz");
  expect(combined).not.toContain("ci-session-secret-xyz");
  return {
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    logs,
    prompts,
    createdCalls,
    listedOwners,
    optionsCalls,
    startCalls,
    pollCalls,
    exit,
  };
}

const errorOf = (exit: e.Exit.Exit<void, unknown>) => e.Option.getOrThrow(e.Exit.findErrorOption(exit));

describe("jive org init CLI flow", () => {
  test("interactive managed flow prompts for connector, repository, org name (with default slug), and Convex Hosting, polling device sign-in", async () => {
    const result = await runOrgInit(["org", "init"], {
      ...DEFAULT_HARNESS,
      interactive: true,
      chooseAnswers: [e.Option.some("github"), e.Option.some("Acme-Labs/Platform.Org"), e.Option.some("managed")],
      askAnswers: [""],
      pollReplies: [
        {
          status: "waiting",
          requestId: "req-1",
          step: {
            kind: "device-code",
            verificationUrl: "https://github.com/login/device",
            verificationUrlComplete: e.Option.none(),
            userCode: "ABCD-1234",
            expiresAt: Date.now() + 60_000,
            pollAfterMs: 1,
          },
        },
        { status: "completed", step: { kind: "done", connectionId: "pending-conn-99" } },
      ],
    });

    expect(result.exit).toEqual(e.Exit.void);
    expect(result.startCalls).toBe(1);
    expect(result.pollCalls).toBe(2);
    expect(result.prompts).toEqual([
      { kind: "choose", question: "Git host connector:", options: ["github", "gitlab"] },
      { kind: "choose", question: "Repository:", options: ["Acme-Labs/Platform.Org"] },
      { kind: "ask", question: "Organization name [acme-labs-platform-org]:" },
      { kind: "choose", question: "Convex Hosting:", options: ["managed", "self-hosted"] },
    ]);
    expect(result.createdCalls).toEqual([
      {
        name: "acme-labs-platform-org",
        convexServer: { hosting: "managed" },
        repository: {
          owner: "Acme-Labs",
          name: "Platform.Org",
          immutableId: "1492064573",
          ownerImmutableId: "5025138",
        },
        pendingConnectionId: "pending-conn-99",
      },
    ]);
    const output = result.logs.join("\n");
    expect(output).toContain("https://github.com/login/device");
    expect(output).toContain("ABCD-1234");
    expect(output).toContain("Initialized organization acme-labs-platform-org");
    expect(output).toContain("starter commit deadbeef1234");
  });

  test("interactive self-hosted flow asks for URL and secret admin key without ever logging or echoing the key", async () => {
    const adminSecret = "super-secret-self-hosted-admin-key-98765";
    const result = await runOrgInit(["org", "init"], {
      ...DEFAULT_HARNESS,
      interactive: true,
      chooseAnswers: [e.Option.some("github"), e.Option.some("Acme-Labs/Platform.Org"), e.Option.some("self-hosted")],
      askAnswers: ["custom-org", "https://convex.acme.internal"],
      secretAnswers: [adminSecret],
      existingPending: [
        {
          id: "pending-reused-7",
          system: "github",
          mount: "github",
          packageName: "jive-connector-github",
          account: { id: "1", name: "alex" },
          expiresAt: Date.now() + 60_000,
          attachedOrganizationId: e.Option.none(),
        },
      ],
    });

    expect(result.exit).toEqual(e.Exit.void);
    expect(result.startCalls).toBe(0);
    expect(result.prompts).toEqual([
      { kind: "choose", question: "Git host connector:", options: ["github", "gitlab"] },
      { kind: "choose", question: "Repository:", options: ["Acme-Labs/Platform.Org"] },
      { kind: "ask", question: "Organization name [acme-labs-platform-org]:" },
      { kind: "choose", question: "Convex Hosting:", options: ["managed", "self-hosted"] },
      { kind: "ask", question: "Self-hosted Convex URL:" },
      { kind: "askSecret", question: "Self-hosted Convex admin key:" },
    ]);
    expect(result.createdCalls).toEqual([
      {
        name: "custom-org",
        convexServer: { hosting: "selfHosted", url: "https://convex.acme.internal", adminKey: adminSecret },
        repository: {
          owner: "Acme-Labs",
          name: "Platform.Org",
          immutableId: "1492064573",
          ownerImmutableId: "5025138",
        },
        pendingConnectionId: "pending-reused-7",
      },
    ]);
    expect(result.stdout + result.stderr + result.logs.join("\n")).not.toContain(adminSecret);
  });

  test("non-interactive managed invocation works seamlessly with preset flags and no TTY", async () => {
    const result = await runOrgInit(
      ["org", "init", "--connector", "github", "--repo", "acme-labs/platform.org", "--name", "acme-org", "--hosting", "managed"],
      {
        ...DEFAULT_HARNESS,
        interactive: false,
        existingPending: [
          {
            id: "pending-existing-42",
            system: "github",
            mount: "github",
            packageName: "jive-connector-github",
            account: { id: "1", name: "alex" },
            expiresAt: Date.now() + 60_000,
            attachedOrganizationId: e.Option.none(),
          },
        ],
      },
    );

    expect(result.exit).toEqual(e.Exit.void);
    expect(result.prompts).toEqual([]);
    expect(result.listedOwners).toEqual([e.Option.some("acme-labs")]);
    expect(result.createdCalls).toEqual([
      {
        name: "acme-org",
        convexServer: { hosting: "managed" },
        repository: {
          owner: "Acme-Labs",
          name: "Platform.Org",
          immutableId: "1492064573",
          ownerImmutableId: "5025138",
        },
        pendingConnectionId: "pending-existing-42",
      },
    ]);
  });

  test("non-interactive self-hosted invocation passes URL and admin key without logging the key", async () => {
    const adminSecret = "flag-preset-admin-key-do-not-log";
    const result = await runOrgInit(
      [
        "org",
        "init",
        "--connector",
        "github",
        "--repo",
        "Acme-Labs/Platform.Org",
        "--name",
        "acme-self",
        "--hosting",
        "self-hosted",
        "--self-hosted-url",
        "http://127.0.0.1:3210",
        "--admin-key",
        adminSecret,
      ],
      { ...DEFAULT_HARNESS, interactive: false },
    );

    expect(result.exit).toEqual(e.Exit.void);
    expect(result.prompts).toEqual([]);
    expect(result.createdCalls).toMatchObject([
      {
        name: "acme-self",
        convexServer: { hosting: "selfHosted", url: "http://127.0.0.1:3210", adminKey: adminSecret },
      },
    ]);
    expect(result.stdout + result.stderr + result.logs.join("\n")).not.toContain(adminSecret);
  });

  test("non-TTY refuses up front listing all missing required flags before contacting the server", async () => {
    const noFlags = await runOrgInit(["org", "init"], { ...DEFAULT_HARNESS, interactive: false });
    const err1 = errorOf(noFlags.exit);
    expect(err1).toBeInstanceOf(BadArgumentError);
    expect(err1 instanceof BadArgumentError && err1.reason).toBe("missing required flags in non-interactive mode: --connector, --repo, --name, --hosting");
    expect(noFlags.optionsCalls).toBe(0);

    const selfHostedPartial = await runOrgInit(
      ["org", "init", "--connector", "github", "--repo", "acme/org", "--name", "acme-org", "--hosting", "self-hosted"],
      { ...DEFAULT_HARNESS, interactive: false },
    );
    const err2 = errorOf(selfHostedPartial.exit);
    expect(err2).toBeInstanceOf(BadArgumentError);
    expect(err2 instanceof BadArgumentError && err2.reason).toBe("missing required flags in non-interactive mode: --self-hosted-url, --admin-key");
    expect(selfHostedPartial.optionsCalls).toBe(0);
  });

  test("refuses signed-out users, CI jobs, read-only repos, and older servers lacking pendingGitHostConnections", async () => {
    const signedOut = await runOrgInit(["org", "init", "--connector", "github", "--repo", "Acme-Labs/Platform.Org", "--name", "acme", "--hosting", "managed"], {
      ...DEFAULT_HARNESS,
      mode: "signedOut",
      interactive: false,
    });
    expect(errorOf(signedOut.exit)).toBeInstanceOf(NotLoggedInError);

    const ci = await runOrgInit(["org", "init", "--connector", "github", "--repo", "Acme-Labs/Platform.Org", "--name", "acme", "--hosting", "managed"], {
      ...DEFAULT_HARNESS,
      mode: "ci",
      interactive: false,
    });
    expect(errorOf(ci.exit)).toBeInstanceOf(BadPreconditionsError);

    const readOnly = await runOrgInit(["org", "init", "--connector", "github", "--repo", "Acme-Labs/Archived", "--name", "acme", "--hosting", "managed"], {
      ...DEFAULT_HARNESS,
      interactive: false,
    });
    const readOnlyErr = errorOf(readOnly.exit);
    expect(readOnlyErr).toBeInstanceOf(BadPreconditionsError);
    expect(readOnlyErr instanceof BadPreconditionsError && readOnlyErr.cause).toContain("push access");

    const oldServer = await runOrgInit(["org", "init", "--connector", "github", "--repo", "Acme-Labs/Platform.Org", "--name", "acme", "--hosting", "managed"], {
      ...DEFAULT_HARNESS,
      interactive: false,
      maybeFailOptionsWith: e.Option.some(
        new JiveServerRefused({
          call: "pendingGitHostConnections:options",
          reason: "Could not find public function for 'pendingGitHostConnections:options'.",
        }),
      ),
    });
    const oldServerErr = errorOf(oldServer.exit);
    expect(oldServerErr).toBeInstanceOf(BadPreconditionsError);
    expect(oldServerErr instanceof BadPreconditionsError && oldServerErr.cause).toContain("does not support pendingGitHostConnections:options yet");
  });

  test("a tag alone cannot turn a refusal into an unsupported-server error", async () => {
    const call = "pendingGitHostConnections:options";
    const tag = `Could not find public function for '${call}'.`;
    const refusal = new JiveServerRefused({ call, reason: "Access denied" }, e.Option.some(tag));
    const outcome = await runOrgInit(["org", "init", "--connector", "github", "--repo", "Acme-Labs/Platform.Org", "--name", "acme", "--hosting", "managed"], {
      ...DEFAULT_HARNESS,
      interactive: false,
      maybeFailOptionsWith: e.Option.some(refusal),
    });
    const error = errorOf(outcome.exit);
    expect(error instanceof BadPreconditionsError && error.cause).toBe(`${tag}: Access denied`);
  });

  test("jive org --help, jive org init --help, and Tab completion recognize init cleanly alongside orgs", async () => {
    const orgHelp = await runOrgInit(["org", "--help"]);
    expect(orgHelp.exit).toEqual(e.Exit.void);
    expect(orgHelp.stdout).toContain("jive org init [--connector <system>]");
    expect(orgHelp.stdout).toContain("  init\n");

    const initHelp = await runOrgInit(["org", "init", "--help"]);
    expect(initHelp.exit).toEqual(e.Exit.void);
    expect(initHelp.stdout).toContain("--connector <value>");
    expect(initHelp.stdout).toContain("--repo <value>");
    expect(initHelp.stdout).toContain("--name <value>");
    expect(initHelp.stdout).toContain("--hosting <value>");
    expect(initHelp.stdout).toContain("--self-hosted-url <value>");
    expect(initHelp.stdout).toContain("--admin-key <value>");

    const orgComp = await runOrgInit(["--compgen", "org", ""]);
    expect(orgComp.stdout).toBe("init\njive-sh\n");

    const hostingComp = await runOrgInit(["--compgen", "org", "init", "--hosting", ""]);
    expect(hostingComp.stdout).toBe("managed\nself-hosted\n");
  });
});
