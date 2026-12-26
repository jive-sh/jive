import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { Cli, OSPlatform, SPAWN_PROCESS_DEFAULTS, daemonStatuses, repairDaemonRecords, upgrade } from "jive-abstract-library";
import { CreateInput, JiveAccount, createInputs, renderTemplate, type AbstractCreate } from "jive-abstract-abstraction";
import { PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { AbstractSource, otherPublisher, type Abstract } from "@/modules/abstracts/interface";
import { createPosition, inputCandidates, kindWordsOf, listingLine, nextKindWords } from "@/modules/abstracts/create-words";
import {
  ABSTRACT_NAME_PREFIX,
  REPOSITORY_INPUT,
  abstractNameForKind,
  checkChoiceOptions,
  checkChoiceValue,
  newPackageName,
  parseCreateArguments,
  pinAbstractDependency,
} from "@/modules/abstracts/new-package";
import { LinkResult, LinkScope, type WorkspaceLink } from "@/modules/bun/interface";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import { parseRepositoryName, type GitHubRepositoryName } from "@/modules/github/repository-name";
import { completeConnectWords, completeDisconnectWords, completeOnWords } from "@/modules/org-connectors/completion";
import type { IOrgConnectors, OrgConnectorFailed } from "@/modules/org-connectors/interface";
import { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import {
  buildOnPayload,
  formatConnectorList,
  isExplicitConnectionSpecifier,
  parseConnectArgs,
  parseDisconnectArgs,
  parseOnRawArgs,
  resolveActionSchema,
  resolveDisconnectTarget,
  type ResolvedFlagOccurrence,
} from "@/modules/org-connectors/schema-args";
import type { OrganizationRepositoryRequest } from "@/modules/organizations/repository";
import { LoadOutcome } from "@/modules/git/interface";
import { accountKeyFailure } from "@/modules/account-key/interface";
import { jiveServerFailure, type NamedPipeline } from "@/modules/jive-server/interface";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { wrapperLogger } from "@/modules/ssh-wrappers/stderr-logger";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { packageRelativePath } from "@/modules/tool-state/workspace-layout";

/** Tab after an org lists the repos already loaded under it in this workspace. */
const loadedRepoChoice =
  <E, R>(description: string, next: (repo: RepoIdentifier) => Cli.Node<E, R>) =>
  (org: string) =>
    Cli.choose({
      description,
      *choices() {
        const repos = yield* (yield* modules.git).localRepos(org);
        return repos.map((repo) => repo.repo);
      },
      next: (repo) => next(new RepoIdentifier(org, repo)),
    });

const workspaceOrgChoice = <E, R>(description: string, next: (org: string) => Cli.Node<E, R>) =>
  Cli.choose({
    description,
    *choices() {
      return yield* (yield* modules.git).localOrgs();
    },
    next,
  });

export const jive = Cli.make(TOOL_NAME, {
  load: Cli.choose({
    description: `\`${TOOL_NAME} load <org> <repo>\`: in a git repository, add the GitHub repo <org>/<repo> to the workspace, the nearest git repository from here up, as a submodule at packages/<its package name>, install it and link it with the workspace's packages; in no repository, clone it into ./<repo>. Either way it ends by running \`${TOOL_NAME} init\` in the repo it loaded`,
    *choices() {
      return yield* (yield* modules.git).localOrgs();
    },
    // The repo is a word of the command, not a choice: listing an org's repos needs a GitHub sign-in, which jive doesn't have.
    next: (org) =>
      Cli.command({
        description: `add the GitHub repo <repo> of ${org}: \`${TOOL_NAME} load ${org} <repo>\``,
        flags: {},
        *run({ args }) {
          const maybeRepo = e.Option.filter(e.Array.head(args), () => args.length === 1);
          if (e.Option.isNone(maybeRepo)) {
            const github = yield* modules.github;
            const orgAnswer = yield* e.Effect.result(e.Effect.gen(() => github.accountExists(org)));
            // GitHub not answering leaves it unknown, so only its definite "no such account" is said.
            const githubHasNoSuchOrg = e.Result.isSuccess(orgAnswer) && !orgAnswer.success;
            return yield* new UsageError({ command: ["load"], problems: githubHasNoSuchOrg ? [`No access to an org named ${org}`] : [] });
          }
          const repo = maybeRepo.value;
          const chosenRepo = new RepoIdentifier(org, repo);
          const currentDirectory = yield* (yield* OSPlatform).getCurrentDirectory();
          if (e.Option.isNone(yield* (yield* modules.toolState).findWorkspaceRoot(currentDirectory))) {
            const destination = path.join(currentDirectory, repo);
            // The echoed `git clone` shows where it goes.
            yield* (yield* modules.git).clone({ repo: chosenRepo, directory: destination });
            return yield* initialize({ directory: destination, maybeGitIdentity: e.Option.none(), useAccountGitIdentity: false });
          }
          // The identity and the sign-in come before anything is written, so either failing leaves the workspace as it was.
          const gitIdentity = yield* workspaceGitIdentity();
          yield* accountKey();
          const git = yield* modules.git;
          const { packageName, location, outcome } = yield* git.loadAsSubmodule(chosenRepo);
          yield* e.Effect.log(
            e.pipe(
              outcome,
              LoadOutcome.$match({
                Cloned: () => `Cloned ${org}/${repo} and staged it as a submodule`,
                Adopted: () => `Added the checkout of ${org}/${repo} already there as a submodule and staged it`,
                AlreadyLoaded: () => `${org}/${repo} is already the submodule there`,
              }),
            ),
          );
          const { workspaceRoot, repositories } = yield* workspaceRepositories();
          // The workspace's .gitmodules, which the new entry joined: its other GitHub URLs move to https too, unstaged.
          const rewritten = yield* git.useHttpsSubmoduleUrls(workspaceRoot);
          if (rewritten > 0)
            yield* e.Effect.log(`Moved ${rewritten} other submodule URL${rewritten === 1 ? "" : "s"} in ${path.join(workspaceRoot, ".gitmodules")} to https`);
          const bun = yield* modules.bun;
          yield* bun.install({ directory: location.absolutePath, packageName });
          yield* logLinks({
            workspaceRoot,
            links: yield* bun.linkWorkspace({ repositories, scope: LinkScope.Touching({ directory: location.absolutePath }) }),
          });
          yield* initialize({ directory: location.absolutePath, maybeGitIdentity: e.Option.some(gitIdentity), useAccountGitIdentity: false });
        },
      }),
  }),

  create: Cli.passThroughCommand({
    description:
      "make a new package at packages/<its package name> from the template of the abstract a kind names: `create library` uses jive-abstract-library's, `create agentic workflow` jive-abstract-agentic-workflow's; give each input the abstract asks for as --<input> <value>, and the GitHub repository it will be in as --repository <owner>/<name>, or answer when asked. With no kind it lists every abstract on npm and its inputs, and asks which",
    maybeComplete: e.Option.some(function* ({ typed, current }) {
      const position = createPosition({ typed, current });
      const cache = yield* modules.createCache;
      const packages = yield* e.pipe(
        e.Effect.gen(() => cache.listPackages()),
        e.Effect.mapError(({ reason }) => new Error(reason)),
      );
      if (position._tag === "Kind") return nextKindWords({ packages, kindWords: position.kindWords });
      const name = `${ABSTRACT_NAME_PREFIX}${position.kindWords.join("-")}`;
      // One the cache doesn't hold is never loaded just because Tab was pressed.
      if (!packages.some((cached) => cached.name === name)) return [];
      const cached = yield* e.pipe(
        e.Effect.gen(() => cache.getPackage({ name })),
        e.Effect.mapError(({ reason }) => new Error(reason)),
      );
      return inputCandidates({ cached, flagWords: position.flagWords, current });
    }),
    *run({ args }) {
      // Scoped so what loading the create code unpacked stays until its hook has run.
      yield* e.Effect.scoped(
        e.Effect.gen(function* () {
          const { kindWords, flags } = yield* fromResult(parseCreateArguments(args), "arguments");
          const abstractName = kindWords.length > 0 ? yield* fromResult(abstractNameForKind(kindWords), "kind") : yield* chooseKind();
          const { workspaceRoot } = yield* e.pipe(
            e.Effect.gen(function* () {
              return yield* (yield* modules.toolState).assertInWorkspace();
            }),
            e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
          );
          const { abstract, askedInputs, maybeCreateCode, optionsFromCache } = yield* createSource({ abstractName, workspaceRoot });
          const inputNames = askedInputs.map(({ name }) => name);
          if (inputNames.includes(REPOSITORY_INPUT)) {
            return yield* new BadPreconditionsError({
              cause: `Cannot create a package from ${abstract.name}: it names an input ${REPOSITORY_INPUT}, which jive asks for itself on every create`,
              fix: "",
            });
          }
          yield* e.Effect.log(
            `Creating from ${abstract.name} ${abstract.version}, ${e.pipe(
              abstract.source,
              AbstractSource.$match({
                Workspace: ({ directory }) => `the workspace's build at ${path.relative(workspaceRoot, directory)}`,
                Registry: ({ tarballUrl }) => `downloaded from ${tarballUrl}`,
              }),
            )}; it asks for ${inputNames.join(", ")}${optionsFromCache ? ", as jive-daemon's create cache holds them" : ""}, and jive for ${REPOSITORY_INPUT}`,
          );

          const unknownFlags = Object.keys(flags).filter((name) => !inputNames.includes(name) && name !== REPOSITORY_INPUT);
          if (unknownFlags.length > 0) {
            return yield* new BadArgumentError({
              argument: unknownFlags.map((name) => `--${name}`).join(", "),
              reason: `${abstract.name} asks for ${inputNames.map((name) => `--${name}`).join(", ")}, and jive for --${REPOSITORY_INPUT}`,
            });
          }
          // A --repository in the wrong shape is refused before anything is asked.
          const maybeGivenRepository = yield* e.Effect.transposeOption(e.Option.map(e.Record.get(flags, REPOSITORY_INPUT), repositoryArgument));
          const inputs: Record<string, string> = {};
          for (const { name, input } of askedInputs) {
            const maybeFlag = e.Record.get(flags, name);
            inputs[name] = yield* e.pipe(
              input,
              CreateInput.$match({
                FreeText: () => (e.Option.isSome(maybeFlag) ? e.Effect.succeed(maybeFlag.value) : askFor(name)),
                Choice: ({ options }) => chooseInput({ abstractName: abstract.name, inputName: name, options, maybeFlag }),
              }),
            );
          }
          const repository = e.Option.isSome(maybeGivenRepository) ? maybeGivenRepository.value : yield* repositoryArgument(yield* askFor(REPOSITORY_INPUT));

          const rendered = yield* e.pipe(
            renderTemplate({ files: abstract.templateFiles, inputs }),
            e.Effect.mapError((reason) => BadPreconditionsError.fromInternalError(`Cannot render ${abstract.name}'s template`, reason)),
          );
          const files = pinAbstractDependency({ files: rendered, abstractName: abstract.name, version: abstract.version });
          const packageName = yield* fromResult(newPackageName(files), "inputs");
          const relativeDestination = packageRelativePath(packageName);
          const destination = path.join(workspaceRoot, relativeDestination);
          const fs = yield* e.FileSystem.FileSystem;
          const fsFailure = ({ message }: { readonly message: string }) =>
            BadPreconditionsError.fromInternalError(`Cannot write ${relativeDestination}`, message);
          if (yield* e.pipe(fs.exists(destination), e.Effect.mapError(fsFailure))) {
            return yield* new BadPreconditionsError({
              cause: `${relativeDestination} already exists`,
              fix: `Remove it, or create the package under another name`,
            });
          }
          for (const file of files) {
            const target = path.join(destination, ...file.path.split("/"));
            yield* e.pipe(fs.makeDirectory(path.dirname(target), { recursive: true }), e.Effect.mapError(fsFailure));
            yield* e.pipe(fs.writeFileString(target, file.contents), e.Effect.mapError(fsFailure));
          }
          const isOrganization = abstractName === "jive-abstract-organization";
          let maybeManagedOrganization = e.Option.none<string>();
          if (e.Option.isSome(maybeCreateCode)) {
            const createCode = maybeCreateCode.value;
            const organizations = yield* modules.organizations;
            yield* e.Effect.log(`Running ${abstract.name}'s post-template hook in ${relativeDestination}`);
            yield* e.pipe(
              e.Effect.gen(() => createCode.afterTemplate({ inputs, packageDirectory: destination })),
              e.Effect.provideService(JiveAccount, {
                *createOrganization(organization) {
                  const { url } = yield* e.pipe(
                    e.Effect.gen(() => organizations.create(organization)),
                    e.Effect.mapError(({ reason }) => reason),
                  );
                  if (isOrganization && organization.hosting === "managed") maybeManagedOrganization = e.Option.some(organization.name);
                  yield* e.Effect.log(`Created the organization ${organization.name} on Jive; its Convex server is ${url}`);
                  return { url };
                },
              }),
              e.Effect.mapError(
                (reason) =>
                  new BadPreconditionsError({
                    cause: `${abstract.name}'s post-template hook failed: ${reason}`,
                    fix: e.Option.match(maybeManagedOrganization, {
                      onSome: (name) => `Keep ${relativeDestination}. ${name} already exists. ${organizationRepositoryGuidance({ name, repository })}`,
                      onNone: () =>
                        isOrganization
                          ? `The rendered package is at ${relativeDestination}. Check https://jive.sh/organizations before retrying creation.`
                          : `${relativeDestination} holds the rendered template and whatever the hook wrote before it failed; remove it before creating the package again`,
                    }),
                  }),
              ),
            );
          }
          if (e.Option.isSome(maybeManagedOrganization)) {
            yield* e.Effect.log(
              `Created ${packageName} at ${relativeDestination} (${files.length} files). Once the repository exists, \`${TOOL_NAME} load ${repository.owner} ${repository.name}\` adds it to this workspace.`,
            );
            return yield* finishOrganizationRepository({ name: maybeManagedOrganization.value, repository, relativeDestination });
          }
          yield* e.Effect.log(
            `Created ${packageName} at ${relativeDestination} (${files.length} files). It is not a repository yet: create the GitHub repository ${repository.owner}/${repository.name}, then \`${TOOL_NAME} load ${repository.owner} ${repository.name}\` adds it to this workspace`,
          );
        }),
      );
    },
  }),

  unload: workspaceOrgChoice(
    "remove a loaded repo from this workspace",
    loadedRepoChoice("a repo loaded in this workspace", (repo) =>
      Cli.command({
        description: `remove ${repo.packageName()} from this workspace`,
        flags: {},
        *run() {
          const {
            location: { absolutePath },
          } = yield* (yield* modules.git).loadedRepository(repo);
          const { repositories } = yield* workspaceRepositories();
          const reinstalled = yield* (yield* modules.bun).unlinkPackage({ repositories, packageDirectory: absolutePath });
          if (reinstalled.length > 0) yield* e.Effect.log(`${repo.packageName()} unlinked from ${reinstalled.join(", ")}, which have their registry copy back`);
          yield* (yield* modules.git).removeSubmodule(repo);
        },
      }),
    ),
  ),

  on: workspaceOrgChoice(
    "run a command in a loaded repo's directory",
    loadedRepoChoice("a repo loaded in this workspace", (repo) =>
      Cli.command({
        description: `run a command in ${repo.packageName()}'s directory; put -- before the command's own flags`,
        flags: {},
        *run({ args }) {
          const maybeCommand = e.Array.head(args);
          if (e.Option.isNone(maybeCommand)) {
            return yield* new BadArgumentError({ argument: "command", reason: `give the command to run after ${repo.org} ${repo.repo}` });
          }
          const {
            location: { absolutePath },
          } = yield* (yield* modules.git).loadedRepository(repo);
          yield* runInThisTerminal({ command: maybeCommand.value, args: args.slice(1), cwd: absolutePath });
        },
      }),
    ),
  ),

  login: Cli.command({
    description: "sign in to Jive with your jive.sh passkey and fetch your account's public key, which git signing and pushes use",
    flags: {
      cicd: Cli.flag.boolean({ description: "in a CI/CD job: exchange the job's GitHub OIDC token for a session of its pipeline" }),
    },
    *run({ flags }) {
      const sessions = yield* modules.session;
      const session = yield* e.pipe(
        e.Effect.gen(() => (flags.cicd ? sessions.signInAsPipeline() : sessions.signIn())),
        e.Effect.mapError(
          ({ reason }) =>
            new BadPreconditionsError({
              cause: `Sign-in did not finish: ${reason}`,
              fix: flags.cicd ? "Fix what the reason names, then run the job again" : `Run \`${TOOL_NAME} login\` again`,
            }),
        ),
      );
      const ends = new Date(session.expiresAt).toLocaleString();
      if (flags.cicd) return yield* e.Effect.log(`Signed in to Jive until ${ends}`);
      // Asking whose session it is also saves the username, so jive-daemon can say who is signed in while offline.
      const maybeAccount = yield* e.pipe(
        e.Effect.gen(() => sessions.checkWithServer(session, { renew: false })),
        e.Effect.mapError((error) =>
          BadPreconditionsError.fromInternalError("Signed in, but could not ask Jive whose session it is", jiveServerFailure(error)),
        ),
      );
      if (e.Option.isNone(maybeAccount)) {
        return yield* BadPreconditionsError.fromNotLoggedInError(new NotLoggedInError({ maybeReason: e.Option.some("Jive ended the new session at once") }));
      }
      // A person's session moves its end a day on with each use, on the server.
      yield* e.Effect.log(`Signed in to Jive as ${maybeAccount.value.username}; the session ends ${ends} unless this machine uses it before then`);
      // A person's machine signs with the account key, which lives on the server; this keeps its public half.
      const accountKeys = yield* modules.accountKey;
      const { publicKeyFile } = yield* e.pipe(
        e.Effect.gen(() => accountKeys.ensure()),
        e.Effect.mapError((error) => BadPreconditionsError.fromInternalError("Could not fetch your account's SSH key", accountKeyFailure(error))),
      );
      yield* e.Effect.log(`Your account's public key is at ${publicKeyFile}`);
    },
  }),

  whoami: Cli.command({
    description: "print the handle of the Jive account this machine is signed in as, as jive-daemon reports it",
    flags: {},
    *run() {
      const daemonClient = yield* modules.daemonClient;
      const answer = yield* e.Effect.result(e.Effect.gen(() => daemonClient.whoAmI()));
      if (e.Result.isFailure(answer)) return yield* new BadPreconditionsError(daemonProblem(answer.failure));
      const status = answer.success;
      if (status._tag === "SignedOut") return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
      if (status._tag === "SigningIn")
        return yield* new BadPreconditionsError({
          cause: "Jive sign-in is in progress",
          fix: "Finish the sign-in, then run the command again",
        });
      const account = e.Option.getOrElse(status.username, () => "an account whose name this machine has not saved yet");
      yield* e.Effect.log(status.confirmedByServer ? account : `${account} (not confirmed: can't reach Jive's server)`);
    },
  }),

  init: Cli.command({
    description:
      "set up the nearest git repository as a Jive workspace, or create one on main. Use the complete Git identity from your Account Profile, the root's local Git config, or the terminal. Configure signing and SSH through Jive, check out missing submodules, normalize existing .gitmodules URLs, and link workspace packages",
    flags: {},
    *run() {
      yield* initialize({ directory: yield* (yield* OSPlatform).getCurrentDirectory(), maybeGitIdentity: e.Option.none(), useAccountGitIdentity: true });
    },
  }),

  provision: Cli.command({
    description:
      "make sure a resource instance exists. For connector-package-registry, run in the GitHub Actions publishing job: it sends the job's signed identity directly to its organization's server. Set JIVE_ORGANIZATION when the organization's name differs from its GitHub owner and the directory requires a name. For convex-deployment and other supported kinds, a job uses the session opened by jive login --cicd, and an organization owner names --repository and pipes the result to the program that reads it. Prints one JSON object of instance outputs on stdout, possibly including a credential; other lines go to stderr",
    flags: {
      repository: Cli.flag.string({
        description:
          "<owner>/<name>, the code repository whose pipeline will use the instance, registered to an organization your account owns; left out in a deploy job",
      }),
      environment: Cli.flag.string({
        description:
          "the GitHub Actions environment that pipeline deploys from, for a kind that needs one, such as connector-package-registry; left out in a deploy job",
      }),
      instance: Cli.flag.string({
        description:
          'the instance as JSON, in place of the one ./package.json declares under jive.resources.<kind>.<name>, or { "name": <name> } when it declares none',
      }),
    },
    *run({ args, flags }) {
      const maybeNamed = e.Option.all({ kind: e.Array.get(args, 0), name: e.Array.get(args, 1) });
      if (e.Option.isNone(maybeNamed)) {
        return yield* new BadArgumentError({
          argument: "kind and instance",
          reason: `give both, e.g. \`${TOOL_NAME} provision connector-package-registry @scope/name\``,
        });
      }
      const { kind, name } = maybeNamed.value;
      const maybePipeline = yield* namedPipeline(flags);
      const instance = yield* e.Option.match(flags.instance, {
        onSome: (json) => parseInstance(json),
        onNone: () => declaredInstance(kind, name),
      });
      // A deploy hook reads the outputs from stdout, so every log line of this command goes to stderr.
      const { outputs } = yield* e.pipe(
        e.Effect.gen(function* () {
          const ready = yield* (yield* modules.provisioning).ensure({ kind, instance, maybePipeline });
          yield* e.Effect.log(`${kind} ${name} is ready (${ready.instanceId})`);
          return ready;
        }),
        e.Effect.mapError(({ reason }) => new BadPreconditionsError({ cause: reason, fix: "" })),
        e.Effect.provide(wrapperLogger(TOOL_NAME)),
      );
      const stdio = yield* e.Stdio.Stdio;
      yield* e.Stream.run(e.Stream.make(`${JSON.stringify(outputs)}\n`), stdio.stdout());
    },
  }),

  daemons: Cli.command({
    description:
      "list every Jive daemon registered on this machine, with where its executable lives, after repairing any broken registration record and pruning stale daemon log files",
    flags: {},
    *run() {
      yield* repairDaemonRecords;
      const statuses = yield* daemonStatuses;
      if (statuses.length === 0) {
        yield* e.Effect.log("No Jive daemons are registered.");
        return;
      }
      for (const { registration, state, pid, executableExists } of statuses) {
        const pidText = e.Option.match(pid, { onNone: () => "", onSome: (value) => ` (pid ${value})` });
        yield* e.Effect.log(
          [
            `${registration.name} — ${registration.packageName}: ${state}${pidText}`,
            `  executable ${registration.executable}${executableExists ? "" : " (missing: this registration is stale)"}`,
            `  log        ${registration.logPath}`,
          ].join("\n"),
        );
      }
    },
  }),

  upgrade: Cli.command({
    description: `upgrade ${TOOL_NAME} to its latest version with the package manager that installed it`,
    flags: {},
    *run() {
      yield* e.pipe(
        upgrade({ packageName: PACKAGE_NAME, maybeCommandPath: e.Option.none() }),
        e.Effect.mapError((reason) => BadPreconditionsError.fromInternalError(`Could not upgrade ${PACKAGE_NAME}`, reason)),
      );
    },
  }),

  org: Cli.choose({
    description: `act on an organization's connectors and resources: \`${TOOL_NAME} org <organization> connector list | connect | disconnect | on\``,
    *choices() {
      const orgConnectors = yield* modules.orgConnectors;
      return yield* e.pipe(
        e.Effect.gen(() => orgConnectors.listOrganizations()),
        e.Effect.mapError(({ reason }) => new Error(reason)),
      );
    },
    next: (organization) => ({
      connector: {
        list: Cli.command({
          description: `list connectors installed on ${organization} and their active <connector>.<id> connections`,
          flags: {
            json: Cli.flag.boolean({ description: "print the full discovery payload as JSON on stdout" }),
          },
          *run({ flags }) {
            const catalog = yield* orgConnectorCall((orgConnectors) => orgConnectors.discover(organization));
            if (flags.json) {
              const stdio = yield* e.Stdio.Stdio;
              yield* e.Stream.run(e.Stream.make(`${e.Formatter.formatJson(e.Schema.encodeSync(DiscoveredCatalog)(catalog), { space: 2 })}\n`), stdio.stdout());
              return;
            }
            yield* e.Effect.log(formatConnectorList(catalog));
          },
        }),
      },

      connect: Cli.passThroughCommand({
        description: `connect an account for <connector> on ${organization} (installing the connector automatically if it is not installed yet): \`${TOOL_NAME} org ${organization} connect <connector> [<id>] [--input <key=value>…] [--resource <provider>.<resource>…]\``,
        maybeComplete: e.Option.some(function* ({ typed, current }) {
          const catalog = yield* discoverForCompletion(organization);
          return completeConnectWords({ catalog, typed, current });
        }),
        *run({ args }) {
          const parsed = yield* fromResult(parseConnectArgs(args), "arguments");
          const initial = yield* orgConnectorCall((orgConnectors) => orgConnectors.connect({ organization, ...parsed }));
          if (initial.status === "installing") {
            yield* e.Effect.log(formatInstallingConnector(initial));
            return;
          }
          if (initial.status === "connected") {
            yield* e.Effect.log(`Connected ${initial.ref} (${initial.account.name}).`);
            return;
          }
          if (initial.status === "needsGitHost" || initial.status === "refused") {
            return yield* new BadPreconditionsError({ cause: initial.reason, fix: "" });
          }

          let current = initial;
          const { verificationUrl, verificationUrlComplete, userCode } = initial.step;
          yield* e.Effect.log(
            e.Option.match(verificationUrlComplete, {
              onNone: () => `Open ${verificationUrl} and enter code ${userCode} to finish connecting ${initial.ref}.`,
              onSome: (url) => `Open ${url} (or ${verificationUrl} with code ${userCode}) to finish connecting ${initial.ref}.`,
            }),
          );

          while (true) {
            const now = yield* e.Clock.currentTimeMillis;
            if (now >= current.step.expiresAt) {
              return yield* new BadPreconditionsError({
                cause: `Sign-in for ${current.ref} expired before it was approved.`,
                fix: `Run \`${TOOL_NAME} org ${organization} connect ${[parsed.connector, ...e.Option.toArray(parsed.maybeId)].join(" ")}\` again.`,
              });
            }
            const waitMs = current.step.pollAfterMs > 0 ? current.step.pollAfterMs : 1_000;
            yield* e.Effect.sleep(e.Duration.millis(waitMs));
            const next = yield* orgConnectorCall((orgConnectors) =>
              orgConnectors.pollConnect({
                organization,
                connector: current.connector,
                requestId: current.requestId,
                id: current.id,
              }),
            );
            if (next.status === "waiting") {
              current = next;
              continue;
            }
            if (next.status === "connected") {
              yield* e.Effect.log(`Connected ${next.ref} (${next.account.name}).`);
              return;
            }
            if (next.status === "installing") {
              yield* e.Effect.log(formatInstallingConnector(next));
              return;
            }
            return yield* new BadPreconditionsError({ cause: next.reason, fix: "" });
          }
        },
      }),

      disconnect: Cli.passThroughCommand({
        description: `disconnect an active connector account on ${organization}: \`${TOOL_NAME} org ${organization} disconnect <connector>[.<id>]\``,
        maybeComplete: e.Option.some(function* ({ typed, current }) {
          const catalog = yield* discoverForCompletion(organization);
          return completeDisconnectWords({ catalog, typed, current });
        }),
        *run({ args }) {
          const parsed = yield* fromResult(parseDisconnectArgs(args), "arguments");
          const connection = isExplicitConnectionSpecifier(parsed.target)
            ? parsed.target
            : yield* fromResult(
                resolveDisconnectTarget({
                  target: parsed.target,
                  catalog: yield* orgConnectorCall((orgConnectors) => orgConnectors.discover(organization)),
                }),
                "connection",
              );
          const disconnected = yield* orgConnectorCall((orgConnectors) =>
            orgConnectors.disconnect({
              organization,
              connection,
              forgetUnreadable: parsed.forgetUnreadable,
            }),
          );
          yield* e.Effect.log(`Disconnected ${e.Option.getOrElse(disconnected.maybeRef, () => disconnected.connectionId)}.`);
        },
      }),

      on: Cli.passThroughCommand({
        description: `invoke a resource provider action on ${organization} using live connector schemas: \`${TOOL_NAME} org ${organization} on <resource-provider>.<resource> <action> [--connector <connector>.<id>] [--workflow <workflow>] [--input - | --input @<path> | --<field> <value>…]\``,
        maybeComplete: e.Option.some(function* ({ typed, current }) {
          const catalog = yield* discoverForCompletion(organization);
          return completeOnWords({ catalog, typed, current });
        }),
        *run({ args }) {
          const parsed = yield* fromResult(parseOnRawArgs(args), "arguments");
          const catalog = yield* orgConnectorCall((orgConnectors) => orgConnectors.discover(organization));
          const resolvedSchema = yield* fromResult(
            resolveActionSchema({
              catalog,
              provider: parsed.provider,
              resource: parsed.resource,
              action: parsed.action,
              maybeConnector: parsed.maybeConnector,
            }),
            `${parsed.provider}.${parsed.resource} ${parsed.action}`,
          );
          let stdinConsumed = false;
          const readStdinOnce = (argument: string) =>
            e.Effect.gen(function* () {
              if (stdinConsumed) {
                return yield* new BadArgumentError({ argument, reason: "standard input (-) can only be read once per command" });
              }
              stdinConsumed = true;
              const stdio = yield* e.Stdio.Stdio;
              return yield* e.pipe(
                e.Stream.decodeText(stdio.stdin),
                e.Stream.mkString,
                e.Effect.mapError((error) => BadPreconditionsError.fromInternalError("Could not read standard input", error.message)),
              );
            });
          const readFileText = (filePath: string, argument: string) =>
            e.Effect.gen(function* () {
              const fs = yield* e.FileSystem.FileSystem;
              return yield* e.pipe(
                fs.readFileString(filePath),
                e.Effect.mapError((error) => new BadArgumentError({ argument, reason: `could not read ${filePath}: ${error.message}` })),
              );
            });

          const maybeBaseInput = yield* e.Effect.transposeOption(
            e.Option.map(parsed.maybeInput, (source) =>
              e.Effect.gen(function* () {
                const rawJson =
                  source === "-" || source === "@-"
                    ? yield* readStdinOnce("--input")
                    : source.startsWith("@")
                      ? yield* readFileText(source.slice(1), "--input")
                      : source;
                return yield* e.Effect.mapError(decodeJson(rawJson), () => new BadArgumentError({ argument: "--input", reason: "is not valid JSON" }));
              }),
            ),
          );

          const resolvedFlags: Array<ResolvedFlagOccurrence> = [];
          for (const { name, maybeRawValue } of parsed.flags) {
            const maybeSource = e.Option.filter(maybeRawValue, (value) => value.startsWith("@") && value.length > 1);
            if (e.Option.isNone(maybeSource)) {
              resolvedFlags.push({ name, maybeRawValue, fromFileOrStdin: false });
              continue;
            }
            const text = maybeSource.value === "@-" ? yield* readStdinOnce(`--${name}`) : yield* readFileText(maybeSource.value.slice(1), `--${name}`);
            resolvedFlags.push({ name, maybeRawValue: e.Option.some(text), fromFileOrStdin: true });
          }

          const payload = yield* fromResult(
            buildOnPayload({
              actionSchema: resolvedSchema.input,
              maybeBaseInput,
              flags: resolvedFlags,
            }),
            "arguments",
          );
          const { result } = yield* orgConnectorCall((orgConnectors) =>
            orgConnectors.invoke({
              organization,
              provider: parsed.provider,
              resource: parsed.resource,
              action: parsed.action,
              maybeConnector: parsed.maybeConnector,
              maybeWorkflow: parsed.maybeWorkflow,
              args: payload,
            }),
          );
          const stdio = yield* e.Stdio.Stdio;
          yield* e.Stream.run(e.Stream.make(`${e.Formatter.formatJson(result, { space: 2 })}\n`), stdio.stdout());
        },
      }),
    }),
  }),
});

