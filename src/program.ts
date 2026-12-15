import * as e from "effect";
import * as path from "node:path";
import { Cli, OSPlatform, daemonStatuses, repairDaemonRecords, upgrade } from "jive-abstract-library";
import { CreateInput, JiveAccount, createInputs, renderTemplate, type AbstractCreate } from "jive-abstract-abstraction";
import { PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { BadArgumentError, BadPreconditionsError, NotLoggedInError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { userWhoamiOutput } from "./whoami";
import { AbstractSource, otherPublisher, type Abstract } from "@/modules/abstracts/interface";
import { showCreateKindHelp } from "@/modules/abstracts/create-help";
import { createPosition, inputCandidates, kindWordsOf, listingLine, nextKindWords } from "@/modules/abstracts/create-words";
import { ABSTRACT_NAME_PREFIX, REPOSITORY_INPUT, abstractNameForKind, checkChoiceOptions, checkChoiceValue, newPackageName, parseCreateArguments, pinAbstractDependency } from "@/modules/abstracts/new-package";
import { LinkResult, LinkScope, type WorkspaceLink } from "@/modules/bun/interface";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import { parseRepositoryName, type GitHubRepositoryName } from "@/modules/github/repository-name";
import { memberOrganizationNames, type OrganizationRepositoryRequest } from "@/modules/organizations/repository";
import { LoadOutcome } from "@/modules/git/interface";
import { accountGit, prepareOrganizationCheckout, validRepository, type CheckoutAccess, type GitAuthority } from "@/modules/git/organization-access";
import { repositoryId } from "@/modules/organizations/resolve-repositories";
import type { IConnectorManagement } from "@/modules/organizations/connector-management";
import { connectorCommandsFor } from "@/modules/organizations/connector-management-commands";
import { resourceCommands } from "@/modules/organizations/resource-commands";
import type { IResourceDirectory } from "@/modules/organizations/resource-directory";
import { workflowCommands } from "@/modules/organizations/workflow-commands";
import type { IWorkflowTaskWriter } from "@/modules/organizations/workflow-task-write";
import { accountKeyFailure } from "@/modules/account-key/interface";
import { DeclaredGit } from "@/modules/jive-server/declared-git-client";
import { installedOperators } from "@/modules/jive-server/operator-client";
import { jiveServerFailure, type NamedPipeline } from "@/modules/jive-server/interface";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";
import { wrapperLogger } from "@/modules/ssh-wrappers/stderr-logger";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { packageRelativePath } from "@/modules/tool-state/workspace-layout";

/** Tab after an org lists the repos already loaded under it in this workspace. */
const loadedRepoChoice = (description: string, next: (repo: RepoIdentifier) => Cli.Node) => (org: string) =>
  Cli.choose({
    description,
    *choices() {
      const repos = yield* (yield* modules.git).localRepos(org);
      return repos.map(repo => repo.repo);
    },
    next: (repo) => next(new RepoIdentifier(org, repo)),
  });

const workspaceOrgChoice = (description: string, next: (org: string) => Cli.Node) =>
  Cli.choose({
    description,
    *choices() { return yield* (yield* modules.git).localOrgs(); },
    next,
  });

const loadCommand = ({ command, authority }: { readonly command: ReadonlyArray<string>; readonly authority: GitAuthority }) => {
  const invocation = [TOOL_NAME, ...command].join(" ");
  const owner = command.length === 1 ? "<org>" : "<owner>";
  return Cli.choose({
    description: `\`${invocation} ${owner} <repo>\`: in a git repository, add the GitHub repo ${owner}/<repo> to the workspace, the nearest git repository from here up, as a submodule at packages/<its package name>, install it and link it with the workspace's packages; in no repository, clone it into ./<repo>. ${authority._tag === "Account" ? "Either way it ends by running `jive init` in the repo it loaded" : "Choose a Git host connection for each repository with more than one eligible connection."}`,
    *choices() { return yield* (yield* modules.git).localOrgs(); },
    // The repo is a word of the command, not a choice: listing an org's repos needs a GitHub sign-in, which jive doesn't have.
    next: (org) => Cli.command({
      description: `add the GitHub repo <repo> of ${org}: \`${invocation} ${org} <repo>\``,
      *run({ args }) {
        const [repo, ...extra] = args;
        if (repo === undefined || extra.length > 0) {
          const github = yield* modules.github;
          const orgAnswer = yield* e.Effect.result(e.Effect.gen(() => github.accountExists(org)));
          // GitHub not answering leaves it unknown, so only its definite "no such account" is said.
          const githubHasNoSuchOrg = e.Result.isSuccess(orgAnswer) && !orgAnswer.success;
          const missing = command.length === 1 ? `No access to an org named ${org}` : `No GitHub account named ${org}`;
          return yield* new UsageError({ command, problems: githubHasNoSuchOrg ? [missing] : [] });
        }
        const chosenRepo = new RepoIdentifier(org, repo);
        const repository = { owner: org, name: repo };
        if (!validRepository(repository)) return yield* new UsageError({ command, problems: ["Give a GitHub owner and repository name"] });
        const currentDirectory = yield* (yield* OSPlatform).getCurrentDirectory();
        const root = yield* (yield* modules.toolState).findWorkspaceRoot(currentDirectory);
        const access = authority._tag === "Account" ? authority : yield* prepareOrganizationCheckout({
          authority, request: { _tag: "Load", root, repo: chosenRepo },
        });
        if (access._tag === "Organization" && !access.bindings.has(repositoryId(repository))) return;
        if (e.Option.isNone(root)) {
          const destination = path.join(currentDirectory, repo);
          // The echoed `git clone` shows where it goes.
          yield* (yield* modules.git).clone({ repo: chosenRepo, directory: destination, access });
          yield* initialize({ directory: destination, maybeGitIdentity: e.Option.none(), source: { _tag: "Load", access } });
          return;
        }
        // Only the legacy command copies the workspace identity.
        const maybeGitIdentity = access._tag === "Account" ? e.Option.some(yield* workspaceGitIdentity()) : e.Option.none<GitIdentity>();
        if (access._tag === "Account") yield* accountKey();
        const git = yield* modules.git;
        const { packageName, location, outcome } = yield* git.loadAsSubmodule({ repo: chosenRepo, access });
        yield* e.Effect.log(e.pipe(outcome, LoadOutcome.$match({
          Cloned: () => `Cloned ${org}/${repo} and staged it as a submodule`,
          Adopted: () => `Added the checkout of ${org}/${repo} already there as a submodule and staged it`,
          AlreadyLoaded: () => `${org}/${repo} is already the submodule there`,
        })));
        const setup = { directory: location.absolutePath, maybeGitIdentity, source: { _tag: "Load", access, deferLinks: access._tag === "Organization" } } as const;
        // Install scripts can invoke Git in the package or any nested checkout.
        const initialized = access._tag === "Organization" ? yield* initialize(setup) : [];
        const { workspaceRoot, repositories: workspace } = yield* workspaceRepositories();
        const repositories = workspace.filter(repo => access._tag === "Account" || !access.skippedDirectories.has(repo));
        // Only the account command normalizes unrelated workspace entries.
        const rewritten = access._tag === "Account" ? yield* git.useHttpsSubmoduleUrls(workspaceRoot) : 0;
        if (rewritten > 0) yield* e.Effect.log(`Moved ${rewritten} other submodule URL${rewritten === 1 ? "" : "s"} in ${path.join(workspaceRoot, ".gitmodules")} to https`);
        const bun = yield* modules.bun;
        yield* bun.install({ directory: location.absolutePath, packageName });
        yield* logLinks({ workspaceRoot, links: yield* bun.linkWorkspace({ repositories, scope: LinkScope.Touching({ directory: location.absolutePath }) }) });
        if (access._tag === "Account") yield* initialize(setup);
        else yield* logLinks({ workspaceRoot: location.absolutePath, links: yield* bun.linkWorkspace({ repositories: initialized, scope: LinkScope.Workspace() }) });
      },
    }),
  });
};

const packageCommands = (prefix: ReadonlyArray<string>) => ({
  create: Cli.passThroughCommand({
    description: "make a new package at packages/<its package name> from the template of the abstract a kind names: `jive pkg create library` uses jive-abstract-library's, `jive pkg create agentic workflow` jive-abstract-agentic-workflow's; give each input the abstract asks for as --<input> <value>, and the GitHub repository it will be in as --repository <owner>/<name>, or answer when asked. With no kind it lists every abstract on npm and its inputs, and asks which",
    *complete({ typed, current }) {
      const position = createPosition({ typed, current });
      const cache = yield* modules.createCache;
      const packages = yield* e.pipe(e.Effect.gen(() => cache.listPackages()), e.Effect.mapError(({ reason }) => new Error(reason)));
      if (position._tag === "Kind") return nextKindWords({ packages, kindWords: position.kindWords });
      const name = `${ABSTRACT_NAME_PREFIX}${position.kindWords.join("-")}`;
      // One the cache doesn't hold is never loaded just because Tab was pressed.
      if (!packages.some((cached) => cached.name === name)) return [];
      const cached = yield* e.pipe(e.Effect.gen(() => cache.getPackage({ name })), e.Effect.mapError(({ reason }) => new Error(reason)));
      return inputCandidates({ cached, flagWords: position.flagWords, current });
    },
    *run({ args }) {
      if (yield* showCreateKindHelp([...prefix, "create", ...args])) return;
      // Scoped so what loading the create code unpacked stays until its hook has run.
      yield* e.Effect.scoped(e.Effect.gen(function* () {
        const { kindWords, flags } = yield* fromResult(parseCreateArguments(args), "arguments");
        const abstractName = kindWords.length > 0 ? yield* fromResult(abstractNameForKind(kindWords), "kind") : yield* chooseKind();
        const { workspaceRoot } = yield* e.pipe(
          e.Effect.gen(function* () { return yield* (yield* modules.toolState).assertInWorkspace(); }),
          e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
        );
        const { abstract, askedInputs, maybeCreateCode, optionsFromCache } = yield* createSource({ abstractName, workspaceRoot });
        const inputNames = askedInputs.map(({ name }) => name);
        if (inputNames.includes(REPOSITORY_INPUT)) {
          return yield* new BadPreconditionsError({ cause: `Cannot create a package from ${abstract.name}: it names an input ${REPOSITORY_INPUT}, which jive asks for itself on every create`, fix: "" });
        }
        yield* e.Effect.log(`Creating from ${abstract.name} ${abstract.version}, ${e.pipe(abstract.source, AbstractSource.$match({
          Workspace: ({ directory }) => `the workspace's build at ${path.relative(workspaceRoot, directory)}`,
          Registry: ({ tarballUrl }) => `downloaded from ${tarballUrl}`,
        }))}; it asks for ${inputNames.join(", ")}${optionsFromCache ? ", as jive-daemon's create cache holds them" : ""}, and jive for ${REPOSITORY_INPUT}`);

        const unknownFlags = Object.keys(flags).filter((name) => !inputNames.includes(name) && name !== REPOSITORY_INPUT);
        if (unknownFlags.length > 0) {
          return yield* new BadArgumentError({ argument: unknownFlags.map((name) => `--${name}`).join(", "), reason: `${abstract.name} asks for ${inputNames.map((name) => `--${name}`).join(", ")}, and jive for --${REPOSITORY_INPUT}` });
        }
        // A --repository in the wrong shape is refused before anything is asked.
        const maybeGivenRepository = Object.hasOwn(flags, REPOSITORY_INPUT)
          ? e.Option.some(yield* repositoryArgument(flags[REPOSITORY_INPUT]!))
          : e.Option.none<GitHubRepositoryName>();
        const inputs: Record<string, string> = {};
        for (const { name, input } of askedInputs) {
          const maybeFlag = Object.hasOwn(flags, name) ? e.Option.some(flags[name]!) : e.Option.none<string>();
          inputs[name] = yield* e.pipe(input, CreateInput.$match({
            FreeText: () => e.Option.isSome(maybeFlag) ? e.Effect.succeed(maybeFlag.value) : askFor(name),
            Choice: ({ options }) => chooseInput({ abstractName: abstract.name, inputName: name, options, maybeFlag }),
          }));
        }
        const repository = e.Option.isSome(maybeGivenRepository) ? maybeGivenRepository.value : yield* repositoryArgument(yield* askFor(REPOSITORY_INPUT));

        const rendered = yield* e.pipe(
          renderTemplate({ files: abstract.templateFiles, inputs }),
          e.Effect.mapError((reason) => BadPreconditionsError.withoutFix(`Cannot render ${abstract.name}'s template`, reason)),
        );
        const files = pinAbstractDependency({ files: rendered, abstractName: abstract.name, version: abstract.version });
        const packageName = yield* fromResult(newPackageName(files), "inputs");
        const relativeDestination = packageRelativePath(packageName);
        const destination = path.join(workspaceRoot, relativeDestination);
        const fs = yield* e.FileSystem.FileSystem;
        const fsFailure = ({ message }: { readonly message: string }) => BadPreconditionsError.withoutFix(`Cannot write ${relativeDestination}`, message);
        if (yield* e.pipe(fs.exists(destination), e.Effect.mapError(fsFailure))) {
          return yield* new BadPreconditionsError({ cause: `${relativeDestination} already exists`, fix: `Remove it, or create the package under another name` });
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
                const { url } = yield* e.pipe(e.Effect.gen(() => organizations.create(organization)), e.Effect.mapError(({ reason }) => reason));
                if (isOrganization && organization.hosting === "managed") maybeManagedOrganization = e.Option.some(organization.name);
                yield* e.Effect.log(`Created the organization ${organization.name} on Jive; its Convex server is ${url}`);
                return { url };
              },
            }),
            e.Effect.mapError((reason) => new BadPreconditionsError({
              cause: `${abstract.name}'s post-template hook failed: ${reason}`,
              fix: e.Option.match(maybeManagedOrganization, {
                onSome: (name) => `Keep ${relativeDestination}. ${name} already exists. ${organizationRepositoryGuidance({ name, repository })}`,
                onNone: () => isOrganization
                  ? `The rendered package is at ${relativeDestination}. Check https://jive.sh/organizations before retrying creation.`
                  : `${relativeDestination} holds the rendered template and whatever the hook wrote before it failed; remove it before creating the package again`,
              }),
            })),
          );
        }
        if (e.Option.isSome(maybeManagedOrganization)) {
          yield* e.Effect.log(`Created ${packageName} at ${relativeDestination} (${files.length} files). Once the repository exists, \`${TOOL_NAME} load ${repository.owner} ${repository.name}\` adds it to this workspace.`);
          return yield* finishOrganizationRepository({ name: maybeManagedOrganization.value, repository, relativeDestination });
        }
        yield* e.Effect.log(`Created ${packageName} at ${relativeDestination} (${files.length} files). It is not a repository yet: create the GitHub repository ${repository.owner}/${repository.name}, then \`${TOOL_NAME} load ${repository.owner} ${repository.name}\` adds it to this workspace`);
      }));
    },
  }),

  unload: workspaceOrgChoice("remove a loaded repo from this workspace", loadedRepoChoice("a repo loaded in this workspace", (repo) => Cli.command({
    description: `remove ${repo.packageName()} from this workspace`,
    *run({ args }) {
      // The parser consumes a final bare separator. Refuse that unfinished invocation too.
      if (args.length !== 0 || (yield* (yield* e.Stdio.Stdio).args).at(-1) === "--") return yield* new UsageError({
        command: [...prefix, "unload", repo.org, repo.repo],
        problems: ["unload takes only a GitHub owner and repository"],
      });
      yield* (yield* modules.git).removeSubmodule(repo);
    },
  }))),

  on: workspaceOrgChoice("run a command in a loaded repo's directory", loadedRepoChoice("a repo loaded in this workspace", (repo) => Cli.command({
    description: `run a command in ${repo.packageName()}'s directory; put -- before the command's own flags`,
    *run({ args }) {
      const [command, ...commandArgs] = args;
      if (command === undefined) {
        return yield* new BadArgumentError({ argument: "command", reason: `give the command to run after ${repo.org} ${repo.repo}` });
      }
      const { location: { absolutePath } } = yield* (yield* modules.git).loadedRepository(repo);
      yield* runInThisTerminal({ command, args: commandArgs, cwd: absolutePath });
    },
  }))),
});

