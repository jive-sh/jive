import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { Cli, OSPlatform, SPAWN_PROCESS_DEFAULTS, daemonStatuses, repairDaemonRecords, upgrade } from "jive-abstract-library";
import { CreateInput, JiveAccount, createInputs, renderTemplate, type AbstractCreate, type TemplateFile } from "jive-abstract-abstraction";
import { completeCreate, createOperation, repositoryUsage } from "@/create-repository-words";
import { loadCreatedPackage } from "@/create-repository";
import { creationMarker } from "@/modules/git/first-commit";
import type { FirstCommitSelection } from "@/modules/first-commit/interface";
import { userLogout, userWhoami } from "@/user-commands";
import { orgInitCommand } from "@/org-init-command";
import { twoFactorCommands } from "@/two-factor-commands";
import { completeAssignments, completionSnapshot, safeWords } from "@/completion-words";
import { completeWorkflowWords, parseWorkflowWords, workflowDescription, type WorkflowSpelling } from "@/workflow-words";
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
  isAbstractName,
  newPackageName,
  pinAbstractDependency,
} from "@/modules/abstracts/new-package";
import { LinkResult, LinkScope, type WorkspaceLink } from "@/modules/bun/interface";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import { parseRepositoryName, type GitHubRepositoryName } from "@/modules/github/repository-name";
import { completeConnectWords, completeDisconnectWords, completeOnWords } from "@/modules/org-connectors/completion";
import { actionLabel, resolveRequestedResources } from "@/modules/org-connectors/cli-names";
import type { IOrgConnectors, OrgConnectorFailed } from "@/modules/org-connectors/interface";
import { DiscoveredCatalog, discoveredConnectOptionsOf, type ConnectOption } from "@/modules/jive-server/organization-connectors";
import {
  buildOnPayload,
  CONNECT_INPUT_MAX_LENGTH,
  findDiscoveredConnector,
  flagLabel,
  formatConnectorList,
  formatDeviceStepInstruction,
  isExplicitConnectionSpecifier,
  parseConnectArgs,
  parseDisconnectArgs,
  parseOnRawArgs,
  renderConnectInstructionsForDisplay,
  resolveActionSchema,
  resolveDisconnectTarget,
  validateConnectInputs,
  type ResolvedFlagOccurrence,
} from "@/modules/org-connectors/schema-args";
import type { OrganizationRepositoryRequest } from "@/modules/organizations/repository";
import { LoadOutcome, type LoadedSubmodule } from "@/modules/git/interface";
import { organizationKeyFailure, type OrganizationSshKey } from "@/modules/organization-key/interface";
import { jiveServerFailure } from "@/modules/jive-server/interface";
import { isCiContext } from "@/modules/session/ci-context";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { runSsh } from "@/modules/ssh-wrappers/ssh";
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

function* requirePersonalWorkspace(command: string) {
  if (yield* isCiContext(yield* OSPlatform, yield* modules.session)) {
    return yield* new BadPreconditionsError({
      cause: `\`jive ${command}\` configures Git for a person and cannot run in a CI job`,
      fix: "Run this command outside CI in your own workspace",
    });
  }
}

const loadCommand = (command: ReadonlyArray<string>) =>
  Cli.choose({
    description: `Load a package or repository into this workspace

${TOOL_NAME} ${command.join(" ")} <org> <repo>

Jive asks your signed-in organizations which one declares the GitHub owner.

In a Git repository, Jive adds <org>/<repo> as a submodule under
packages/<package-name>, installs it and links it to the workspace.
Outside a repository, Jive clones it into ./<repo>.
In both cases, Jive runs ${TOOL_NAME} init in the loaded repository.`,
    *choices() {
      return yield* (yield* modules.git).localOrgs();
    },
    // The repo is a word of the command, not a choice: listing an org's repos needs a GitHub sign-in, which jive doesn't have.
    next: (org) =>
      Cli.command({
        description: `add the GitHub repo <repo> of ${org}: \`${TOOL_NAME} ${command.join(" ")} ${org} <repo>\``,
        flags: {},
        *run({ args }) {
          const maybeRepo = e.Option.filter(e.Array.head(args), () => args.length === 1);
          if (e.Option.isNone(maybeRepo)) {
            const github = yield* modules.github;
            const orgAnswer = yield* e.Effect.result(e.Effect.gen(() => github.accountExists(org)));
            // GitHub not answering leaves it unknown, so only its definite "no such account" is said.
            const githubHasNoSuchOrg = e.Result.isSuccess(orgAnswer) && !orgAnswer.success;
            return yield* new UsageError({ command, problems: githubHasNoSuchOrg ? [`No access to an org named ${org}`] : [] });
          }
          yield* requirePersonalWorkspace(command.join(" "));
          const repo = maybeRepo.value;
          const chosenRepo = new RepoIdentifier(org, repo);
          const resolveKey = yield* workspaceKeys();
          const { organization } = yield* resolveKey(org);
          const currentDirectory = yield* (yield* OSPlatform).getCurrentDirectory();
          if (e.Option.isNone(yield* (yield* modules.toolState).findWorkspaceRoot(currentDirectory))) {
            const destination = path.join(currentDirectory, repo);
            // The echoed `git clone` shows where it goes.
            yield* (yield* modules.git).clone({ repo: chosenRepo, directory: destination }, organization);
            return yield* initialize({ directory: destination, maybeGitIdentity: e.Option.none(), resolveKey, fromProfile: false });
          }
          // The identity and the sign-in come before anything is written, so either failing leaves the workspace as it was.
          const gitIdentity = yield* workspaceGitIdentity();
          const submodule = yield* (yield* modules.git).loadAsSubmodule(chosenRepo, organization, e.Option.none());
          yield* finishPackageLoad({ repo: chosenRepo, submodule, gitIdentity, resolveKey });
        },
      }),
  });