/** The pipeline a person names with `--repository <owner>/<name>` and `--environment`; none in a deploy job. */
const namedPipeline = (flags: {
  readonly repository: e.Option.Option<string>;
  readonly environment: e.Option.Option<string>;
}): e.Effect.Effect<e.Option.Option<NamedPipeline>, BadArgumentError> => {
  if (e.Option.isNone(flags.repository)) {
    return e.Option.isSome(flags.environment)
      ? e.Effect.fail(new BadArgumentError({ argument: "--environment", reason: "goes with --repository <owner>/<name>, the repository whose pipeline it is" }))
      : e.Effect.succeed(e.Option.none());
  }
  return e.Effect.map(repositoryArgument(flags.repository.value), (repository) => e.Option.some({ repository, maybeEnvironment: flags.environment }));
};

const decodeJson = e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(e.Schema.Unknown));

const parseInstance = (json: string): e.Effect.Effect<unknown, BadArgumentError> =>
  e.Effect.mapError(decodeJson(json), () => new BadArgumentError({ argument: "--instance", reason: "is not JSON" }));

/** The instance in `jive.resources.<kind>.<name>`, or the kind's name-based default. */
const DeclaredResources = e.Schema.fromJsonString(
  e.Schema.Struct({
    jive: e.Schema.Struct({
      resources: e.Schema.Record(e.Schema.String, e.Schema.Record(e.Schema.String, e.Schema.Unknown)),
    }),
  }),
);