const accountCommands = ({ includeOrganizations, authority }: { readonly includeOrganizations: boolean; readonly authority: GitAuthority }) => ({
  login: Cli.command({
    description: authority._tag === "Organization"
      ? "sign in to Jive with your jive.sh passkey and save each organization's SSH public key in ~/.jive/ssh/<org>.pub"
      : "sign in to Jive with your jive.sh passkey and fetch your account's public key, which git signing and pushes use",
    flags: {
      cicd: Cli.flag.boolean({ description: "in a CI/CD job: exchange the job's GitHub OIDC token for a session of its pipeline" }),
    },
    *run({ flags }) {
      const sessions = yield* modules.session;
      const session = yield* e.pipe(
        e.Effect.gen(() => flags.cicd ? sessions.signInAsPipeline() : sessions.signIn({ requireOrganizationKeys: authority._tag === "Organization" })),
        e.Effect.mapError(({ reason }) => new BadPreconditionsError({ cause: `Sign-in did not finish: ${reason}`, fix: flags.cicd ? "Fix what the reason names, then run the job again" : `Run \`${TOOL_NAME} login\` again` })),
      );
      const ends = new Date(session.expiresAt).toLocaleString();
      if (flags.cicd) return yield* e.Effect.log(`Signed in to Jive until ${ends}`);
      // Asking whose session it is also saves the username, so jive-daemon can say who is signed in while offline.
      const maybeAccount = yield* e.pipe(
        e.Effect.gen(() => sessions.checkWithServer(session)),
        e.Effect.mapError((error) => BadPreconditionsError.withoutFix("Signed in, but could not ask Jive whose session it is", jiveServerFailure(error))),
      );
      if (e.Option.isNone(maybeAccount)) {
        return yield* BadPreconditionsError.fromNotLoggedInError(new NotLoggedInError({ reason: "Jive ended the new session at once" }));
      }
      // A person's session moves its end a day on with each use, on the server.
      yield* e.Effect.log(`Signed in to Jive as ${maybeAccount.value.username}; the session ends ${ends} unless this machine uses it before then`);
      if (authority._tag === "Organization") return;
      // Only the legacy login fetches an account public key.
      const accountKeys = yield* modules.accountKey;
      const { publicKeyFile } = yield* e.pipe(
        e.Effect.gen(() => accountKeys.ensure(session)),
        e.Effect.mapError((error) => BadPreconditionsError.withoutFix("Could not fetch your account's SSH key", accountKeyFailure(error))),
      );
      yield* e.Effect.log(`Your account's public key is at ${publicKeyFile}`);
    },
  }),

  whoami: Cli.command({
    description: includeOrganizations
      ? "print your handle and the Jive organization names you can use with `jive org`"
      : "print the handle of the Jive account this machine is signed in as, as jive-daemon reports it",
    *run() {
      const daemonClient = yield* modules.daemonClient;
      const answer = yield* e.Effect.result(e.Effect.gen(() => daemonClient.getSession({ renew: true, includeOrganizations })));
      if (e.Result.isFailure(answer)) return yield* new BadPreconditionsError(daemonProblem(answer.failure));
      const status = answer.success;
      if (status._tag === "SignedOut") return yield* new NotLoggedInError({});
      if (status._tag === "SigningIn") return yield* new BadPreconditionsError({
        cause: "Jive sign-in is in progress",
        fix: "Finish the sign-in, then run the command again",
      });
      const account = status.username !== undefined ? status.username : "an account whose name this machine has not saved yet";
      const handle = status.confirmedByServer ? account : `${account} (not confirmed: can't reach Jive's server)`;
      if (!includeOrganizations) return yield* e.Effect.log(handle);
      const maybeOrganizations = status.confirmedByServer ? e.Option.fromUndefinedOr(status.organizations) : e.Option.none();
      yield* e.Effect.log(userWhoamiOutput({ handle, maybeOrganizations }));
    },
  }),
});

