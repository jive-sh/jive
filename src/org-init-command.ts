import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { Cli } from "jive-abstract-library";
import { TOOL_NAME } from "@/constants";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { jiveServerFailure, type ConvexServerChoice, type IJiveServer, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import {
  isMissingServerFunction,
  type DeployingRepository,
  type PendingGitHostConnector,
  type PendingGitHostRepository,
} from "@/modules/jive-server/org-init";
import {
  defaultOrgNameFromRepo,
  HOSTING_CHOICES,
  missingNonInteractiveFlags,
  validateAdminKey,
  validateOrganizationName,
  validateOrgInitPresets,
  validateSelfHostedUrl,
  type HostingChoice,
} from "@/modules/organizations/init-args";

/**
 * Interactive (with full flag-preset support) `jive org init` command.
 *
 * Connects a `git-host` connector through `@jive-sh/server`'s `pendingGitHostConnections:*` flow, selects the
 * deploying repository, gathers organization name and Convex hosting, and initializes the organization atomically via
 * `organizations:create`. Never echoes or logs self-hosted admin keys or session tokens.
 */
export const orgInitCommand = Cli.command({
  description: `Initialize a new Jive organization

${TOOL_NAME} org init [--connector <system>] [--repo <owner>/<name>] [--name <org-name>] [--hosting <managed|self-hosted>] [--self-hosted-url <url>] [--admin-key <key>]

Prompts interactively for any omitted input. Pass all required flags to run
non-interactively without a TTY.`,
  flags: {
    connector: Cli.flag.string({ description: "Git host connector system (e.g. github)" }),
    repo: Cli.flag.string({ description: "Deploying repository (<owner>/<name>)" }),
    name: Cli.flag.string({ description: "Organization name (3 to 64 lowercase letters, digits, inner hyphens)" }),
    hosting: Cli.flag.stringWithChoices({
      description: "Convex Hosting (managed or self-hosted)",
      *choices() {
        return HOSTING_CHOICES;
      },
    }),
    "self-hosted-url": Cli.flag.string({ description: "Self-hosted Convex server URL (http:// or https://)" }),
    "admin-key": Cli.flag.string({ description: "Self-hosted Convex admin key (never logged or echoed)" }),
  },
  *run({ flags, args }) {
    if (args.length > 0) {
      return yield* new BadArgumentError({
        argument: "arguments",
        reason: `pass inputs as flags (run \`${TOOL_NAME} org init --help\`)`,
      });
    }

    const validated = validateOrgInitPresets({
      connector: flags.connector,
      repo: flags.repo,
      name: flags.name,
      hosting: flags.hosting,
      selfHostedUrl: flags["self-hosted-url"],
      adminKey: flags["admin-key"],
    });
    if (e.Result.isFailure(validated)) {
      return yield* new BadArgumentError(validated.failure);
    }
    const presets = validated.success;

    const prompt = yield* modules.prompt;
    const interactive = yield* prompt.isInteractive();
    if (!interactive) {
      const missing = missingNonInteractiveFlags(presets);
      if (missing.length > 0) {
        return yield* new BadArgumentError({
          argument: "flags",
          reason: `missing required flags in non-interactive mode: ${missing.join(", ")}`,
        });
      }
    }

    const session = yield* requireUserSession();

    // 1. Choose or verify git-host connector.
    const connectors = yield* callServer(session, "pendingGitHostConnections:options", (server, liveSession) =>
      server.listPendingGitHostConnectors(liveSession),
    );
    const connector = yield* selectConnector({ connectors, maybePreset: presets.maybeConnector });

    // 2. Reuse a live unattached pending connection for this connector if present, or complete sign-in.
    const pendingConnectionId = yield* resolvePendingConnection({ session, connector, interactive });

    // 3. List and select/resolve the deploying repository from the connected git-host account.
    const repoList = yield* callServer(session, "pendingGitHostConnections:listRepositories", (server, liveSession) =>
      server.listPendingGitHostRepositories({
        session: liveSession,
        pendingConnectionId,
        maybeOwner: e.Option.map(presets.maybeRepo, ({ owner }) => owner),
      }),
    );
    if (repoList.status === "refused") {
      return yield* new BadPreconditionsError({ cause: repoList.reason, fix: "" });
    }
    const repository = yield* selectRepository({
      repositories: repoList.repositories,
      connectorName: connector.name,
      maybePreset: presets.maybeRepo,
    });

    // 4. Organization name (preset or interactive prompt defaulting to repo owner/name slug).
    const organizationName = yield* resolveOrganizationName({ repository, maybePreset: presets.maybeName });

    // 5. Convex Hosting (preset or interactive choice, plus self-hosted URL & silent admin key when self-hosted).
    const hosting = yield* resolveHosting({
      maybePreset: presets.maybeHosting,
      hasSelfHostedPresets: e.Option.isSome(presets.maybeSelfHostedUrl) || e.Option.isSome(presets.maybeAdminKey),
    });
    const convexServer = yield* resolveConvexServer({
      hosting,
      maybeSelfHostedUrl: presets.maybeSelfHostedUrl,
      maybeAdminKey: presets.maybeAdminKey,
    });

    // 6. Initialize the organization atomically with the deploying repository and pending connection handoff.
    const created = yield* callServer(session, "organizations:create", (server, liveSession) =>
      server.createOrganizationWithRepository({
        session: liveSession,
        name: organizationName,
        convexServer,
        repository: {
          owner: repository.owner,
          name: repository.name,
          immutableId: repository.immutableId,
          ownerImmutableId: repository.ownerImmutableId,
        } satisfies DeployingRepository,
        pendingConnectionId,
      }),
    );

    const bound = e.Option.getOrElse(created.maybeRepository, () => ({ owner: repository.owner, name: repository.name }));
    const starterDetail = e.Option.match(created.maybeStarterCommitSha, {
      onNone: () => "",
      onSome: (sha) => `, starter commit ${sha}`,
    });
    yield* e.Effect.log(
      `Initialized organization ${organizationName} (${hosting} Convex at ${created.url}, repository ${bound.owner}/${bound.name}${starterDetail}).`,
    );
  },
});

function* requireUserSession() {
  const sessions = yield* modules.session;
  if (e.Option.isSome(yield* sessions.currentPipeline())) {
    return yield* new BadPreconditionsError({
      cause: "Initializing an organization requires a signed-in user session, not a CI job.",
      fix: `Run \`${TOOL_NAME} user login\` as a person, then try again.`,
    });
  }
  const maybeUser = yield* sessions.currentUser();
  if (e.Option.isNone(maybeUser)) {
    return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
  }
  return maybeUser.value;
}

function* callServer<A>(
  session: Session,
  functionName: string,
  invoke: (server: IJiveServer, session: Session) => EffectGen<A, JiveServerError>,
) {
  const jiveServer = yield* modules.jiveServer;
  const sessions = yield* modules.session;
  const attempt = yield* e.Effect.result(e.Effect.gen(() => invoke(jiveServer, session)));
  if (e.Result.isSuccess(attempt)) return attempt.success;
  const failure = attempt.failure;
  if (failure._tag === "JiveServerRefused") {
    if (isMissingServerFunction(failure.reason, functionName)) {
      return yield* new BadPreconditionsError({
        cause: `This Jive server does not support ${functionName} yet.`,
        fix: "Upgrade @jive-sh/server or initialize the organization at https://jive.sh/organizations.",
      });
    }
    const checked = yield* e.Effect.result(e.Effect.gen(() => sessions.checkWithServer(session, { renew: false })));
    if (e.Result.isSuccess(checked) && e.Option.isNone(checked.success)) {
      return yield* new NotLoggedInError({ maybeReason: e.Option.some("your Jive session has expired or was ended") });
    }
  }
  return yield* new BadPreconditionsError({ cause: jiveServerFailure(failure), fix: "" });
}

function* selectConnector(input: {
  readonly connectors: ReadonlyArray<PendingGitHostConnector>;
  readonly maybePreset: e.Option.Option<string>;
}) {
  const { connectors, maybePreset } = input;
  if (connectors.length === 0) {
    return yield* new BadPreconditionsError({
      cause: "No git-host connectors are available on Jive.",
      fix: "",
    });
  }
  if (e.Option.isSome(maybePreset)) {
    const wanted = maybePreset.value;
    const maybeFound = e.Array.findFirst(connectors, (entry) => entry.system.toLowerCase() === wanted);
    if (e.Option.isNone(maybeFound)) {
      return yield* new BadArgumentError({
        argument: "--connector",
        reason: `unknown git-host connector "${wanted}"; available: ${connectors.map((c) => c.system).join(", ")}`,
      });
    }
    return maybeFound.value;
  }
  const prompt = yield* modules.prompt;
  const options = connectors.map((c) => c.system);
  const maybeChosen = yield* e.pipe(
    e.Effect.gen(() => prompt.choose({ question: "Git host connector:", options })),
    e.Effect.mapError(() => new BadArgumentError({ argument: "--connector", reason: "missing required flag in non-interactive mode: --connector" })),
  );
  const maybeSelected = e.Option.flatMap(maybeChosen, (system) => e.Array.findFirst(connectors, (c) => c.system === system));
  if (e.Option.isNone(maybeSelected)) {
    return yield* new BadArgumentError({ argument: "--connector", reason: "no git-host connector was chosen" });
  }
  return maybeSelected.value;
}

function* resolvePendingConnection(input: {
  readonly session: Session;
  readonly connector: PendingGitHostConnector;
  readonly interactive: boolean;
}) {
  const { session, connector, interactive } = input;
  const existing = yield* callServer(session, "pendingGitHostConnections:list", (server, liveSession) =>
    server.listPendingGitHostConnections(liveSession),
  );
  const now = yield* e.Clock.currentTimeMillis;
  const maybeReusable = e.Array.findFirst(
    existing,
    (entry) =>
      entry.system.toLowerCase() === connector.system.toLowerCase() &&
      e.Option.isNone(entry.attachedOrganizationId) &&
      entry.expiresAt > now,
  );
  if (e.Option.isSome(maybeReusable)) {
    yield* e.Effect.log(`Using existing ${connector.name} connection (${maybeReusable.value.account.name}).`);
    return maybeReusable.value.id;
  }

  const connectorInputs = yield* collectConnectorInputs({ connector, interactive });
  return yield* completePendingSignIn({ session, connector, inputs: connectorInputs });
}

function* collectConnectorInputs(input: {
  readonly connector: PendingGitHostConnector;
  readonly interactive: boolean;
}) {
  const { connector, interactive } = input;
  const fields = connector.connect.inputs;
  const collected: Record<string, string> = {};
  if (fields.length === 0) return collected;
  if (!interactive) {
    return yield* new BadPreconditionsError({
      cause: `Connector ${connector.system} requires interactive sign-in inputs (${fields.map((f) => f.name).join(", ")}).`,
      fix: `Run \`${TOOL_NAME} org init\` in an interactive terminal.`,
    });
  }
  const prompt = yield* modules.prompt;
  for (const field of fields) {
    if (field.input._tag === "Choice") {
      const options = field.input.options;
      const maybePicked = yield* e.pipe(
        e.Effect.gen(() => prompt.choose({ question: `${connector.name} ${field.name}:`, options })),
        e.Effect.mapError(() => new BadArgumentError({ argument: field.name, reason: "there is no terminal to ask" })),
      );
      if (e.Option.isNone(maybePicked)) {
        return yield* new BadArgumentError({ argument: field.name, reason: "no option was chosen" });
      }
      collected[field.name] = maybePicked.value;
    } else {
      const answer = yield* e.pipe(
        e.Effect.gen(() => prompt.ask(`${connector.name} ${field.name}:`)),
        e.Effect.mapError(() => new BadArgumentError({ argument: field.name, reason: "there is no terminal to ask" })),
      );
      if (answer === "") return yield* new BadArgumentError({ argument: field.name, reason: "must not be empty" });
      collected[field.name] = answer;
    }
  }
  return collected;
}

function* completePendingSignIn(input: {
  readonly session: Session;
  readonly connector: PendingGitHostConnector;
  readonly inputs: Readonly<Record<string, string>>;
}) {
  const { session, connector, inputs } = input;
  const initial = yield* callServer(session, "pendingGitHostConnections:startSignIn", (server, liveSession) =>
    server.startPendingGitHostSignIn({ session: liveSession, system: connector.system, inputs }),
  );
  if (initial.status === "completed") return initial.step.connectionId;
  if (initial.status === "refused") return yield* new BadPreconditionsError({ cause: initial.reason, fix: "" });

  let current = initial;
  if (current.step.kind === "device-code") {
    const { verificationUrl, verificationUrlComplete, userCode } = current.step;
    yield* e.Effect.log(
      e.Option.match(verificationUrlComplete, {
        onNone: () => `Open ${verificationUrl} and enter code ${userCode} to sign in to ${connector.name}.`,
        onSome: (url) => `Open ${url} (or ${verificationUrl} with code ${userCode}) to sign in to ${connector.name}.`,
      }),
    );
  } else {
    yield* e.Effect.log(`Open ${current.step.authorizationUrl} to sign in to ${connector.name}.`);
  }

  while (true) {
    const now = yield* e.Clock.currentTimeMillis;
    if (now >= current.step.expiresAt) {
      return yield* new BadPreconditionsError({
        cause: `Sign-in for ${connector.name} expired before it was approved.`,
        fix: `Run \`${TOOL_NAME} org init\` again.`,
      });
    }
    const waitMs = current.step.pollAfterMs > 0 ? current.step.pollAfterMs : 1_000;
    yield* e.Effect.sleep(e.Duration.millis(waitMs));
    const next = yield* callServer(session, "pendingGitHostConnections:pollSignIn", (server, liveSession) =>
      server.pollPendingGitHostSignIn({ session: liveSession, system: connector.system, requestId: current.requestId }),
    );
    if (next.status === "waiting") {
      current = next;
      continue;
    }
    if (next.status === "completed") return next.step.connectionId;
    return yield* new BadPreconditionsError({ cause: next.reason, fix: "" });
  }
}

function* selectRepository(input: {
  readonly repositories: ReadonlyArray<PendingGitHostRepository>;
  readonly connectorName: string;
  readonly maybePreset: e.Option.Option<{ readonly owner: string; readonly name: string }>;
}) {
  const { repositories, connectorName, maybePreset } = input;
  if (e.Option.isSome(maybePreset)) {
    const { owner, name } = maybePreset.value;
    const maybeMatched = e.Array.findFirst(
      repositories,
      (repo) => repo.owner.toLowerCase() === owner.toLowerCase() && repo.name.toLowerCase() === name.toLowerCase(),
    );
    if (e.Option.isNone(maybeMatched)) {
      return yield* new BadPreconditionsError({
        cause: `Repository ${owner}/${name} was not found in the connected ${connectorName} account.`,
        fix: "Check the repository name and account access, then try again.",
      });
    }
    if (!maybeMatched.value.canPush) {
      return yield* new BadPreconditionsError({
        cause: `The connected ${connectorName} account does not have push access to ${maybeMatched.value.fullName}.`,
        fix: "Choose a writable, non-archived repository and try again.",
      });
    }
    return maybeMatched.value;
  }
  const pushable = repositories.filter((repo) => repo.canPush);
  if (pushable.length === 0) {
    return yield* new BadPreconditionsError({
      cause: `No writable repositories were found in the connected ${connectorName} account.`,
      fix: `Create a repository on ${connectorName} first, then run \`${TOOL_NAME} org init\` again.`,
    });
  }
  const sorted = [...pushable].sort((left, right) => left.fullName.localeCompare(right.fullName));
  const labels = sorted.map((repo) => `${repo.owner}/${repo.name}`);
  const prompt = yield* modules.prompt;
  const maybeChosen = yield* e.pipe(
    e.Effect.gen(() => prompt.choose({ question: "Repository:", options: labels })),
    e.Effect.mapError(() => new BadArgumentError({ argument: "--repo", reason: "missing required flag in non-interactive mode: --repo" })),
  );
  const maybeSelected = e.Option.flatMap(maybeChosen, (label) =>
    e.Array.findFirst(sorted, (repo) => `${repo.owner}/${repo.name}` === label),
  );
  if (e.Option.isNone(maybeSelected)) {
    return yield* new BadArgumentError({ argument: "--repo", reason: "no repository was chosen" });
  }
  return maybeSelected.value;
}

function* resolveOrganizationName(input: {
  readonly repository: PendingGitHostRepository;
  readonly maybePreset: e.Option.Option<string>;
}) {
  if (e.Option.isSome(input.maybePreset)) return input.maybePreset.value;
  const maybeDefault = defaultOrgNameFromRepo(input.repository);
  const question = e.Option.match(maybeDefault, {
    onNone: () => "Organization name:",
    onSome: (slug) => `Organization name [${slug}]:`,
  });
  const prompt = yield* modules.prompt;
  const raw = yield* e.pipe(
    e.Effect.gen(() => prompt.ask(question)),
    e.Effect.mapError(() => new BadArgumentError({ argument: "--name", reason: "missing required flag in non-interactive mode: --name" })),
  );
  const chosen = raw === "" && e.Option.isSome(maybeDefault) ? maybeDefault.value : raw;
  const checked = validateOrganizationName(chosen);
  if (e.Result.isFailure(checked)) {
    return yield* new BadArgumentError({ argument: "--name", reason: checked.failure });
  }
  return checked.success;
}

function* resolveHosting(input: {
  readonly maybePreset: e.Option.Option<HostingChoice>;
  readonly hasSelfHostedPresets: boolean;
}) {
  if (e.Option.isSome(input.maybePreset)) return input.maybePreset.value;
  const prompt = yield* modules.prompt;
  const maybeChosen = yield* e.pipe(
    e.Effect.gen(() => prompt.choose({ question: "Convex Hosting:", options: HOSTING_CHOICES })),
    e.Effect.mapError(() => new BadArgumentError({ argument: "--hosting", reason: "missing required flag in non-interactive mode: --hosting" })),
  );
  if (e.Option.isNone(maybeChosen)) {
    return yield* new BadArgumentError({ argument: "--hosting", reason: "no hosting option was chosen" });
  }
  const hosting: HostingChoice = maybeChosen.value === "self-hosted" ? "self-hosted" : "managed";
  if (hosting === "managed" && input.hasSelfHostedPresets) {
    return yield* new BadArgumentError({
      argument: "--hosting",
      reason: "--self-hosted-url and --admin-key only apply when --hosting is self-hosted",
    });
  }
  return hosting;
}

function* resolveConvexServer(input: {
  readonly hosting: HostingChoice;
  readonly maybeSelfHostedUrl: e.Option.Option<string>;
  readonly maybeAdminKey: e.Option.Option<string>;
}) {
  if (input.hosting === "managed") return { hosting: "managed" } satisfies ConvexServerChoice;
  const prompt = yield* modules.prompt;
  const url = e.Option.isSome(input.maybeSelfHostedUrl)
    ? input.maybeSelfHostedUrl.value
    : yield* e.Effect.gen(function* () {
        const answer = yield* e.pipe(
          e.Effect.gen(() => prompt.ask("Self-hosted Convex URL:")),
          e.Effect.mapError(() => new BadArgumentError({ argument: "--self-hosted-url", reason: "missing required flag in non-interactive mode: --self-hosted-url" })),
        );
        const checked = validateSelfHostedUrl(answer);
        if (e.Result.isFailure(checked)) return yield* new BadArgumentError({ argument: "--self-hosted-url", reason: checked.failure });
        return checked.success;
      });
  const adminKey = e.Option.isSome(input.maybeAdminKey)
    ? input.maybeAdminKey.value
    : yield* e.Effect.gen(function* () {
        const answer = yield* e.pipe(
          e.Effect.gen(() => prompt.askSecret("Self-hosted Convex admin key:")),
          e.Effect.mapError(() => new BadArgumentError({ argument: "--admin-key", reason: "missing required flag in non-interactive mode: --admin-key" })),
        );
        const checked = validateAdminKey(answer);
        if (e.Result.isFailure(checked)) return yield* new BadArgumentError({ argument: "--admin-key", reason: checked.failure });
        return checked.success;
      });
  return { hosting: "selfHosted", url, adminKey } satisfies ConvexServerChoice;
}