const declaredInstance = (kind: string, name: string): e.Effect.Effect<unknown, never, e.FileSystem.FileSystem> =>
  e.Effect.gen(function* () {
    const named = kind === "connector-package-registry" ? { packageName: name } : { name };
    const contents = yield* e.Effect.result((yield* e.FileSystem.FileSystem).readFileString("package.json"));
    if (e.Result.isFailure(contents)) return named;
    const declared = yield* e.Effect.result(e.Schema.decodeUnknownEffect(DeclaredResources)(contents.success));
    if (e.Result.isFailure(declared)) return named;
    return e.pipe(
      e.Record.get(declared.success.jive.resources, kind),
      e.Option.flatMap(e.Record.get(name)),
      e.Option.getOrElse((): unknown => named),
    );
  });

/** Runs an `orgConnectors` call, translating `OrgConnectorFailed` into `BadPreconditionsError` while preserving `NotLoggedInError`. */
function orgConnectorCall<A>(run: (orgConnectors: IOrgConnectors) => EffectGen<A, NotLoggedInError | OrgConnectorFailed>) {
  return e.Effect.gen(function* () {
    const orgConnectors = yield* modules.orgConnectors;
    return yield* e.pipe(
      e.Effect.gen(() => run(orgConnectors)),
      e.Effect.catchTag("OrgConnectorFailed", ({ reason, maybeFix }) =>
        e.Effect.fail(new BadPreconditionsError({ cause: reason, fix: e.Option.getOrElse(maybeFix, () => "") })),
      ),
    );
  });
}