export const commandsForGit = (authority: GitAuthority) =>
  commandsForAuthorities({ authority, maybeConnectorManagement: e.Option.none() });

export const commandsForAuthorities = ({
  authority, maybeConnectorManagement, maybeResourceDirectory = e.Option.none<IResourceDirectory>(),
  maybeTaskWriter = e.Option.none<IWorkflowTaskWriter>(),
}: {
  readonly authority: GitAuthority;
  readonly maybeConnectorManagement: e.Option.Option<IConnectorManagement>;
  readonly maybeResourceDirectory?: e.Option.Option<IResourceDirectory>;
  readonly maybeTaskWriter?: e.Option.Option<IWorkflowTaskWriter>;
}) => Cli.make(TOOL_NAME, {
  // A new pkg load must never silently use the personal key. Keep the existing load until the signer is ready.
  pkg: authority._tag === "Organization"
    ? { ...packageCommands(["pkg"]), load: loadCommand({ command: ["pkg", "load"], authority }) }
    : packageCommands(["pkg"]),
  user: {
    ...accountCommands({ includeOrganizations: true, authority }),
    logout: Cli.command({
      description: "sign out on this machine and cancel any pending sign-in",
      *run({ args }) {
        if (args.length > 0) return yield* new UsageError({ command: ["user", "logout"], problems: ["logout takes no arguments"] });
        const client = yield* modules.daemonClient;
        const result = yield* e.Effect.result(e.Effect.gen(() => client.signOut()));
        if (e.Result.isFailure(result)) {
          const error = result.failure;
          if (error._tag === "DaemonRefused") return yield* new BadPreconditionsError({ cause: error.message, fix: "Check access to the saved session and try again" });
          return yield* new BadPreconditionsError(daemonProblem(error));
        }
        yield* e.Effect.log("Signed out of Jive on this machine");
      },
    }),
  },

  org: Cli.choose({
    description: "a Jive organization you belong to",
    *choices() {
      const client = yield* modules.daemonClient;
      const members = yield* e.Effect.result(e.Effect.gen(() => client.memberOrganizations()));
      if (e.Result.isFailure(members)) return [];
      return memberOrganizationNames(members.success);
    },
    next(name) {
      const commands = {
        connector: connectorCommandsFor({ name, maybeManagement: maybeConnectorManagement }),
        workflow: workflowCommands({ name, daemon: modules.daemonClient, maybeWriter: maybeTaskWriter }),
      };
      if (e.Option.isNone(maybeResourceDirectory)) return commands;
      return { ...commands, resource: resourceCommands({ name, directory: maybeResourceDirectory.value }) };
    },
  }),

  // Keep existing workspaces and pinned deployment jobs working during the migration.
  ...packageCommands([]),
  load: loadCommand({ command: ["load"], authority }),
  ...accountCommands({ includeOrganizations: false, authority }),

  "npm-passkey": Cli.command({
    description: "name the repository whose organization passkey answers npm, and open npm's sign-in page. Sign in there, then Account, Two-Factor Authentication, Add security key. The Jive extension answers that prompt; the private key stays on the organization's server",
    flags: {
      repository: Cli.flag.string({ description: "<owner>/<name>, a code repository registered to the organization. It selects that organization's passkey" }),
    },
    *run({ flags }) {
      if (e.Option.isNone(flags.repository)) {
        return yield* new BadArgumentError({ argument: "--repository", reason: "is <owner>/<name>, the repository whose organization owns the passkey" });
      }
      const { owner, name } = yield* repositoryArgument(flags.repository.value);
      const daemonClient = yield* modules.daemonClient;
      const session = yield* e.Effect.result(e.Effect.gen(() => daemonClient.getSession()));
      if (e.Result.isFailure(session)) return yield* new BadPreconditionsError(daemonProblem(session.failure));
      if (session.success._tag !== "SignedIn") return yield* BadPreconditionsError.fromNotLoggedInError(new NotLoggedInError({}));
      const prepared = yield* e.Effect.result(e.Effect.gen(() => daemonClient.prepareSigningPasskey({ repositoryOwner: owner, repositoryName: name })));
      if (e.Result.isFailure(prepared)) {
        const error = prepared.failure;
        if (error._tag === "DaemonRefused") return yield* new BadPreconditionsError({ cause: error.message, fix: "run the command again" });
        return yield* new BadPreconditionsError(daemonProblem(error));
      }
      const page = "https://www.npmjs.com/login";
      yield* e.Effect.log(`The passkey for ${owner}/${name}'s organization will answer npm. Sign in at ${page} if you are not already, then open Account, Two-Factor Authentication, and Add security key.`);
      const browser = yield* modules.browser;
      yield* e.pipe(
        e.Effect.gen(() => browser.open(page)),
        e.Effect.catch((reason) => e.Effect.logWarning(`${reason}; open the page yourself`)),
      );
    },
  }),

  init: Cli.command({
    description: authority._tag === "Organization"
      ? "set up a Jive workspace. Choose a Git host connection for each repository with multiple matches. Each connection supplies the author name and email. The organization supplies signing and SSH access"
      : "set up the nearest git repository as a Jive workspace, or create one on main. Use the complete Git identity from your Account Profile, the root's local Git config, or the terminal. Configure signing and SSH through Jive, check out missing submodules, normalize existing .gitmodules URLs, and link workspace packages",
    *run() {
      yield* initialize({ directory: yield* (yield* OSPlatform).getCurrentDirectory(), maybeGitIdentity: e.Option.none(), source: { _tag: "Init", authority } });
    },
  }),

  provision: Cli.command({
    description: "make sure a resource instance exists. For connector-package-registry, run in the GitHub Actions publishing job: it sends the job's signed identity directly to its organization's server. Set JIVE_ORGANIZATION when the organization's name differs from its GitHub owner and the directory requires a name. For convex-deployment and other supported kinds, a job uses the session opened by jive login --cicd, and an organization owner names --repository and pipes the result to the program that reads it. Prints one JSON object of instance outputs on stdout, possibly including a credential; other lines go to stderr",
    flags: {
      repository: Cli.flag.string({ description: "<owner>/<name>, the code repository whose pipeline will use the instance, registered to an organization your account owns; left out in a deploy job" }),
      environment: Cli.flag.string({ description: "the GitHub Actions environment that pipeline deploys from, for a kind that needs one, such as connector-package-registry; left out in a deploy job" }),
      instance: Cli.flag.string({ description: "the instance as JSON, in place of the one ./package.json declares under jive.resources.<kind>.<name>, or { \"name\": <name> } when it declares none" }),
    },
    *run({ args: [kind, name], flags }) {
      if (kind === undefined || name === undefined) {
        return yield* new BadArgumentError({ argument: "kind and instance", reason: `give both, e.g. \`${TOOL_NAME} provision connector-package-registry @scope/name\`` });
      }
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
    description: "list every Jive daemon registered on this machine, with where its executable lives, after repairing any broken registration record",
    *run() {
      yield* repairDaemonRecords;
      const statuses = yield* daemonStatuses;
      if (statuses.length === 0) {
        yield* e.Effect.log("No Jive daemons are registered.");
        return;
      }
      for (const { registration, state, pid, executableExists } of statuses) {
        const pidText = e.Option.match(pid, { onNone: () => "", onSome: (value) => ` (pid ${value})` });
        yield* e.Effect.log([
          `${registration.name} — ${registration.packageName}: ${state}${pidText}`,
          `  executable ${registration.executable}${executableExists ? "" : " (missing: this registration is stale)"}`,
          `  log        ${registration.logPath}`,
        ].join("\n"));
      }
    },
  }),

  upgrade: Cli.command({
    description: `upgrade ${TOOL_NAME} to its latest version with the package manager that installed it`,
    *run() {
      yield* e.pipe(
        upgrade({ packageName: PACKAGE_NAME }),
        e.Effect.mapError((reason) => BadPreconditionsError.withoutFix(`Could not upgrade ${PACKAGE_NAME}`, reason)),
      );
    },
  }),
});

/** The candidate uses the installed peer for checkout and organization commands. Construction does no network reads. */
export const organizationJive = e.Effect.gen(function* () {
  const executable = yield* (yield* OSPlatform).getExecutablePath();
  return commandsForAuthorities({
    authority: new DeclaredGit(executable), ...installedOperators(yield* modules.daemonClient),
  });
});

// Organization checkout and task writes have separate rollout decisions.
export const installedJive = e.Effect.gen(function* () {
  const { maybeConnectorManagement, maybeResourceDirectory } = installedOperators(yield* modules.daemonClient);
  return commandsForAuthorities({ authority: accountGit, maybeConnectorManagement, maybeResourceDirectory });
});

// Keep the legacy tree for callers without connector management or a resource directory.
export const jive = commandsForGit(accountGit);

/** The pipeline a person names with `--repository <owner>/<name>` and `--environment`; none in a deploy job. */
const namedPipeline = (flags: { readonly repository: e.Option.Option<string>; readonly environment: e.Option.Option<string> }): e.Effect.Effect<e.Option.Option<NamedPipeline>, BadArgumentError> => {
  if (e.Option.isNone(flags.repository)) {
    return e.Option.isSome(flags.environment)
      ? e.Effect.fail(new BadArgumentError({ argument: "--environment", reason: "goes with --repository <owner>/<name>, the repository whose pipeline it is" }))
      : e.Effect.succeed(e.Option.none());
  }
  const environment = flags.environment;
  return e.Effect.map(repositoryArgument(flags.repository.value), (repository) => e.Option.some({ repository, maybeEnvironment: environment }));
};

const parseInstance = (json: string): e.Effect.Effect<unknown, BadArgumentError> =>
  e.Effect.try({
    try: () => JSON.parse(json) as unknown,
    catch: () => new BadArgumentError({ argument: "--instance", reason: "is not JSON" }),
  });

/** The instance in `jive.resources.<kind>.<name>`, or the kind's name-based default. */
const DeclaredResources = e.Schema.fromJsonString(e.Schema.Struct({
  jive: e.Schema.Struct({
    resources: e.Schema.Record(e.Schema.String, e.Schema.Record(e.Schema.String, e.Schema.Unknown)),
  }),
}));

const declaredInstance = (kind: string, name: string): e.Effect.Effect<unknown, never, e.FileSystem.FileSystem> =>
  e.Effect.gen(function* () {
    const named = kind === "connector-package-registry" ? { packageName: name } : { name };
    const contents = yield* e.Effect.result((yield* e.FileSystem.FileSystem).readFileString("package.json"));
    if (e.Result.isFailure(contents)) return named;
    const declared = yield* e.Effect.result(e.Schema.decodeUnknownEffect(DeclaredResources)(contents.success));
    if (e.Result.isFailure(declared)) return named;
    const instance = declared.success.jive.resources[kind]?.[name];
    return instance === undefined ? named : instance;
  });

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
    e.Effect.mapError((error) => new BadPreconditionsError({
      cause: `${name} was created, but Jive could not confirm the infrastructure repository selection: ${error._tag === "DaemonRefused" ? error.message : daemonProblem(error).cause}`,
      fix: `Keep ${relativeDestination}. ${organizationRepositoryGuidance(input)}`,
    })),
  );
  switch (selection.status) {
    case "recorded":
      yield* e.Effect.log(`Selected ${selection.repository.owner}/${selection.repository.name} as the infrastructure repository for ${name}.`);
      if (selection.remaining?.length) yield* e.Effect.log(`Open ${organizationPage(name)} as an owner to choose ${selection.remaining.join(", ")}.`);
      return;
    case "satisfied": return yield* e.Effect.log(`Jive reports no outstanding required resources for ${name}.`);
    case "needsChoice": return yield* e.Effect.log(`${selection.reason} ${organizationRepositoryGuidance(input)}`);
  }
}