function finishPackageLoad(input: {
  readonly repo: RepoIdentifier;
  readonly submodule: LoadedSubmodule;
  readonly gitIdentity: GitIdentity;
  readonly resolveKey: ResolveKey;
}) {
  return e.Effect.gen(function* () {
    const {
      repo: { org, repo },
      submodule: { packageName, location, outcome },
      gitIdentity,
      resolveKey,
    } = input;
    const git = yield* modules.git;
    yield* e.Effect.log(
      e.pipe(
        outcome,
        LoadOutcome.$match({
          Cloned: () => `Cloned ${org}/${repo} and staged it as a submodule`,
          Adopted: () => `Added ${org}/${repo} as a submodule and kept the local files at ${location.relativePath}`,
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
    yield* bun.install({ directory: location.absolutePath, packageName, workspaceRoot, repositories });
    yield* logLinks({
      workspaceRoot,
      links: yield* bun.linkWorkspace({ repositories, scope: LinkScope.Touching({ directory: location.absolutePath }) }),
    });
    yield* initialize({ directory: location.absolutePath, maybeGitIdentity: e.Option.some(gitIdentity), resolveKey, fromProfile: false });
  });
}

const packageCommands = (canonical: boolean) => ({
  create: Cli.passThroughCommand({
    description: `Create a package from an abstraction

${TOOL_NAME} pkg create [<kind>] [--repository <owner>/<name>] [--<input> <value> ...]
${canonical ? `\n${repositoryUsage}\n` : ""}
Run ${TOOL_NAME} pkg create to browse abstractions on npm and answer the prompts.
For example, ${TOOL_NAME} pkg create library uses jive-abstract-library and
${TOOL_NAME} pkg create agentic workflow uses jive-abstract-agentic-workflow.
Jive puts the new package in packages/<package-name>.`,
    maybeComplete: e.Option.some(function* (words) {
      const { index } = yield* completionSnapshot({});
      const packages = index.packages.filter((pkg) => pkg.kind === "abstraction").filter((pkg) => isAbstractName(pkg.name));
      const ordinary = ({ typed, current }: Cli.PassThroughWords) => {
        const position = createPosition({ typed, current });
        if (position._tag === "Kind") return nextKindWords({ packages, kindWords: position.kindWords });
        const name = `${ABSTRACT_NAME_PREFIX}${position.kindWords.join("-")}`;
        return e.Option.match(
          e.Array.findFirst(packages, (pkg) => pkg.name === name),
          { onNone: () => [], onSome: (cached) => inputCandidates({ cached, flagWords: position.flagWords, current }) },
        );
      };
      return completeAssignments(words, (input) => (canonical ? completeCreate(input, ordinary) : ordinary(input)));
    }),
    *run({ args }) {
      // Scoped so what loading the create code unpacked stays until its hook has run.
      yield* e.Effect.scoped(
        e.Effect.gen(function* () {
          const operation = yield* fromResult(createOperation({ args, canonical }), "arguments");
          if (operation._tag === "Retry" || e.Option.isSome(operation.maybeDestination)) yield* requirePersonalWorkspace("pkg create");
          const workspace = e.pipe(
            e.Effect.gen(function* () {
              return yield* (yield* modules.toolState).assertInWorkspace();
            }),
            e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
          );
          const setup = (selection: FirstCommitSelection, gitIdentity: GitIdentity, workspaceRoot: string, maybeGeneration: e.Option.Option<string>) =>
            e.Effect.gen(function* () {
              const submodule = yield* loadCreatedPackage({ workspaceRoot, selection, maybeGeneration });
              const { repo } = selection;
              const resume = () =>
                e.Effect.logWarning(
                  `The repository is already attached. To finish installation and linking, run ${TOOL_NAME} pkg load ${repo.org} ${repo.repo}`,
                );
              yield* e.pipe(
                finishPackageLoad({ repo, submodule, gitIdentity, resolveKey: yield* workspaceKeys() }),
                e.Effect.tapError(resume),
                e.Effect.onInterrupt(resume),
              );
            });
          if (operation._tag === "Retry") {
            const { workspaceRoot } = yield* workspace;
            return yield* setup(operation.selection, yield* workspaceGitIdentity(), workspaceRoot, e.Option.none());
          }
          const { kindWords, flags } = operation.inputs;
          const abstractName = kindWords.length > 0 ? yield* fromResult(abstractNameForKind(kindWords), "kind") : yield* chooseKind();
          const { workspaceRoot } = yield* workspace;
          const maybeSetup = yield* e.Effect.transposeOption(
            e.Option.map(operation.maybeDestination, (destination) => e.Effect.map(workspaceGitIdentity(), (gitIdentity) => ({ destination, gitIdentity }))),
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
          const maybeGivenRepository = e.Option.isSome(maybeSetup)
            ? e.Option.some({ owner: maybeSetup.value.destination.repo.org, name: maybeSetup.value.destination.repo.repo })
            : yield* e.Effect.transposeOption(e.Option.map(e.Record.get(flags, REPOSITORY_INPUT), repositoryArgument));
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
          const generation = yield* writeNewPackage(workspaceRoot, relativeDestination, files, e.Option.isSome(maybeSetup));
          // Hooks can fail after creating external resources. Keep the repository choice with the rendered folder even then.
          const repo = e.Option.isSome(maybeSetup) ? maybeSetup.value.destination.repo : new RepoIdentifier(repository.owner, repository.name);
          yield* (yield* modules.git).recordCreatedPackage({ workspaceRoot, packageName, repo, generation });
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
                  if (e.Option.isSome(maybeSetup) && organization.hosting === "managed") {
                    return yield* e.Effect.fail("Use organization setup to choose the infrastructure repository.");
                  }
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
                      onNone: () => {
                        if (e.Option.isSome(maybeSetup)) return `Keep ${relativeDestination} and check the hook's work. Repository setup has not started.`;
                        return isOrganization
                          ? `The rendered package is at ${relativeDestination}. Check https://jive.sh/organizations before retrying creation.`
                          : `${relativeDestination} holds the rendered template and whatever the hook wrote before it failed; remove it before creating the package again`;
                      },
                    }),
                  }),
              ),
            );
          }
          const created = `Created ${packageName} at ${relativeDestination} (${files.length} file${files.length === 1 ? "" : "s"}).`;
          if (e.Option.isSome(maybeSetup)) {
            yield* e.Effect.log(created);
            return yield* setup({ ...maybeSetup.value.destination, packageName }, maybeSetup.value.gitIdentity, workspaceRoot, e.Option.some(generation));
          }
          const loadHint = `Run \`${TOOL_NAME} pkg load ${repository.owner} ${repository.name}\` to add the repository to this workspace.`;
          if (e.Option.isSome(maybeManagedOrganization)) {
            yield* e.Effect.log(`${created}\n${loadHint}`);
            return yield* finishOrganizationRepository({ name: maybeManagedOrganization.value, repository, relativeDestination });
          }
          yield* e.Effect.log(`${created}\nCreate the GitHub repository ${repository.owner}/${repository.name}.\n${loadHint}`);
        }),
      );
    },
  }),

  unload: workspaceOrgChoice(
    "Remove a repository from this workspace",
    loadedRepoChoice("a repo loaded in this workspace", (repo) =>
      Cli.command({
        description: `Remove ${repo.packageName()} from this workspace`,
        flags: {},
        *run({ args }) {
          if (args.length > 0) return yield* new BadArgumentError({ argument: "repository", reason: "give only the owner and repository name" });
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
    "Run a command in a loaded repository",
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
});

const accountCommands = {
  login: Cli.command({
    description: "Sign in with a passkey or a GitHub Actions job",
    flags: {
      ci: Cli.flag.boolean({ description: "Start an organization session for this GitHub Actions job" }),
      cicd: Cli.flag.boolean({ description: "Sign in to the legacy provisioning pipeline" }),
    },
    *run({ flags, args }) {
      if (args.length > 0 || (flags.ci && flags.cicd)) {
        return yield* new UsageError({ command: ["user", "login"], problems: ["Use jive user login, jive login --ci or jive user login --cicd separately"] });
      }
      const sessions = yield* modules.session;
      if (flags.ci) {
        const job = yield* e.pipe(
          e.Effect.gen(() => sessions.signInCiJob()),
          e.Effect.mapError(
            ({ reason }) => new BadPreconditionsError({ cause: reason, fix: "Check the job's organization and OIDC settings, then run it again" }),
          ),
        );
        return yield* e.Effect.log(`Signed in to ${job.organization} for this job until ${new Date(job.expiresAt).toISOString()}`);
      }
      const session = yield* e.pipe(
        e.Effect.gen(() => (flags.cicd ? sessions.signInAsPipeline() : sessions.signIn())),
        e.Effect.mapError(
          ({ reason }) =>
            new BadPreconditionsError({
              cause: `Sign-in did not finish: ${reason}`,
              fix: flags.cicd ? "Fix what the reason names, then run the job again" : `Run \`${TOOL_NAME} user login\` again`,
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
    },
  }),

  whoami: userWhoami,
};

const rootCommands = {
  init: Cli.command({
    description: `Initialize a Jive repo here (Git and submodules)

Jive matches each repository's GitHub owner to the organization that
declares it on a signed-in Jive server.
Jive configures Git and submodules in the current repository.
It uses the nearest Git repository or creates one on main.
It reads your Git identity from your account profile or local Git config
and prompts you if needed. It configures signing and SSH, checks out
missing submodules, normalizes .gitmodules URLs and links packages.`,
    flags: {},
    *run({ args }) {
      if (args.length > 0) return yield* new BadArgumentError({ argument: "init", reason: "Use jive init" });
      yield* requirePersonalWorkspace("init");
      const directory = yield* (yield* OSPlatform).getCurrentDirectory();
      const maybeGitIdentity = yield* (yield* modules.organizationKey).workspaceIdentity();
      yield* initialize({ directory, maybeGitIdentity, resolveKey: yield* workspaceKeys(), fromProfile: e.Option.isSome(maybeGitIdentity) });
    },
  }),

  daemons: Cli.command({
    description: `List Jive-based daemons registered on this machine

Jive repairs broken registrations and prunes stale logs before listing
the daemons and their executable paths.`,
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
    description: `Update Jive to the latest version

Jive uses the package manager that installed it.`,
    flags: {},
    *run() {
      yield* e.pipe(
        upgrade({ packageName: PACKAGE_NAME, maybeCommandPath: e.Option.none() }),
        e.Effect.mapError((reason) => BadPreconditionsError.fromInternalError(`Could not upgrade ${PACKAGE_NAME}`, reason)),
      );
    },
  }),

  org: Cli.choose({
    description: `Manage your organizations

${TOOL_NAME} org init [--connector <system>] [--repo <owner>/<name>] [--name <org-name>] [--hosting <managed|self-hosted>] [--self-hosted-url <url>] [--admin-key <key>]
${TOOL_NAME} org <organization> connectors
${TOOL_NAME} org <organization> connect <connector> [<id>]
${TOOL_NAME} org <organization> disconnect <connector>[.<id>]
${TOOL_NAME} org <organization> on <provider>.<resource> <action>
${TOOL_NAME} org <organization> ssh [options] <destination> [command...]
${TOOL_NAME} org <organization> two-factor list
${TOOL_NAME} org <organization> two-factor deny <challenge-id>
${TOOL_NAME} org <organization> workflows [<workflow> [--input <field>[=<choice>]]]`,
    *choices() {
      // The CLI also asks for choices to explain invalid input. Only shell completion needs a daemon read.
      const args = yield* (yield* e.Stdio.Stdio).args;
      if (!e.Option.contains(e.Array.head(args), "--compgen")) return ["init"];
      const { organizations } = yield* completionSnapshot({});
      return ["init", ...organizations.filter((organization) => organization !== "init")];
    },
    next: (organization) => (organization === "init" ? orgInitCommand : organizationCommands(organization)),
  }),
};

function organizationCommands(organization: string) {
  const connectors = Cli.command({
    description: "List installed connectors and connected accounts",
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
  });
  const commands = {
    connectors,
    "two-factor": twoFactorCommands(organization),
    workflows: workflowCommand(organization, "workflows"),
    ssh: Cli.passThroughCommand({
      description: `Connect over SSH with the organization's key

${TOOL_NAME} org ${organization} ssh user@host

Jive selects the organization's key and signing agent and ignores
~/.ssh/config and /etc/ssh/ssh_config (-F none), so pass options like
-p or -J on the command line. Omit -i, -F, -o IdentityFile,
-o IdentityAgent, -o IdentitiesOnly, -o CertificateFile,
-o PKCS11Provider and -o SecurityKeyProvider.
Use -G to print the SSH configuration without connecting.`,
      maybeComplete: e.Option.none(),
      *run({ args }) {
        const exitCode = yield* e.pipe(
          e.Effect.gen(() => runSsh(organization, args)),
          e.Effect.provide(wrapperLogger(`${TOOL_NAME} org ${organization} ssh`)),
        );
        if (exitCode !== 0) return yield* new Cli.CliError({ message: `ssh exited with code ${exitCode}`, exitCode });
      },
    }),
    connect: Cli.passThroughCommand({
      description: `Connect an account to a connector

Connect an account for <connector> on ${organization} (installing the connector automatically if it is not installed yet): \`${TOOL_NAME} org ${organization} connect <connector> [<id>] [--method <id>] [--input <key=value>…] [--resource <provider>.<resource>…]\`

Use the resource names offered by Tab, for example --resource git-host.pull-request. Repeat --resource for different resources.`,
      maybeComplete: e.Option.some(function* (words) {
        const snapshot = yield* completionSnapshot({ organization });
        if (!snapshot.organizations.includes(organization)) return [];
        const { index } = snapshot;
        const maybeInstalled = e.Option.filter(e.Option.fromUndefinedOr(snapshot.catalog), (entry) => entry.organization === organization);
        return safeWords(
          completeAssignments(words, (normalized) =>
            completeConnectWords(e.Option.match(maybeInstalled, { onNone: () => normalized, onSome: (catalog) => ({ catalog, ...normalized }) }), index),
          ),
        );
      }),
      *run({ args }) {
        const parsed = yield* fromResult(parseConnectArgs(args), "arguments");
        const resolved = yield* resolveConnectMethodAndInputs({ organization, parsed });
        const initial = yield* orgConnectorCall((orgConnectors) => orgConnectors.connect({ organization, ...parsed, ...resolved }));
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
        yield* e.Effect.log(formatDeviceStepInstruction(initial.step, `finish connecting ${initial.ref}`));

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
      description: `Disconnect a connected account

Disconnect an active connector account on ${organization}: \`${TOOL_NAME} org ${organization} disconnect <connector>[.<id>]\``,
      maybeComplete: e.Option.some(function* ({ typed, current }) {
        const snapshot = yield* completionSnapshot({ organization });
        return e.Option.match(e.Option.fromUndefinedOr(snapshot.catalog), {
          onNone: () => [],
          onSome: (entry) => (entry.organization === organization ? safeWords(completeDisconnectWords({ catalog: entry, typed, current })) : []),
        });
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
      description: `Run a resource provider action

Invoke a resource provider action on ${organization} using live connector schemas: \`${TOOL_NAME} org ${organization} on <resource-provider>.<resource> <action> [--connector <connector>.<id>] [--workflow <workflow>] [--input - | --input @<path> | --<field> <value>…]\`

Use the names offered by Tab. For example,
  ${TOOL_NAME} org ${organization} on domain-host.record-set update --id <id> --ttl-seconds 300
  ${TOOL_NAME} org ${organization} on static-site-host.site published-files --id <id>

Keep the original field names in JSON. For workpool.task create, set spec.workflow with --input JSON or put workflow in --spec JSON.
The separate --workflow flag selects a workflow binding.`,
      maybeComplete: e.Option.some(function* (words) {
        const snapshot = yield* completionSnapshot({ organization });
        if (!snapshot.organizations.includes(organization)) return [];
        return e.Option.match(e.Option.fromUndefinedOr(snapshot.catalog), {
          onNone: () => [],
          onSome: (catalog) =>
            catalog.organization === organization ? safeWords(completeAssignments(words, (normalized) => completeOnWords({ catalog, ...normalized }))) : [],
        });
      }),
      *run({ args }) {
        const parsed = yield* fromResult(parseOnRawArgs(args), "arguments");
        const { catalog, callerKind } = yield* orgConnectorCall((orgConnectors) => orgConnectors.discoverForOn(organization));
        const resolvedSchema = yield* fromResult(
          resolveActionSchema({
            catalog,
            provider: parsed.provider,
            resource: parsed.resource,
            action: parsed.action,
            maybeConnector: parsed.maybeConnector,
            maybeWorkflow: parsed.maybeWorkflow,
            callerKind,
          }),
          actionLabel({ catalog, provider: parsed.provider, resource: parsed.resource, action: parsed.action }),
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
          const label = flagLabel(resolvedSchema.input, name);
          const text = maybeSource.value === "@-" ? yield* readStdinOnce(label) : yield* readFileText(maybeSource.value.slice(1), label);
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
            resource: resolvedSchema.resourceType.name,
            action: resolvedSchema.action,
            maybeConnector: parsed.maybeConnector,
            maybeWorkflow: parsed.maybeWorkflow,
            args: payload,
          }),
        );
        const stdio = yield* e.Stdio.Stdio;
        yield* e.Stream.run(e.Stream.make(`${e.Formatter.formatJson(result, { space: 2 })}\n`), stdio.stdout());
      },
    }),
  };
  return Cli.withAliases(commands, { connector: { list: connectors }, workflow: workflowCommand(organization, "workflow") });
}

const pkg = Cli.group("Create, load and manage workspace packages", {
  ...packageCommands(true),
  load: loadCommand(["pkg", "load"]),
});

const user = Cli.group("Sign in, sign out and show your account", {
  login: accountCommands.login,
  logout: userLogout,
  whoami: userWhoami,
});

export const jive = Cli.make(
  TOOL_NAME,
  Cli.withAliases({ ...rootCommands, pkg, user }, { load: loadCommand(["load"]), ...packageCommands(false), ...accountCommands }),
);

const decodeJson = e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(e.Schema.Unknown));

/**
 * Resolves the connection option (`--method`) and option-specific `--input` fields for `jive org <org> connect`:
 * discovers installed connector options, prompts interactively (or refuses clearly non-interactively) when multiple
 * options exist and `--method` is omitted, and validates or prompts for any required option inputs.
 */
function resolveConnectMethodAndInputs({
  organization,
  parsed,
}: {
  readonly organization: string;
  readonly parsed: e.Result.Result.Success<ReturnType<typeof parseConnectArgs>>;
}) {
  return e.Effect.gen(function* () {
    const { catalog, maybeIdentity } = yield* orgConnectorCall((orgConnectors) => orgConnectors.discoverForConnect(organization));
    const maybeConnector = findDiscoveredConnector(catalog, parsed.connector);
    const requested = yield* fromResult(resolveRequestedResources({ maybeConnector, requested: parsed.requested }), "--resource");
    if (e.Option.isNone(maybeConnector)) {
      return { maybeMethod: parsed.maybeMethod, inputs: parsed.inputs, requested };
    }
    const connector = maybeConnector.value;
    const options = discoveredConnectOptionsOf(connector);

    let maybeSelectedOption = e.Option.none<ConnectOption>();
    let maybeMethod = parsed.maybeMethod;

    if (options.length === 0) {
      if (e.Option.isSome(parsed.maybeMethod)) {
        return yield* new BadArgumentError({
          argument: "--method",
          reason: `connector "${connector.connector}" does not support connection option "${parsed.maybeMethod.value}"`,
        });
      }
    } else if (options.length === 1) {
      const maybeOnly = e.Array.head(options);
      if (e.Option.isSome(maybeOnly)) {
        const only = maybeOnly.value;
        if (e.Option.isSome(parsed.maybeMethod) && parsed.maybeMethod.value !== only.id) {
          return yield* new BadArgumentError({
            argument: "--method",
            reason: `connector "${connector.connector}" has no connection option "${parsed.maybeMethod.value}"; valid options: ${only.id}`,
          });
        }
        maybeSelectedOption = maybeOnly;
      }
    } else {
      const validIds = options.map((option) => option.id).join(", ");
      if (e.Option.isSome(parsed.maybeMethod)) {
        const chosenId = parsed.maybeMethod.value;
        const maybeMatched = e.Array.findFirst(options, (option) => option.id === chosenId);
        if (e.Option.isNone(maybeMatched)) {
          return yield* new BadArgumentError({
            argument: "--method",
            reason: `connector "${connector.connector}" has no connection option "${chosenId}"; valid options: ${validIds}`,
          });
        }
        maybeSelectedOption = maybeMatched;
      } else {
        const prompt = yield* modules.prompt;
        const interactive = yield* prompt.isInteractive();
        if (!interactive) {
          return yield* new BadArgumentError({
            argument: "--method",
            reason: `connector "${connector.connector}" has multiple connection options; pass --method <id> (valid options: ${validIds})`,
          });
        }
        const entries = options.map((option) => ({
          option,
          display: `${option.label} (${option.id}) — ${option.description}`,
        }));
        const maybePicked = yield* e.pipe(
          e.Effect.gen(() =>
            prompt.choose({
              question: `How would you like to connect ${connector.name}?`,
              options: entries.map((entry) => entry.display),
            }),
          ),
          e.Effect.mapError(
            () =>
              new BadArgumentError({
                argument: "--method",
                reason: `connector "${connector.connector}" has multiple connection options and there is no terminal to ask; pass --method <id> (valid options: ${validIds})`,
              }),
          ),
        );
        const maybeChosen = e.Option.flatMap(maybePicked, (picked) =>
          e.Option.map(
            e.Array.findFirst(entries, ({ option, display }) => display === picked || option.id === picked),
            ({ option }) => option,
          ),
        );
        if (e.Option.isNone(maybeChosen)) {
          return yield* new BadArgumentError({
            argument: "--method",
            reason: `no connection option was chosen; pass --method <id> (valid options: ${validIds})`,
          });
        }
        maybeSelectedOption = maybeChosen;
        maybeMethod = e.Option.some(maybeChosen.value.id);
      }
    }

    if (e.Option.isNone(maybeSelectedOption) || e.Option.isSome(parsed.maybeBlob)) {
      return { maybeMethod, inputs: parsed.inputs, requested };
    }

    const selectedOption = maybeSelectedOption.value;
    const isFlag = (maybeFlag: e.Option.Option<boolean>): boolean => e.Option.contains(maybeFlag, true);
    const nonBlankText = (maybeText: e.Option.Option<string>): e.Option.Option<string> =>
      e.Option.filter(
        e.Option.map(maybeText, (value) => value.trim()),
        (value) => value.length > 0,
      );
    const expandHome = (filePath: string) =>
      e.Effect.gen(function* () {
        if (filePath === "~" || filePath.startsWith("~/")) {
          const osPlatform = yield* OSPlatform;
          const homeDirectory = yield* osPlatform.getHomeDirectory();
          return filePath === "~" ? homeDirectory : path.join(homeDirectory, filePath.slice(2));
        }
        return filePath;
      });
    const readConnectInputFile = (rawPath: string, fieldName: string) =>
      e.Effect.gen(function* () {
        const fs = yield* e.FileSystem.FileSystem;
        const resolvedPath = yield* expandHome(rawPath.trim());
        return yield* e.pipe(
          fs.readFileString(resolvedPath),
          e.Effect.mapError(
            (error) => new BadArgumentError({ argument: "--input", reason: `could not read file for "${fieldName}" (${resolvedPath}): ${error.message}` }),
          ),
        );
      });

    const resolvedGivenInputs: Record<string, string> = { ...parsed.inputs };
    for (const field of selectedOption.inputs) {
      if (!isFlag(e.Option.fromUndefinedOr(field.file))) continue;
      const maybeRaw = e.Record.get(resolvedGivenInputs, field.name);
      if (e.Option.isSome(maybeRaw) && maybeRaw.value.startsWith("@") && maybeRaw.value.length > 1) {
        resolvedGivenInputs[field.name] = yield* readConnectInputFile(maybeRaw.value.slice(1), field.name);
      }
    }

    const validated = yield* fromResult(validateConnectInputs(selectedOption, resolvedGivenInputs), "--input");
    const collected: Record<string, string> = { ...validated.inputs };
    if (validated.missing.length === 0) {
      return { maybeMethod, inputs: collected, requested };
    }

    const prompt = yield* modules.prompt;
    const interactive = yield* prompt.isInteractive();
    if (!interactive) {
      const missingRequired = validated.missing.filter((field) => !isFlag(e.Option.fromUndefinedOr(field.optional)));
      if (missingRequired.length === 0) {
        return { maybeMethod, inputs: collected, requested };
      }
      const needed = missingRequired
        .map((field) => (field.input._tag === "Choice" ? `--input ${field.name}=<${field.input.options.join("|")}>` : `--input ${field.name}=<value>`))
        .join(", ");
      return yield* new BadArgumentError({
        argument: "--input",
        reason: `missing required input${missingRequired.length === 1 ? "" : "s"} for ${connector.connector}; pass ${needed}`,
      });
    }

    const maybeInstructions = nonBlankText(e.Option.fromUndefinedOr(selectedOption.instructions));
    if (e.Option.isSome(maybeInstructions)) {
      yield* e.Effect.log(
        renderConnectInstructionsForDisplay({
          instructions: maybeInstructions.value,
          mount: connector.mount,
          maybeDomain: e.Option.map(maybeIdentity, ({ domain }) => domain),
        }),
      );
    }

    for (const field of validated.missing) {
      const isOptional = isFlag(e.Option.fromUndefinedOr(field.optional));
      const isSecret = isFlag(e.Option.fromUndefinedOr(field.secret));
      const isFile = isFlag(e.Option.fromUndefinedOr(field.file));
      const fieldLabel = e.Option.getOrElse(nonBlankText(e.Option.fromUndefinedOr(field.label)), () => field.name);
      const optionalSuffix = isOptional ? " (optional, press Enter to skip)" : "";
      const question = `${connector.name} ${fieldLabel}${optionalSuffix}:`;
      const maybeDescription = nonBlankText(e.Option.fromUndefinedOr(field.description));
      if (e.Option.isSome(maybeDescription)) {
        yield* e.Effect.log(maybeDescription.value);
      }
      if (field.input._tag === "Choice") {
        const optionsList = field.input.options;
        const maybePicked = yield* e.pipe(
          e.Effect.gen(() => prompt.choose({ question, options: optionsList })),
          e.Effect.mapError(
            () =>
              new BadArgumentError({
                argument: "--input",
                reason: `missing required input "${field.name}" and there is no terminal to ask; pass --input ${field.name}=<${optionsList.join("|")}>`,
              }),
          ),
        );
        if (e.Option.isNone(maybePicked)) {
          if (isOptional) continue;
          return yield* new BadArgumentError({
            argument: "--input",
            reason: `no value was chosen for "${field.name}"; pass --input ${field.name}=<${optionsList.join("|")}>`,
          });
        }
        collected[field.name] = maybePicked.value;
      } else {
        const rawAnswer = yield* e.pipe(
          e.Effect.gen(() => (isSecret ? prompt.askSecret(question) : prompt.ask(question))),
          e.Effect.mapError(
            () =>
              new BadArgumentError({
                argument: "--input",
                reason: `missing required input "${field.name}" and there is no terminal to ask; pass --input ${field.name}=<value>`,
              }),
          ),
        );
        if (rawAnswer.trim().length === 0) {
          if (isOptional) continue;
          return yield* new BadArgumentError({ argument: "--input", reason: `${field.name} must not be empty` });
        }
        let value = rawAnswer;
        if (isFile) {
          if (rawAnswer.startsWith("@") && rawAnswer.length > 1) {
            value = yield* readConnectInputFile(rawAnswer.slice(1), field.name);
          } else if (!rawAnswer.includes("\n") && !rawAnswer.includes("-----BEGIN")) {
            const fs = yield* e.FileSystem.FileSystem;
            const candidatePath = yield* expandHome(rawAnswer.trim());
            const exists = yield* e.Effect.orElseSucceed(fs.exists(candidatePath), () => false);
            if (exists) {
              value = yield* readConnectInputFile(candidatePath, field.name);
            }
          }
        }
        if (value.trim().length === 0) {
          if (isOptional) continue;
          return yield* new BadArgumentError({ argument: "--input", reason: `${field.name} must not be empty` });
        }
        if (value.length > CONNECT_INPUT_MAX_LENGTH) {
          return yield* new BadArgumentError({
            argument: "--input",
            reason: `--input ${field.name} must be at most ${CONNECT_INPUT_MAX_LENGTH} characters`,
          });
        }
        collected[field.name] = value;
      }
    }
    return { maybeMethod, inputs: collected, requested };
  });
}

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

function workflowCommand(organization: string, spelling: WorkflowSpelling) {
  const input = "--input <field>[=<choice>]";
  const example = spelling === "workflows" ? `workflows [<workflow> [${input}]]` : `workflow list | workflow <workflow> get [${input}]`;
  return Cli.passThroughCommand({
    description: `List workflows and inspect their inputs

${TOOL_NAME} org ${organization} ${example}

The organization reports installed workflows. Give a name to inspect its
indexed inputs, including those of a public workflow before installation.
Use --input to inspect a field or check a choice without running anything.`,
    maybeComplete: e.Option.some(function* (words) {
      const snapshot = yield* completionSnapshot({ organization });
      if (!snapshot.organizations.includes(organization)) return [];
      return completeAssignments(words, ({ typed, current }) => completeWorkflowWords(spelling, typed, current, snapshot));
    }),
    *run({ args }) {
      const request = yield* fromResult(parseWorkflowWords(spelling, args), "arguments");
      const installed = yield* orgConnectorCall((orgConnectors) => orgConnectors.listWorkflows(organization));
      if (request._tag === "List") {
        const names = installed.map((entry) => entry.name).sort();
        return yield* e.Effect.log(names.length === 0 ? "No workflows installed" : names.join("\n"));
      }
      const { index } = yield* completionSnapshot({});
      yield* e.Effect.log(yield* fromResult(workflowDescription(request, installed, index), "workflow"));
    },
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

/** Claim the package folder exclusively. Inspect each parent before descending, including the scope of a scoped package. */
function* writeNewPackage(workspaceRoot: string, relativeDestination: string, files: ReadonlyArray<TemplateFile>, reserveRepository: boolean) {
  const fs = yield* e.FileSystem.FileSystem;
  const cannotWrite = () =>
    new BadPreconditionsError({
      cause: `Jive could not write ${relativeDestination} without replacing existing files`,
      fix: "Check the folder permissions and move any existing work aside before retrying",
    });
  const folder = (relative: string, mode: "shared" | "new") =>
    e.Effect.gen(function* () {
      const directory = path.join(workspaceRoot, relative);
      const found = yield* e.Effect.result(fs.lstat(directory));
      if (e.Result.isFailure(found)) {
        if (found.failure.reason._tag !== "NotFound") return yield* cannotWrite();
        return yield* e.Effect.mapError(fs.makeDirectory(directory), cannotWrite);
      }
      if (mode === "new") {
        return yield* new BadPreconditionsError({
          cause: `${relative} already exists`,
          fix: "Choose another package name or move the existing entry aside before retrying",
        });
      }
      if (found.success.type !== "Directory") {
        return yield* new BadPreconditionsError({
          cause: `Jive cannot create ${relativeDestination} because ${relative} is a link or a file`,
          fix: `Use a regular folder at ${relative} and try again`,
        });
      }
    });
  let parent = "";
  for (const part of relativeDestination.split("/").slice(0, -1)) {
    parent = path.posix.join(parent, part);
    yield* folder(parent, "shared");
  }
  yield* folder(relativeDestination, "new");
  const generation = crypto.randomUUID();
  if (reserveRepository) yield* folder(path.posix.join(relativeDestination, creationMarker(generation)), "new");
  for (const file of files) {
    let directory = relativeDestination;
    for (const part of file.path.split("/").slice(0, -1)) {
      directory = path.posix.join(directory, part);
      yield* folder(directory, "shared");
    }
    const target = path.join(workspaceRoot, relativeDestination, file.path);
    yield* e.Effect.mapError(fs.writeFileString(target, file.contents, { flag: "wx" }), cannotWrite);
  }
  return generation;
}

/** A `--repository <owner>/<name>` value for `jive create`. */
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
      new BadPreconditionsError({ cause: `Cannot list what ${TOOL_NAME} pkg create can use: ${reason}`, fix: "" });
    const packages = yield* e.pipe(
      e.Effect.gen(() => cache.listPackages()),
      e.Effect.mapError(cannotList),
    );
    if (packages.length === 0)
      return yield* cannotList({ reason: "Jive has no cached abstractions yet. Try again after the daemon refreshes or specify the package kind" });
    for (const item of packages) {
      const { name, version } = item;
      const details = yield* e.Option.match(e.Option.fromUndefinedOr(item.preview), {
        onSome: (inputs) => e.Effect.succeed({ name, version, inputs, hasCreateCode: false, otherPublisher: e.Option.none<string>() }),
        onNone: () =>
          e.pipe(
            e.Effect.gen(() => cache.getPackage({ name })),
            e.Effect.mapError(cannotList),
          ),
      });
      yield* e.Effect.log(listingLine(details));
    }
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
        const usable =
          e.Result.isSuccess(known) && known.success.length > 0 ? `; jive pkg create can use ${known.success.map(({ name }) => name).join(", ")}` : "";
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
  resolveKey,
  fromProfile,
}: {
  readonly directory: string;
  readonly maybeGitIdentity: e.Option.Option<GitIdentity>;
  readonly resolveKey: ResolveKey;
  readonly fromProfile: boolean;
}) {
  return e.Effect.gen(function* () {
    const git = yield* modules.git;
    const maybeRoot = yield* (yield* modules.toolState).findWorkspaceRoot(directory);
    const root = e.Option.isSome(maybeRoot) ? maybeRoot.value : directory;
    const gitIdentity = e.Option.isSome(maybeGitIdentity) ? maybeGitIdentity.value : yield* workspaceGitIdentityOrAsk(root);
    if (e.Option.isNone(maybeRoot)) {
      yield* git.createRepository(directory);
      yield* e.Effect.log(`Made ${directory} a git repository on branch main`);
    }
    yield* e.Effect.log(`Setting up the workspace at ${root}`);
    const scope = { includeUnconfiguredNested: !fromProfile };
    const keys = new Map<string, OrganizationSshKey>();
    function* prepare(repositories: ReadonlyArray<string>): EffectGen<void, BadPreconditionsError> {
      for (const repository of repositories) {
        const maybeOwner = yield* git.gitHostOrganization(repository);
        if (e.Option.isSome(maybeOwner)) keys.set(repository, yield* resolveKey(maybeOwner.value));
        else keys.delete(repository);
      }
    }
    // Resolve existing origins before touching .gitmodules. Each new checkout can reveal more origins.
    yield* prepare(yield* git.repositoriesUnder(root, scope));
    const { rewritten, checkedOut } = yield* git.checkOutSubmodulesOverHttps(root, scope, function* (owner) {
      return (yield* resolveKey(owner)).organization;
    });
    const repositories = yield* git.repositoriesUnder(root, scope);
    yield* prepare(repositories);
    for (const repository of repositories) {
      const maybeKey = e.Option.fromUndefinedOr(keys.get(repository));
      if (e.Option.isSome(maybeKey)) {
        yield* git.configureRepository({ repository, settings: { organizationKey: maybeKey.value, gitIdentity } });
      } else {
        yield* git.configureIdentity(repository, gitIdentity);
        yield* e.Effect.log(`Set the Git author only in ${repository}. Add a GitHub origin and run jive init to configure signing and SSH.`);
      }
    }
    const identityDescription = fromProfile ? "the Git identity from your Jive Account Profile" : `${gitIdentity.name} <${gitIdentity.email}>`;
    yield* e.Effect.log(
      `${rewritten} submodule URL${rewritten === 1 ? "" : "s"} moved to https; ${checkedOut} submodule${checkedOut === 1 ? "" : "s"} checked out; ${repositories.length} repositor${repositories.length === 1 ? "y commits" : "ies commit"} as ${identityDescription}`,
    );
    if (keys.size > 0) yield* e.Effect.log(`Configured organization signing and SSH in ${keys.size} repositor${keys.size === 1 ? "y" : "ies"}.`);
    yield* logLinks({ workspaceRoot: root, links: yield* (yield* modules.bun).linkWorkspace({ repositories, scope: LinkScope.Workspace() }) });
  });
}

function organizationKeyError(error: Parameters<typeof organizationKeyFailure>[0]) {
  return new BadPreconditionsError({
    cause: organizationKeyFailure(error),
    fix: `Run \`${TOOL_NAME} user login\`, then this again`,
  });
}

type ResolveKey = (owner: string) => EffectGen<OrganizationSshKey, BadPreconditionsError>;

/** Share lookups only within this invocation. Different GitHub owners can belong to the same Jive organization. */
function workspaceKeys() {
  return e.Effect.gen(function* () {
    const daemon = yield* modules.daemonClient;
    const organizationKeys = yield* modules.organizationKey;
    const owners = new Map<string, string>();
    const keys = new Map<string, OrganizationSshKey>();
    const resolve: ResolveKey = function* (owner) {
      const login = owner.toLowerCase();
      const maybeOrganization = e.Option.fromUndefinedOr(owners.get(login));
      const organization = e.Option.isSome(maybeOrganization)
        ? maybeOrganization.value
        : yield* e.pipe(
            e.Effect.gen(() => daemon.resolveGitHostOrganization(owner)),
            e.Effect.mapError(
              (error) =>
                new BadPreconditionsError(
                  error._tag === "DaemonRefused"
                    ? { cause: error.message, fix: `Check your sign-in and the Git host organization declaration for ${owner}, then try again` }
                    : daemonProblem(error),
                ),
            ),
          );
      owners.set(login, organization);
      const maybeKey = e.Option.fromUndefinedOr(keys.get(organization));
      if (e.Option.isSome(maybeKey)) return maybeKey.value;
      const key = yield* e.pipe(
        e.Effect.gen(() => organizationKeys.ensureOrganization(organization)),
        e.Effect.mapError(organizationKeyError),
      );
      keys.set(organization, key);
      return key;
    };
    return resolve;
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