function discoverForCompletion(organization: string) {
  return e.Effect.gen(function* () {
    const orgConnectors = yield* modules.orgConnectors;
    return yield* e.pipe(
      e.Effect.gen(() => orgConnectors.discover(organization)),
      e.Effect.catchTags({
        NotLoggedInError: ({ maybeReason }) => e.Effect.fail(new Error(e.Option.getOrElse(maybeReason, () => "not logged in"))),
        OrgConnectorFailed: ({ reason }) => e.Effect.fail(new Error(reason)),
      }),
    );
  });
}

function formatInstallingConnector(result: {
  readonly connector: string;
  readonly package: string;
  readonly version: string;
  readonly commit: string;
  readonly repository: string;
  readonly alreadyPending: boolean;
}): string {
  const lead = result.alreadyPending
    ? `Connector ${result.connector} (${result.package}@${result.version}) install is already pending`
    : `Queued installation of connector ${result.connector} (${result.package}@${result.version})`;
  return `${lead} in ${result.repository} (commit ${result.commit}). Wait for the organization deploy to finish, then run connect again.`;
}

/** A step's result, its failure being the person's argument `argument` that it names. */
const fromResult = <A>(result: e.Result.Result<A, string>, argument: string): e.Effect.Effect<A, BadArgumentError> =>
  e.Result.isSuccess(result) ? e.Effect.succeed(result.success) : e.Effect.fail(new BadArgumentError({ argument, reason: result.failure }));