/** A `--repository <owner>/<name>` value, as `jive create`, `jive provision` and `jive npm-passkey` take it. */
const repositoryArgument = (text: string): e.Effect.Effect<GitHubRepositoryName, BadArgumentError> =>
  fromResult(parseRepositoryName(text), "--repository");

/** Asks on the terminal for an input the person did not give as a flag. */
const askFor = (inputName: string): e.Effect.Effect<string, BadArgumentError | BadPreconditionsError, e.Terminal.Terminal> =>
  e.Effect.gen(function* () {
    const terminal = yield* e.Terminal.Terminal;
    yield* e.pipe(terminal.display(`${inputName}: `), e.Effect.mapError(({ message }) => BadPreconditionsError.withoutFix("Cannot write to the terminal", message)));
    const answer = (yield* e.pipe(terminal.readLine, e.Effect.mapError(() => new BadArgumentError({ argument: `--${inputName}`, reason: "not given, and the terminal gave no answer" })))).trim();
    if (answer === "") return yield* new BadArgumentError({ argument: `--${inputName}`, reason: "is empty" });
    return answer;
  });

/** `jive create` with no kind: lists every package the create cache holds, with its inputs, and asks which to use. */
const chooseKind = () =>
  e.Effect.gen(function* () {
    const cache = yield* modules.createCache;
    const cannotList = ({ reason }: { readonly reason: string }) => new BadPreconditionsError({ cause: `Cannot list what ${TOOL_NAME} create can use: ${reason}`, fix: "" });
    const packages = yield* e.pipe(e.Effect.gen(() => cache.listPackages()), e.Effect.mapError(cannotList));
    if (packages.length === 0) return yield* cannotList({ reason: "jive-daemon's create cache holds no abstract yet; it fills it from npm within a few minutes of starting" });
    for (const { name } of packages) yield* e.Effect.log(listingLine(yield* e.pipe(e.Effect.gen(() => cache.getPackage({ name })), e.Effect.mapError(cannotList))));
    const kinds = packages.map(({ name }) => kindWordsOf(name).join(" "));
    const notChosen = (why: string) => new BadArgumentError({ argument: "kind", reason: `not given, and ${why}; give one of the kinds above` });
    const prompt = yield* modules.prompt;
    const maybeChosen = yield* e.pipe(
      e.Effect.gen(() => prompt.choose({ question: "kind:", options: kinds })),
      e.Effect.mapError(() => notChosen("there is no terminal to ask")),
    );
    if (e.Option.isNone(maybeChosen)) return yield* notChosen("none was chosen");
    return packages[kinds.indexOf(maybeChosen.value)]!.name;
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
    const loadCreateCode = (abstract: Abstract) => e.pipe(e.Effect.gen(() => createCode.load(abstract)), e.Effect.mapError(({ reason }) => cannotCreate(reason)));
    const loadedHere = (abstract: Abstract) => e.Effect.gen(function* () {
      const maybeCreateCode = yield* loadCreateCode(abstract);
      const askedInputs = yield* e.pipe(
        createInputs({ replacements: abstract.replacements, declared: e.Option.isSome(maybeCreateCode) ? maybeCreateCode.value.inputs : {} }),
        e.Result.mapError((reason) => cannotCreate(`its create code names inputs jive can't ask for: ${reason}`)),
        e.Effect.fromResult,
      );
      return { abstract, askedInputs, maybeCreateCode, optionsFromCache: false };
    });
    const published = (maybeVersion: e.Option.Option<string>) =>
      e.pipe(e.Effect.gen(() => abstracts.getPublished({ name: abstractName, maybeVersion })), e.Effect.mapError(({ reason }) => cannotCreate(reason)));

    const maybeBuild = yield* e.pipe(e.Effect.gen(() => abstracts.getWorkspaceBuild({ name: abstractName, workspaceRoot })), e.Effect.mapError(({ reason }) => cannotCreate(reason)));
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
      const release = yield* e.Effect.mapError(e.Effect.gen(() => abstracts.release({ name: abstractName, maybeVersion: e.Option.none() })), ({ reason }) => cannotCreate(reason));
      const jives = yield* e.Effect.mapError(e.Effect.gen(() => abstracts.jivesPublisher()), ({ reason }) => cannotCreate(reason));
      const maybeOther = otherPublisher({ release, jives });
      if (e.Option.isSome(maybeOther)) yield* otherPublisherNotice({ name: abstractName, version: release.version, publisher: maybeOther.value });
      return yield* loadedHere(yield* published(e.Option.some(release.version)));
    }
    const cached = fromCache.success;
    if (cached.otherPublisher !== undefined) {
      yield* otherPublisherNotice({ name: cached.name, version: cached.version, publisher: cached.otherPublisher });
      return yield* loadedHere(yield* published(e.Option.some(cached.version)));
    }
    const abstract = yield* published(e.Option.some(cached.version));
    return {
      abstract,
      askedInputs: cached.inputs.map(({ name, input }) => ({
        name,
        input: input._tag === "FreeText" ? CreateInput.FreeText() : CreateInput.Choice({ *options() { return input.options; } }),
      })),
      maybeCreateCode: cached.hasCreateCode ? yield* loadCreateCode(abstract) : e.Option.none<AbstractCreate>(),
      optionsFromCache: true,
    };
  });