const organizationPage = (name: string) => `https://jive.sh/organizations?name=${encodeURIComponent(name)}`;

function organizationRepositoryGuidance({ name, repository }: OrganizationRepositoryRequest): string {
  return `Open ${organizationPage(name)} as an owner to finish setup. If Infrastructure repository is listed, choose a git host connector, connect an account with repositories enabled, and choose ${repository.owner}/${repository.name}.`;
}

function* finishOrganizationRepository(input: OrganizationRepositoryRequest & { readonly relativeDestination: string }) {
  const { name, repository, relativeDestination } = input;
  const daemon = yield* modules.daemonClient;
  const selection = yield* e.pipe(
    e.Effect.gen(() => daemon.chooseOrganizationRepository({ name, repository })),
    e.Effect.mapError(
      (error) =>
        new BadPreconditionsError({
          cause: `${name} was created, but Jive could not confirm the infrastructure repository selection: ${error._tag === "DaemonRefused" ? error.message : daemonProblem(error).cause}`,
          fix: `Keep ${relativeDestination}. ${organizationRepositoryGuidance(input)}`,
        }),
    ),
  );
  switch (selection.status) {
    case "recorded": {
      yield* e.Effect.log(`Selected ${selection.repository.owner}/${selection.repository.name} as the infrastructure repository for ${name}.`);
      const remaining = e.Option.getOrElse(selection.remaining, () => []);
      if (remaining.length > 0) yield* e.Effect.log(`Open ${organizationPage(name)} as an owner to choose ${remaining.join(", ")}.`);
      return;
    }
    case "satisfied":
      return yield* e.Effect.log(`Jive reports no outstanding required resources for ${name}.`);
    case "needsChoice":
      return yield* e.Effect.log(`${selection.reason} ${organizationRepositoryGuidance(input)}`);
  }
}