/**
 * A choice input's value: its `--<input>` flag, when given, checked against the options the abstract offers, or else
 * the option the person picks from them.
 */
const chooseInput = ({ abstractName, inputName, options, maybeFlag }: {
  readonly abstractName: string;
  readonly inputName: string;
  readonly options: () => e.Effect.fn.Return<ReadonlyArray<string>, string>;
  readonly maybeFlag: e.Option.Option<string>;
}) =>
  e.Effect.gen(function* () {
    const brokenCreateCode = (reason: string) => new BadPreconditionsError({ cause: `Cannot create a package from ${abstractName}: its create code ${reason}`, fix: "" });
    const computed = yield* e.pipe(e.Effect.gen(() => options()), e.Effect.mapError((reason) => brokenCreateCode(`could not list the options for ${inputName}: ${reason}`)));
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
const noWorkspaceGitIdentity = ({ root, reason }: { readonly root: string; readonly reason: string }) => new BadPreconditionsError({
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
      e.Effect.gen(function* () { return yield* (yield* modules.toolState).assertInWorkspace(); }),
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
    const name = yield* e.pipe(e.Effect.gen(() => prompt.ask("Name:")), e.Effect.mapError(noTerminal));
    const email = yield* e.pipe(e.Effect.gen(() => prompt.ask("Email:")), e.Effect.mapError(noTerminal));
    return yield* fromResult(parseGitIdentity({ name, email }), "git identity");
  });
}

/**
 * `jive init` in `directory`: sets up the nearest git repository from there up, or makes `directory` a new one on
 * main when it is in none. Only the legacy authority uses a workspace identity. Organization mode takes both
 * author fields from the selected connection for each repository. It writes local Git config and
 * checks out submodules; the only working-tree files it changes
 * are the .gitmodules already there, whose GitHub URLs it moves to https (Alex, 2026-11-25: "init only if .gitmodules
 * already exists").
 */
function initialize({ directory, maybeGitIdentity, source }: {
  readonly directory: string;
  readonly maybeGitIdentity: e.Option.Option<GitIdentity>;
  readonly source: { readonly _tag: "Load"; readonly access: CheckoutAccess; readonly deferLinks?: boolean } | { readonly _tag: "Init"; readonly authority: GitAuthority };
}) {
  return e.Effect.gen(function* () {
    const git = yield* modules.git;
    const maybeRoot = yield* (yield* modules.toolState).findWorkspaceRoot(directory);
    const root = e.Option.isSome(maybeRoot) ? maybeRoot.value : directory;
    const profile = source._tag === "Init" && source.authority._tag === "Account"
      ? yield* e.Effect.result(e.Effect.gen(function* () { return yield* (yield* modules.accountKey).forWorkspace(); }))
      : undefined;
    const profileIdentity = profile !== undefined && e.Result.isSuccess(profile) ? profile.success.gitIdentity : e.Option.none<GitIdentity>();
    const scope = {
      includeUnconfiguredNested: e.Option.isNone(profileIdentity),
      organization: (source._tag === "Load" ? source.access : source.authority)._tag === "Organization",
    };
    const access = source._tag === "Load" ? source.access : source.authority._tag === "Account"
      ? source.authority
      : yield* prepareOrganizationCheckout({
        authority: source.authority,
        request: { _tag: "Init", root: maybeRoot, scope },
      });
    const selectedIdentity = e.Option.orElse(profileIdentity, () => maybeGitIdentity);
    const settings = access._tag === "Organization" ? access : {
      _tag: "Account" as const,
      gitIdentity: e.Option.isSome(selectedIdentity) ? selectedIdentity.value : yield* workspaceGitIdentityOrAsk(root),
      accountKey: profile === undefined
        ? yield* accountKey()
        : (yield* e.pipe(e.Effect.fromResult(profile), e.Effect.mapError(accountKeyError))).key,
    };
    if (e.Option.isNone(maybeRoot)) {
      yield* git.createRepository(directory);
      yield* e.Effect.log(`Made ${directory} a git repository on branch main`);
    }
    yield* e.Effect.log(`Setting up the workspace at ${root}`);
    const { rewritten, checkedOut } = yield* git.checkOutSubmodulesOverHttps({ root, scope, access });
    const repositories = (yield* git.repositoriesUnder(root, scope))
      .filter(repo => access._tag === "Account" || !access.skippedDirectories.has(repo));
    for (const repository of repositories) {
      yield* git.configureRepository({ repository, settings });
    }
    if (settings._tag === "Account") {
      const identityDescription = e.Option.isSome(profileIdentity)
        ? "the Git identity from your Jive Account Profile"
        : `${settings.gitIdentity.name} <${settings.gitIdentity.email}>`;
      yield* e.Effect.log(`${rewritten} submodule URL${rewritten === 1 ? "" : "s"} moved to https; ${checkedOut} submodule${checkedOut === 1 ? "" : "s"} checked out; ${repositories.length} repositor${repositories.length === 1 ? "y commits" : "ies commit"} as ${identityDescription}, sign${repositories.length === 1 ? "s" : ""} with your Jive account key and fetch and push over SSH through jive's agent`);
    }
    if (source._tag === "Init" || !source.deferLinks) {
      yield* logLinks({ workspaceRoot: root, links: yield* (yield* modules.bun).linkWorkspace({ repositories, scope: LinkScope.Workspace() }) });
    }
    return repositories;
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
function runInThisTerminal({ command, args, cwd }: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
}) {
  return e.Effect.gen(function* () {
    const osPlatform = yield* OSPlatform;
    if (e.Option.isNone(yield* osPlatform.findExecutable(command))) {
      return yield* BadPreconditionsError.commandNotFound(command);
    }
    const { exitCode } = yield* e.pipe(
      e.Effect.gen(() => osPlatform.spawnProcess({ command, args, ...(cwd === undefined ? {} : { cwd }), stdin: "inherit", stdout: "inherit", stderr: "inherit" })),
      e.Effect.mapError(message => BadPreconditionsError.withoutFix(`Failed to run ${command}`, message)),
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
      e.Effect.gen(function* () { return yield* (yield* modules.toolState).assertInWorkspace(); }),
      e.Effect.mapError(BadPreconditionsError.fromNotInWorkspaceError),
    );
    return { workspaceRoot, repositories: yield* (yield* modules.git).repositoriesUnder(workspaceRoot) };
  });
}

/** One line per link made or not made, then a count, so a person sees which packages run their checkout. */
function logLinks({ workspaceRoot, links }: { readonly workspaceRoot: string; readonly links: ReadonlyArray<WorkspaceLink> }) {
  return e.Effect.gen(function* () {
    const rebuild = `run \`bun run jive:cicd:build\` in it, then \`${TOOL_NAME} init\``;
    for (const link of links) {
      const into = `${link.dependency} into ${link.dependent}`;
      yield* e.Effect.log(e.pipe(link.result, LinkResult.$match({
        Linked: ({ target }) => `Linked ${into}: ${path.relative(workspaceRoot, target)} (${link.checkoutVersion}${link.specifierSatisfied ? "" : `, which ${link.dependent}'s pin ${link.specifier} doesn't allow; its CI installs the pin`})`,
        LocalSpecifier: () => `Left ${into}: it asks for ${link.specifier} itself`,
        NotInstalled: () => `Left ${into}: bun install hasn't installed it there`,
        NotBuilt: () => `Left ${into}: ${link.dependency} has no build; ${rebuild}`,
        StaleBuild: ({ builtVersion }) => `Left ${into}: ${link.dependency}'s build is ${builtVersion} and its checkout ${link.checkoutVersion}; ${rebuild}`,
        SameName: ({ directories }) => `Left ${into}: ${directories.map(directory => path.relative(workspaceRoot, directory)).join(" and ")} are both ${link.dependency}`,
      })));
    }
    const linked = links.filter(link => link.result._tag === "Linked").length;
    yield* e.Effect.log(`${linked} workspace link${linked === 1 ? "" : "s"} in place; ${links.length - linked} left as installed`);
  });
}