/** A `--repository <owner>/<name>` value, as `jive create` and `jive provision` take it. */
const repositoryArgument = (text: string): e.Effect.Effect<GitHubRepositoryName, BadArgumentError> => fromResult(parseRepositoryName(text), "--repository");

/** Asks on the terminal for an input the person did not give as a flag. */
const askFor = (inputName: string): e.Effect.Effect<string, BadArgumentError | BadPreconditionsError, e.Terminal.Terminal> =>
  e.Effect.gen(function* () {
    const terminal = yield* e.Terminal.Terminal;
    yield* e.pipe(
      terminal.display(`${inputName}: `),
      e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError("Cannot write to the terminal", message)),
    );
    const answer = (yield* e.pipe(
      terminal.readLine,
      e.Effect.mapError(() => new BadArgumentError({ argument: `--${inputName}`, reason: "not given, and the terminal gave no answer" })),
    )).trim();
    if (answer === "") return yield* new BadArgumentError({ argument: `--${inputName}`, reason: "is empty" });
    return answer;
  });

/** `jive create` with no kind: lists every package the create cache holds, with its inputs, and asks which to use. */
const chooseKind = () =>
  e.Effect.gen(function* () {
    const cache = yield* modules.createCache;
    const cannotList = ({ reason }: { readonly reason: string }) =>
      new BadPreconditionsError({ cause: `Cannot list what ${TOOL_NAME} create can use: ${reason}`, fix: "" });
    const packages = yield* e.pipe(
      e.Effect.gen(() => cache.listPackages()),
      e.Effect.mapError(cannotList),
    );
    if (packages.length === 0)
      return yield* cannotList({ reason: "jive-daemon's create cache holds no abstract yet; it fills it from npm within a few minutes of starting" });
    for (const { name } of packages)
      yield* e.Effect.log(
        listingLine(
          yield* e.pipe(
            e.Effect.gen(() => cache.getPackage({ name })),
            e.Effect.mapError(cannotList),
          ),
        ),
      );
    const kindOf = ({ name }: { readonly name: string }) => kindWordsOf(name).join(" ");
    const notChosen = (why: string) => new BadArgumentError({ argument: "kind", reason: `not given, and ${why}; give one of the kinds above` });
    const prompt = yield* modules.prompt;
    const maybeChosen = yield* e.pipe(
      e.Effect.gen(() => prompt.choose({ question: "kind:", options: packages.map(kindOf) })),
      e.Effect.mapError(() => notChosen("there is no terminal to ask")),
    );
    const maybePackage = e.Option.flatMap(maybeChosen, (kind) => e.Array.findFirst(packages, (cached) => kindOf(cached) === kind));
    if (e.Option.isNone(maybePackage)) return yield* notChosen("none was chosen");
    return maybePackage.value.name;
  });

/** Says, before any of it is downloaded or run, that a package is not one Jive publishes: its code and its template both run here. */
const otherPublisherNotice = ({ name, version, publisher }: { readonly name: string; readonly version: string; readonly publisher: string }) =>
  e.Effect.logWarning(`${name} ${version} was published by npm account ${publisher}, not by Jive's; its code and its template run on this machine now`);

/**
 * What `jive create` makes a package from: the abstract, the inputs it asks for, and its create code, whose hook runs
 * once the template is written. A workspace build is loaded here, its options computed now, since no release of it
 * exists. A published abstract's inputs and options come from jive-daemon's create cache, at the version the cache
 * holds, and its code is loaded here only for its hook; when the daemon can't be asked, it is loaded here whole.
 */
const createSource = ({ abstractName, workspaceRoot }: { readonly abstractName: string; readonly workspaceRoot: string }) =>
  e.Effect.gen(function* () {
    const cannotCreate = (reason: string) => new BadPreconditionsError({ cause: `Cannot create a package from ${abstractName}: ${reason}`, fix: "" });
    const abstracts = yield* modules.abstracts;
    const createCode = yield* modules.abstractCreateCode;
    const loadCreateCode = (abstract: Abstract) =>
      e.pipe(
        e.Effect.gen(() => createCode.load(abstract)),
        e.Effect.mapError(({ reason }) => cannotCreate(reason)),
      );
    const loadedHere = (abstract: Abstract) =>
      e.Effect.gen(function* () {
        const maybeCreateCode = yield* loadCreateCode(abstract);
        const askedInputs = yield* e.pipe(
          createInputs({ replacements: abstract.replacements, declared: e.Option.isSome(maybeCreateCode) ? maybeCreateCode.value.inputs : {} }),
          e.Result.mapError((reason) => cannotCreate(`its create code names inputs jive can't ask for: ${reason}`)),
          e.Effect.fromResult,
        );
        return { abstract, askedInputs, maybeCreateCode, optionsFromCache: false };
      });
    const published = (maybeVersion: e.Option.Option<string>) =>
      e.pipe(
        e.Effect.gen(() => abstracts.getPublished({ name: abstractName, maybeVersion })),
        e.Effect.mapError(({ reason }) => cannotCreate(reason)),
      );

    const maybeBuild = yield* e.pipe(
      e.Effect.gen(() => abstracts.getWorkspaceBuild({ name: abstractName, workspaceRoot })),
      e.Effect.mapError(({ reason }) => cannotCreate(reason)),
    );
    if (e.Option.isSome(maybeBuild)) return yield* loadedHere(maybeBuild.value);

    const cache = yield* modules.createCache;
    const fromCache = yield* e.Effect.result(e.Effect.gen(() => cache.getPackage({ name: abstractName })));
    if (e.Result.isFailure(fromCache)) {
      if (fromCache.failure._tag === "PackageNotCreatable") {
        const known = yield* e.Effect.result(e.Effect.gen(() => cache.listPackages()));
        const usable = e.Result.isSuccess(known) && known.success.length > 0 ? `; jive create can use ${known.success.map(({ name }) => name).join(", ")}` : "";
        return yield* cannotCreate(`${fromCache.failure.reason}${usable}`);
      }
      yield* e.Effect.logWarning(`Not using jive-daemon's create cache: ${fromCache.failure.reason}. Loading ${abstractName} from npm here instead`);
      // With no daemon to say who published it, npm is asked here, before the package is downloaded.
      const release = yield* e.Effect.mapError(
        e.Effect.gen(() => abstracts.release({ name: abstractName, maybeVersion: e.Option.none() })),
        ({ reason }) => cannotCreate(reason),
      );
      const maybeJives = yield* e.Effect.mapError(
        e.Effect.gen(() => abstracts.jivesPublisher()),
        ({ reason }) => cannotCreate(reason),
      );
      const maybeOther = otherPublisher({ release, jives: maybeJives });
      if (e.Option.isSome(maybeOther)) yield* otherPublisherNotice({ name: abstractName, version: release.version, publisher: maybeOther.value });
      return yield* loadedHere(yield* published(e.Option.some(release.version)));
    }
    const cached = fromCache.success;
    if (e.Option.isSome(cached.otherPublisher)) {
      yield* otherPublisherNotice({ name: cached.name, version: cached.version, publisher: cached.otherPublisher.value });
      return yield* loadedHere(yield* published(e.Option.some(cached.version)));
    }
    const abstract = yield* published(e.Option.some(cached.version));
    return {
      abstract,
      askedInputs: cached.inputs.map(({ name, input }) => ({
        name,
        input:
          input._tag === "FreeText"
            ? CreateInput.FreeText()
            : CreateInput.Choice({
                *options() {
                  return input.options;
                },
              }),
      })),
      maybeCreateCode: cached.hasCreateCode ? yield* loadCreateCode(abstract) : e.Option.none<AbstractCreate>(),
      optionsFromCache: true,
    };
  });

/**
 * A choice input's value: its `--<input>` flag, when given, checked against the options the abstract offers, or else
 * the option the person picks from them.
 */
const chooseInput = ({
  abstractName,
  inputName,
  options,
  maybeFlag,
}: {
  readonly abstractName: string;
  readonly inputName: string;
  readonly options: () => e.Effect.fn.Return<ReadonlyArray<string>, string>;
  readonly maybeFlag: e.Option.Option<string>;
}) =>
  e.Effect.gen(function* () {
    const brokenCreateCode = (reason: string) =>
      new BadPreconditionsError({ cause: `Cannot create a package from ${abstractName}: its create code ${reason}`, fix: "" });
    const computed = yield* e.pipe(
      e.Effect.gen(() => options()),
      e.Effect.mapError((reason) => brokenCreateCode(`could not list the options for ${inputName}: ${reason}`)),
    );
    const offered = yield* e.pipe(checkChoiceOptions({ inputName, options: computed }), e.Result.mapError(brokenCreateCode), e.Effect.fromResult);
    if (e.Option.isSome(maybeFlag)) return yield* fromResult(checkChoiceValue({ options: offered, value: maybeFlag.value }), `--${inputName}`);
    const notChosen = (why: string) => new BadArgumentError({ argument: `--${inputName}`, reason: `not given, and ${why}; give one of ${offered.join(", ")}` });
    const prompt = yield* modules.prompt;
    const maybeChosen = yield* e.pipe(
      e.Effect.gen(() => prompt.choose({ question: `${inputName}:`, options: offered })),
      e.Effect.mapError(() => notChosen("there is no terminal to ask")),
    );
    if (e.Option.isNone(maybeChosen)) return yield* notChosen("no option was chosen");
    return maybeChosen.value;
  });

/** A workspace root whose own git config sets no `user.name` and `user.email`: `jive init` in a terminal asks for them. */
const noWorkspaceGitIdentity = ({ root, reason }: { readonly root: string; readonly reason: string }) =>
  new BadPreconditionsError({
    cause: `${root} has no git identity: its own git config sets no user.name and user.email${reason}`,
    fix: `Run \`${TOOL_NAME} init\` in ${root} in a terminal: it asks for the name and email this workspace's commits carry`,
  });

/**
 * The workspace's git identity, from its root repository's own git config (`jive load` copies it into each repo it
 * adds). A workspace has one; a second persona is a second workspace.
 */
function workspaceGitIdentity() {
  return e.Effect.gen(function* () {
    const { workspaceRoot } = yield* e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.toolState).assertInWorkspace();
      }),
      e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
    );
    const maybeIdentity = yield* (yield* modules.git).localIdentity(workspaceRoot);
    if (e.Option.isNone(maybeIdentity)) return yield* noWorkspaceGitIdentity({ root: workspaceRoot, reason: "" });
    return maybeIdentity.value;
  });
}

/**
 * `root`'s git identity for `jive init`: the one its own git config sets, or else a name and email asked for on the
 * terminal, which init then writes into every repository it configures, the root first.
 */
function workspaceGitIdentityOrAsk(root: string) {
  return e.Effect.gen(function* () {
    const maybeIdentity = yield* (yield* modules.git).localIdentity(root);
    if (e.Option.isSome(maybeIdentity)) {
      yield* e.Effect.log(`Using the workspace's git identity, ${maybeIdentity.value.name} <${maybeIdentity.value.email}>, from ${root}'s git config`);
      return maybeIdentity.value;
    }
    const prompt = yield* modules.prompt;
    const noTerminal = () => noWorkspaceGitIdentity({ root, reason: ", and there is no terminal to ask for one" });
    yield* e.Effect.log(`${root} has no git identity yet; the name and email you give are what this workspace's commits carry`);
    const name = yield* e.pipe(
      e.Effect.gen(() => prompt.ask("Name:")),
      e.Effect.mapError(noTerminal),
    );
    const email = yield* e.pipe(
      e.Effect.gen(() => prompt.ask("Email:")),
      e.Effect.mapError(noTerminal),
    );
    return yield* fromResult(parseGitIdentity({ name, email }), "git identity");
  });
}

/**
 * `jive init` in `directory`: sets up the nearest git repository from there up, or makes `directory` a new one on
 * main when it is in none. An explicit init prefers the signed-in account's complete Git identity. Otherwise it
 * uses the identity supplied by load, the root's own identity, or the terminal. It writes local Git config and
 * checks out submodules; the only working-tree files it changes
 * are the .gitmodules already there, whose GitHub URLs it moves to https (Alex, 2026-11-25: "init only if .gitmodules
 * already exists").
 */
function initialize({
  directory,
  maybeGitIdentity,
  useAccountGitIdentity,
}: {
  readonly directory: string;
  readonly maybeGitIdentity: e.Option.Option<GitIdentity>;
  readonly useAccountGitIdentity: boolean;
}) {
  return e.Effect.gen(function* () {
    const git = yield* modules.git;
    const maybeRoot = yield* (yield* modules.toolState).findWorkspaceRoot(directory);
    const root = e.Option.isSome(maybeRoot) ? maybeRoot.value : directory;
    const accountKeys = yield* modules.accountKey;
    const maybeProfile = useAccountGitIdentity ? e.Option.some(yield* e.Effect.result(e.Effect.gen(() => accountKeys.forWorkspace()))) : e.Option.none();
    const maybeProfileIdentity = e.pipe(
      maybeProfile,
      e.Option.flatMap(e.Result.getSuccess),
      e.Option.flatMap((profile) => profile.maybeGitIdentity),
    );
    const maybeSelectedIdentity = e.Option.orElse(maybeProfileIdentity, () => maybeGitIdentity);
    const gitIdentity = e.Option.isSome(maybeSelectedIdentity) ? maybeSelectedIdentity.value : yield* workspaceGitIdentityOrAsk(root);
    const key = e.Option.isSome(maybeProfile)
      ? (yield* e.pipe(e.Effect.fromResult(maybeProfile.value), e.Effect.mapError(accountKeyError))).key
      : yield* accountKey();
    if (e.Option.isNone(maybeRoot)) {
      yield* git.createRepository(directory);
      yield* e.Effect.log(`Made ${directory} a git repository on branch main`);
    }
    yield* e.Effect.log(`Setting up the workspace at ${root}`);
    const scope = { includeUnconfiguredNested: e.Option.isNone(maybeProfileIdentity) };
    const { rewritten, checkedOut } = yield* git.checkOutSubmodulesOverHttps(root, scope);
    const repositories = yield* git.repositoriesUnder(root, scope);
    for (const repository of repositories) {
      yield* git.configureRepository({ repository, settings: { accountKey: key, gitIdentity } });
    }
    const identityDescription = e.Option.isSome(maybeProfileIdentity)
      ? "the Git identity from your Jive Account Profile"
      : `${gitIdentity.name} <${gitIdentity.email}>`;
    yield* e.Effect.log(
      `${rewritten} submodule URL${rewritten === 1 ? "" : "s"} moved to https; ${checkedOut} submodule${checkedOut === 1 ? "" : "s"} checked out; ${repositories.length} repositor${repositories.length === 1 ? "y commits" : "ies commit"} as ${identityDescription}, sign${repositories.length === 1 ? "s" : ""} with your Jive account key and fetch and push over SSH through jive's agent`,
    );
    yield* logLinks({ workspaceRoot: root, links: yield* (yield* modules.bun).linkWorkspace({ repositories, scope: LinkScope.Workspace() }) });
  });
}

function accountKeyError(error: Parameters<typeof accountKeyFailure>[0]) {
  return new BadPreconditionsError({
    cause: accountKeyFailure(error),
    fix: `Run \`${TOOL_NAME} login\`, then this again`,
  });
}

/** The account's key, signing in to Jive first when there is no session. */
function accountKey() {
  return e.Effect.gen(function* () {
    const accountKeys = yield* modules.accountKey;
    return yield* e.pipe(
      e.Effect.gen(() => accountKeys.ensure()),
      e.Effect.mapError(accountKeyError),
    );
  });
}

/**
 * Runs a command on this terminal, its input and output being the person's own, and passes its exit code on as
 * jive's. The command shows its own errors, so a nonzero exit adds nothing to them.
 */
function runInThisTerminal({ command, args, cwd }: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string }) {
  return e.Effect.gen(function* () {
    const osPlatform = yield* OSPlatform;
    if (e.Option.isNone(yield* osPlatform.findExecutable(command))) {
      return yield* BadPreconditionsError.commandNotFound(command);
    }
    const { exitCode } = yield* e.pipe(
      e.Effect.gen(() =>
        osPlatform.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command,
          args,
          maybeCwd: e.Option.some(cwd),
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
      e.Effect.mapError((message) => BadPreconditionsError.fromInternalError(`Failed to run ${command}`, message)),
    );
    if (exitCode !== 0) {
      return yield* new Cli.CliError({ message: `${command} exited with code ${exitCode}`, exitCode });
    }
  });
}

/** The workspace's root and every repository in it: its submodules at any depth and the clones git doesn't track. */
function workspaceRepositories() {
  return e.Effect.gen(function* () {
    const { workspaceRoot } = yield* e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.toolState).assertInWorkspace();
      }),
      e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
    );
    return { workspaceRoot, repositories: yield* (yield* modules.git).repositoriesUnder(workspaceRoot, { includeUnconfiguredNested: true }) };
  });
}

/** A package.json's version as a line shows it: nothing when it states none. */
const shownVersion = (maybeVersion: e.Option.Option<string>): string => e.Option.getOrElse(maybeVersion, () => "");

/** One line per link made or not made, then a count, so a person sees which packages run their checkout. */
function logLinks({ workspaceRoot, links }: { readonly workspaceRoot: string; readonly links: ReadonlyArray<WorkspaceLink> }) {
  return e.Effect.gen(function* () {
    const rebuild = `run \`bun run jive:cicd:build\` in it, then \`${TOOL_NAME} init\``;
    for (const link of links) {
      const checkoutVersion = shownVersion(link.maybeCheckoutVersion);
      const into = `${link.dependency} into ${link.dependent}`;
      yield* e.Effect.log(
        e.pipe(
          link.result,
          LinkResult.$match({
            Linked: ({ target }) =>
              `Linked ${into}: ${path.relative(workspaceRoot, target)} (${checkoutVersion}${link.specifierSatisfied ? "" : `, which ${link.dependent}'s pin ${link.specifier} doesn't allow; its CI installs the pin`})`,
            LocalSpecifier: () => `Left ${into}: it asks for ${link.specifier} itself`,
            NotInstalled: () => `Left ${into}: bun install hasn't installed it there`,
            NotBuilt: () => `Left ${into}: ${link.dependency} has no build; ${rebuild}`,
            StaleBuild: ({ maybeBuiltVersion }) =>
              `Left ${into}: ${link.dependency}'s build is ${shownVersion(maybeBuiltVersion)} and its checkout ${checkoutVersion}; ${rebuild}`,
            SameName: ({ directories }) =>
              `Left ${into}: ${directories.map((directory) => path.relative(workspaceRoot, directory)).join(" and ")} are both ${link.dependency}`,
          }),
        ),
      );
    }
    const linked = links.filter((link) => link.result._tag === "Linked").length;
    yield* e.Effect.log(`${linked} workspace link${linked === 1 ? "" : "s"} in place; ${links.length - linked} left as installed`);
  });
}
