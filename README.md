# Jive

Jive is a **developer platform** and an **agentic workflow platform**. It takes the manual steps out of building,
shipping and running software, and the infrastructure behind it. A few ideas run through all of it:

- **Agents in the cloud** (planned). Agentic workflows run on cloud compute with a session Jive gives them, not on a laptop that
  has to stay on.
- **Composable agentic workflows** (planned). A workflow is a package built from steps, and an organization installs the workflows it runs and holds the
  connectors and resources they act on.
- **Minimal configuration.** A package extends an abstract for its kind and gets its pipeline, its config schema and
  its scaffold from it.
- **Composable software.** Packages declare the resources they need instead of sharing code, so independent
  repositories work together without a monorepo.

- **Developer platform:** the `jive` CLI (this repository), the CI/CD pipeline every Jive package runs (its
  [reusable workflow](.github/workflows/reusable-pipeline.yml), contract in [CICD_API.md](CICD_API.md)), and resource
  provisioning, which makes sure every resource a package needs exists in its organization. Calls to organization servers
  derive a separate session token (`jive_org_...`) locally for each organization. Local background workers (`skill-sync-daemon`) talk to
  organization servers through local `jive-daemon` (`ProxyOrganizationWorkerFunction` / `ProxyOrganizationWorkerHttp`,
  gated by executable verification in `peer-program.ts`).
- **Agentic workflow platform:** workflows of agents and code that run an organization's work. A software factory
  is one set of them, binary decompilation another, a business and its operations another.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/jive-platforms-dark.svg">
  <img alt="Organization, the outer circle, holding three separate circles: software factory, binary decompilation, and a business and its operations" src="docs/jive-platforms-light.svg" width="480">
</picture>

## Agentic workflows, not skills

A **skill** is instructions an agent reads: it may follow them, skip a step, or forget them after a long session, and
nothing records whether it did. An **agentic workflow** is a process defined in code: each step is deterministic code
or a call to an agent for one bounded task; triggers (a schedule, a commit, a message, a threshold) start it; its
state is saved at every step, so a failed or interrupted step is retried rather than the whole run; and every step
records its start, end, outcome and cost. What must happen is enforced by the workflow, not hoped for from the agent.

So a business process in Jive is "a running, inspectable, maintainable workflow instead of a fragile chain of manual
procedures" ([architecture §3.3](docs/jive_architecture_discussion.md#33-arbitrary-durable-workflows)), and agents
are called for bounded tasks rather than kept as long-running conversations
([§2.A](docs/jive_architecture_discussion.md#a-workflows-versus-long-lived-claude-channels)). An organization
(`jive-abstract-organization`) installs such workflows directly and holds the connectors, resources and permissions
they act through. Agentic workflows are a package kind (`jive-abstract-agentic-workflow`, whose packages are named
`jive-agentic-workflow-<name>`).

## A marketplace of package kinds

Everything in Jive is an npm package, and **every kind of package is itself a package**: an *abstract*,
`jive-abstract-<kind>`, implements the six CI/CD hooks for that kind, owns its manifest schema, and scaffolds new
packages of the kind. Extending one gives a package a working pipeline with no CI configuration of its own. Kinds
published on npm: `jive-abstract-abstraction` (the abstract every abstract extends), `jive-abstract-library` (npm
libraries and CLIs, this one included), `jive-abstract-backend-convex`, `jive-abstract-app-expo`,
`jive-abstract-app-github-pages`, and the connector kinds below. Anyone can publish an abstract, so the set of kinds
grows like a marketplace. `jive-abstract-docker-image` and `jive-abstract-backend-spacetimedb` are not built yet.

`jive pkg create <kind words…>` creates a package from an abstraction. For example, `jive pkg create library`
resolves `jive-abstract-library`, and `jive pkg create agentic workflow` would resolve `jive-abstract-agentic-workflow`.
Each abstract keeps a working sample package at `src/template/`. Its build uses `jive-abstract-abstraction` to turn
that sample into an `.ejs` template. The abstract's `jive.abstract.replacements` names the literals to replace with
your inputs. Jive uses the workspace build at `packages/<abstract name>/dist/base` when available, otherwise the
latest version on npm. The first log line identifies the source and version.

Pass inputs as `--<input> <value>` or `--<input>=<value>`. Jive prompts for missing inputs and rejects unknown
flags. Each abstract can export `abstractCreate` to compute choices, ask for additional inputs and run a hook in
the new package's folder after Jive writes the files. Select a choice by number at the prompt or pass its exact
name as a flag value. Without that export, all inputs are free text.

Jive reserves `--repository <owner>/<repo>` for the GitHub repository and asks for it if omitted. The package name
comes from the manifest. Once the repository exists, you can [add it to the workspace](#workspace-layout).

Run `jive pkg create` without a kind to choose an abstraction. With [Tab completion](#tab-completion)
enabled, press Tab to see package kinds, input flags and fixed choices. When you select a package, Jive
checks the release and publisher before running its template or hook. Jive refuses deprecated versions and
prints the deprecation message from npm. In a workspace, Jive can use a local build from `packages/<name>/dist/base`.

For an npm download, the CLI unpacks the abstract under `~/.jive/abstracts`, installs its runtime dependencies with
`bun install --production --ignore-scripts --omit=optional --no-cache --cache-dir=<temporary cache>` (with
`BUN_INSTALL_CACHE_DIR` set to the same temporary cache, removed right after install) and removes the temporary copy
when the command ends.

**Connectors** give packages access to resources in outside systems. `jive-abstract-connector` is the shared connector
base, and `jive-abstract-resource-provider` is the abstract every resource provider extends.
Each resource provider defines its resource types and operations: `jive-resource-provider-backend-host`,
`jive-resource-provider-compute`, `jive-resource-provider-domain-host`,
`jive-resource-provider-git-host`, `jive-resource-provider-package-registry`,
`jive-resource-provider-static-site-host`, and `jive-resource-provider-task-board`. A connector implements a provider
for one outside system. An organization chooses the connector that provides each kind of resource.
For example, a package registry connector can create a package on the registry the organization uses.
Public *ecosystem* packages (abstracts, connectors) are shared. A *usage* package consumes them.

### Initializing an organization

```sh
jive org init
```

`jive org init` walks you interactively through initializing a new repository-backed Jive organization:

1. Choose a `git-host` connector (e.g. `github`) and complete its sign-in flow (reusing an active pending connection if one is already open).
2. Choose a writable repository from the connected account (`--repo <owner>/<name>`).
3. Choose the organization name (`--name <org-name>`, defaulting to the repository's `<owner>-<name>` slug).
4. Choose Convex Hosting (`--hosting managed` or `--hosting self-hosted`; self-hosted prompts for `--self-hosted-url` and reads `--admin-key` silently without echoing or logging it).

Every input can be preset as a flag for non-interactive/scripted runs (requiring no TTY):

```sh
jive org init --connector github --repo acme/platform --name acme-labs --hosting managed
```

If stdin is not a TTY and any required flag is omitted, `jive org init` exits with a message listing the missing flags before making server calls.

To render a local organization package template under `packages/` in a workspace, you can also run:

```sh
jive pkg create organization --name acme-infra --organization acme-labs --hosting managed --repository acme/platform
```

The command renders `packages/acme-infra` and creates the Jive organization `acme-labs`. A managed organization
requires an infrastructure repository from a git host. The CLI looks for `acme/platform` among the repositories that
the organization's eligible connector connections list. When exactly one choice matches, Jive verifies the connection's
authority, the immutable IDs of the repository and its owner, the default branch (`main`), and whether another
organization already holds the repository. The CLI prints the repository Jive recorded.

Jive deploys the organization's template after creating its managed server. If Convex confirms the connector query
is missing, the command succeeds and prints the organization's app page. Open it as an owner after setup finishes.
The same page lets you finish when a connector needs sign-in, the repository is missing or several choices match.
Under **Infrastructure repository**, choose a git host connector, enable repositories for the account, and choose
the repository. A refusal, an inconclusive server error or a lost reply exits with status 1. Keep the rendered
package and finish on that page once creation is confirmed.

The abstract's hook calls `JiveAccount.createOrganization` through the daemon's saved session. With
`--hosting self-hosted`, the CLI reads `CONVEX_SELF_HOSTED_URL` and `CONVEX_SELF_HOSTED_ADMIN_KEY` from the environment.
Repository selection applies to managed organizations. If the creation reply itself is lost, check the organization
in the app before retrying. Jive can resume the creating owner's managed allocation under its original name.
The service supplies the hook with the server address. The hook runs in the CLI process and can read its environment.

## No monorepo needed

Jive began as a way to make independent repositories work like a monorepo
([§1](docs/jive_architecture_discussion.md#1-executive-framing)). Each package keeps its own repository, version and
pipeline, and Jive supplies what a monorepo would:

- **One checkout for local work:** `jive init` makes any git repository a workspace and `jive pkg load` adds repos to it as
  submodules at `packages/<package name>` ([Workspace layout](#workspace-layout)), all signing and pushing the same
  way, and the packages in it are linked to each other, so each one runs its workspace dependencies from their
  checkouts while its own lockfile and CI stay as they are ([Workspace links](#workspace-links)).
- **One way to ship:** every repository runs the same reusable pipeline through its abstract, with hook-driven multi-platform build/audit matrices (`jive:cicd:build:plan`), post-matrix artifact assembly, and unified deploy planning (`jive:cicd:deploy:plan`) ([CICD_API.md](CICD_API.md)).
- **No secrets per repository:** the pipeline's deploy job asks `@jive-sh/server` for each secret its package needs
  that the repository doesn't set, signing in with its GitHub Actions ID token, and the server hands over the
  organization's connector credential (`NPM_TOKEN` today) only to the shared pipeline's deploy job on `main` in a
  repository of an organization registered with Jive ([Secret setup](CICD_API.md#secret-setup)).
- **Connectors instead of shared code:** a package declares the resources it needs and the organization's connectors
  provide them, so nothing has to live in the same repository to work together. *Planned:* the code-repository
  resource of the git host provider (`jive-resource-provider-git-host`, GitHub for jive-sh), so a package's repository and
  its URLs come from the organization rather than from paths or a hard-coded host.

## What Jive borrows from Brazil and Version Sets

Amazon builds its services with an internal system called **Brazil**, organised around many small repositories
rather than one. Public descriptions of it are second-hand: a former Amazon build-team engineer's account
([gist, 2017](https://gist.github.com/terabyte/15a2d3d407285b8b5a0a7964dd6283b0)) and
[ByteByteGo's guide](https://bytebytego.com/guides/how-does-amazon-build-system-work/). In them:

- code is broken into **packages**, each team owning its own repositories;
- a **version set** is "a list of package versions that are known to be consistent together", and every build runs
  "in a version set";
- a default version set, **live**, is where anyone publishes, and each team keeps its own version set, so "no one team
  is blocked on" another's builds;
- minor versions are non-breaking, and major versions are "picked up by request only".

Jive takes the same shape: independent packages in independent repositories and, *planned*, **version sets**: a
pinned set of package versions known to work together, built and tested as a whole before it is promoted, with
dependents updated when a dependency publishes and versions derived from API changes
([§15.2](docs/jive_architecture_discussion.md#152-versioning-and-version-sets)). Today each package pins the exact
versions it builds with.

## Install

```sh
bun add -g @jive-sh/jive
```

Installing registers `jive-daemon` to start at login (a LaunchAgent on macOS, a
`systemctl --user` unit on Linux, which starts at boot because the installer turns on `loginctl enable-linger` for
you, a scheduled task on Windows). `jive-daemon` writes its log to `~/.jive/logs/<daemon-id>.log` with copy-truncate
rotation at 10 MiB keeping up to 3 rotated generations (`.log.1` through `.log.3`).

## Commands

Use `jive pkg` to work with packages, `jive user` to manage this machine's session and `jive org` to manage
your organizations. In package commands, `<owner>` is a GitHub user or organization. In organization commands,
`<organization>` is a Jive organization from `jive user whoami`.

This example sets up a workspace in the current directory and loads the GitHub repository `acme/widget`.
The Jive organization `studio` declares `acme` as a Git host organization, and its SSH key has access
to the repository.

```sh
jive user login
jive user whoami
jive org studio connectors
jive init
jive pkg load acme widget
jive pkg on acme widget git -- status --short
```

Jive [finds the organization](#initializing-a-workspace) from the GitHub owner. GitHub decides which
repositories its key can access.

**Upgrading from 0.36.x or earlier?** Run `jive init` in each existing workspace before your next
fetch or push. The standalone `jive-ssh` command has been removed. Initialization updates each
repository's local Git settings to use `jive org <organization> ssh`. Update scripts that called
`jive-ssh` directly too.

Use the CLI installed alongside `jive-daemon` on macOS or Linux for Git host lookups, membership lists
and confirmed sign-out. On Windows the daemon cannot verify the requesting process, so the membership
list is unavailable and the daemon refuses Git host lookups and logout.

Existing scripts can still use the older flat package and account commands. The CLI has no public provisioning command.

| Command | What it does |
| --- | --- |
| `jive user login` | [Sign in](#signing-in) on this machine with your jive.sh passkey. The daemon stores the session. Jive prints your handle and saves it alongside the session. Concurrent sign-ins share one approval request. |
| `jive login --ci` | Start a short-lived organization session for a GitHub Actions job. Run it once before listing connectors or calling an action. See [CI login](#ci-login). |
| `jive user login --cicd` | Sign in to the legacy provisioning pipeline. Connector commands require `jive login --ci`. |
| `jive user logout` | Cancel a pending personal sign-in and remove this machine's personal session and cached SSH public keys, including any left by older versions. The device credential, any CI session and other machines' sessions stay intact. |
| `jive user whoami` or `jive whoami` | Print your handle, then your organizations in alphabetical order with your teams in parentheses, for example `acme (admin, engineering)`. An organization shows `(no teams)` if you belong to none there or `(teams unavailable)` if its server cannot answer. An empty organization list reads `No organizations`. If Jive cannot confirm membership, it prints `Organizations unavailable`. A confirmed session extends by one day. Offline, Jive prints the saved handle followed by `(not confirmed: can't reach Jive's server)`. The exit code is 0 for a session, 3 when signed out and 1 during sign-in or if the check fails. |
| `jive init` | [Initialize a workspace](#initializing-a-workspace). Set the [Git identity](#git-identity), configure SSH and signing for each GitHub origin, update submodule URLs, check out missing submodules and [link packages](#workspace-links). A fresh workspace without an origin gets only the Git identity. |
| `jive pkg load <owner> <repo>` | [Load a GitHub repository](#loading-a-repository) with the key of the Jive organization that declares `<owner>`. In a workspace, add it as a submodule under `packages/`. Elsewhere, clone it into `./<repo>`. |
| `jive pkg create [<kind…>] [--repository <owner>/<repo>] [--<input> <value>…]` | Create a package from an abstraction under `packages/<package name>`. Omit the kind to choose one. Jive asks for missing inputs, pins the abstraction's version and refuses to overwrite an existing directory. See [package kinds](#a-marketplace-of-package-kinds) and [initializing an organization](#initializing-an-organization). |
| `jive pkg unload <owner> <repo>` | [Unload a clean submodule](#unloading-a-repository) and restore registry copies in its dependents. Git keeps the submodule database. |
| `jive pkg on <owner> <repo> <command> [-- <args…>]` | Run a command in a loaded checkout and return its exit code. Put `--` before the command's own flags. Tab completes loaded GitHub owners and repositories for `on` and `unload`. |
| `jive daemons` | List Jive-based daemons registered on this machine, including each daemon's status, executable and log. Jive first removes broken registrations and orphaned daemon logs from `~/.jive/logs/`. If a package with a broken registration is still installed, Jive names the package to reinstall. |
| `jive upgrade` | Install `@jive-sh/jive@latest` with the package manager that installed Jive. |
| `jive org init [--connector <system>] [--repo <owner>/<name>] [--name <org-name>] [--hosting <managed\|self-hosted>] [--self-hosted-url <url>] [--admin-key <key>]` | [Initialize a new Jive organization](#initializing-an-organization) backed by a `git-host` repository. Prompts interactively for any omitted input (reading self-hosted admin keys without echoing); pass all required flags to run non-interactively without a TTY. |
| [`jive org <organization> ssh [options] <destination> [command…]`](#using-an-organization-key-outside-git) | Connect over SSH with the organization's key. Git uses this command for fetches and pushes. |
| `jive org <organization> workflows` or `jive org <organization> workflow list` | List installed workflows. |
| `jive org <organization> workflows <name>` or `jive org <organization> workflow <name> get` | Show a workflow’s installation status and indexed inputs. Use `--input <field>` to inspect one input or `--input <field>=<choice>` to check a fixed choice. Neither command runs the workflow. |
| `jive org <organization> two-factor list` | Show pending requests you can review, including the action, target, change and time remaining. Sign in as a person outside CI. |
| `jive org <organization> two-factor deny <challenge-id>` | Deny one pending request. Use the ID from `two-factor list`. If the server does not confirm the result, check the list again. |
| `jive org <organization> connectors [--json]` | List installed connectors, their active `<connector>.<id>` connections and the default connection for each provider. Pass `--json` to print the full `connectors:discover` response on stdout. |
| `jive org <organization> connect <connector> [<id>] [--input <key=value>…] [--resource <provider>.<resource>…]` | Connect an account as `<connector>.<id>`. The default ID is `default`. If installation is needed, `connectors:connect` queues `jive-connector-<connector>` and reports the package, version, commit and repository. Run the command again after deployment. For device sign-in, Jive prints the verification URL and user code and polls `connectors:pollConnect` for approval. Only owners can connect accounts. |
| `jive org <organization> disconnect <connector>[.<id>] [--forget-unreadable]` | Disconnect one active account through `connectors:disconnect`. If multiple accounts match the connector, give the full `<connector>.<id>`. Only owners can disconnect accounts. |
| `jive org <organization> on <resource-provider>.<resource> <action> [--connector <connector>.<id>] [--workflow <workflow>] [--input - \| --input @<path> \| --<field> <value>…]` | Dynamically fetches live connector schemas through `connectors:discover`, validates `<resource-provider>.<resource>` and `<action>` (standard CRUD `create`/`get`/`list`/`update`/`remove` and declared operations including `authorizeAt: "createdIn"` such as `ingestBatch`), coerces typed `--<field> <value>` flags (plus inline JSON, `@<path>`/`@-`, and `--input -` stdin JSON), and calls `connectors:on`, printing clean JSON on stdout. Rejects caller-supplied `connection` and `caller` fields. Tab completion dynamically completes organizations, `<resource-provider>.<resource>`, `<action>`, `--<field>` flags, and `--connector <connector>.<id>` filtered to connections implementing `<resource-provider>`. |

Before each git or bun command whose output you see, jive prints the command itself on stderr, in teal when stderr is
a terminal and `NO_COLOR` is not set to a value, as a shell command you could paste and run from where you ran jive:
`-C <folder>` (git) or `--cwd <folder>` (bun) when it runs elsewhere, and each `-c key=value` on a line of its own:

```
git \
  -c 'core.sshCommand=/home/ada/.bun/bin/jive org studio ssh' \
  -c ssh.variant=ssh \
  -c url.git@github.com:.insteadOf=https://github.com/ \
  clone https://github.com/acme/widget /home/ada/src/widget
```

`--help`, `--version` and Tab completion (`jive --setup-completion`) work as for every command built with
`jive-abstract-library`'s `Cli`.

Jive also installs [`jive-ssh-sign`](src/entrypoints/jive-ssh-sign.ts) as Git's SSH signing program.
For `-Y sign`, Git supplies the organization's managed public key file with `-f`. Verification runs
without a Jive session.

## Tab completion

Run `jive --setup-completion` and start a new shell. Try pressing Tab after each space in these examples.

```sh
jive pkg create
jive org my-org connect
jive org my-org workflows
```

Tab reads a local snapshot from `jive-daemon`. It never waits for npm, the core server or an organization.
Every five minutes the daemon refreshes public package metadata from Jive and saves it in
`~/.jive/completion-index.json`. A new machine may have no package suggestions until the first refresh.
The index includes published input names, types and fixed choices that Jive can read without running package code.
You still supply free text and values calculated at runtime.

The daemon refreshes your organizations, installed connectors and workflows separately. They stay in memory,
expire after 15 minutes without a successful refresh and clear when you switch accounts or sign out.
Installed connector definitions take precedence. If the index lacks the installed workflow version,
Jive omits its input suggestions. Running a command still checks your access with the organization.

## Workspace layout

A workspace is the nearest Git repository above or including the current folder. Jive looks for
`.git`, which can be a directory or a file in a submodule or worktree. Inside a submodule, that submodule
is the workspace. To work in an outer repository, `cd` there first.
`jive init`, `jive pkg load`, `jive pkg unload`, `jive pkg on`, `jive pkg create` and Tab
completion all use this rule. Each repo `jive pkg load` adds is a submodule at `packages/<its package.json name>`, the one
layout tools built on jive rely on: `@jive-sh/jive` at `packages/@jive-sh/jive`, `jive-abstract-library` at
`packages/jive-abstract-library`. There is no option to put a repo elsewhere. A repo without a package.json naming its
package can't be loaded, and a checkout of the repo somewhere else under `packages/` is refused with the `git mv` that
puts it in place. `jive pkg unload` and `jive pkg on` find a loaded repo by the GitHub URL in the workspace's `.gitmodules`.

### Initializing a workspace

Run `jive init` from the workspace root. Outside a Git repository, Jive creates one on branch `main`.
A new workspace without an `origin` gets only the [Git author name and email](#git-identity).
After adding a GitHub origin, run `jive init` again to configure SSH and signing.

```sh
git remote add origin https://github.com/acme/workspace
jive init
```

For each repository, Jive reads the GitHub owner from its single `origin` URL. For a missing submodule,
Jive reads the owner from that submodule's URL in `.gitmodules`. Each checkout can use a different
organization's key, even when one checkout is nested inside another.

The daemon asks each of your Jive organizations' servers which Git host organizations it declares.
For `acme/workspace`, exactly one server must declare a `git-host` resource of type `organization`
with ID `acme`. The entire ID must match, ignoring case. The Jive organization itself can have a
different name, such as `studio`. If no organization matches, more than one matches or a server
cannot answer, Jive stops. Check your memberships with `jive user whoami` and the declarations and
availability of those organizations' servers before retrying.

Jive rewrites GitHub URLs in existing `.gitmodules` files at every depth to
`https://github.com/<owner>/<repo>`, syncs them and checks out
missing submodules over SSH. It leaves checked-out submodules at their current commits.

For a repository whose owner resolves to `studio`, Jive sets the following local Git settings.

- For commits, `user.signingKey` points to `~/.jive/ssh/orgs/studio.pub`. Git signs through `jive-ssh-sign`
  with `gpg.format=ssh`, `commit.gpgSign=true` and `gpg.ssh.program` set to that executable.
- For fetches and pushes, `core.sshCommand` runs `jive org studio ssh`. Jive sets
  `ssh.variant=ssh` and `url."git@github.com:".insteadOf "https://github.com/"`.

Git can use these settings in a new shell. To inspect them, run `git config --local --get user.signingKey`
and `git config --local --get core.sshCommand` in the checkout.

### Loading a repository

Give the GitHub owner and repository as separate words. Jive looks up the owner using the same
[organization declarations](#initializing-a-workspace) as `jive init`.

```sh
jive pkg load acme widget
```

In a workspace, Jive checks the root's Git identity first. If it is missing, run `jive init`. Jive clones the
repository or adopts an existing checkout whose remote matches, keeping its uncommitted work. It stages only
the new submodule entry and its Git link. Other edits to `.gitmodules`, including URL changes, stay unstaged.
Jive makes no commit.

Before Bun runs, Jive links [matching workspace dependencies](#workspace-links) so you can load a package
that depends on an unpublished version. Bun installs dependencies only in the loaded checkout. Jive then
links installed packages in both directions and runs `jive init` in the checkout with the workspace's Git
identity. Run `jive pkg load` again to repeat these steps in the same checkout.

Outside a repository, Jive clones into `./<repo>` and initializes that checkout, asking for a Git identity if
its local config has none.

### Unloading a repository

Run `jive pkg unload acme widget` from the workspace. Review staged changes to `.gitmodules` and the package path first.
A fresh `jive pkg load` stages both entries. Commit the changes you intend to keep before unloading. Check the checkout
with `git status --ignored`. Move files you need to keep outside the checkout, including ignored files. Jive refuses to remove a checkout with
untracked or ignored files, including files in `node_modules`. An empty `node_modules` directory is safe to leave in place.

Jive prepares a registry copy for each package that links to the checkout. It checks that it can create
directory links before replacing any of them. After the swap, Jive rechecks the checkout and asks Git
to remove it without force. On success, Git stages removal of the submodule and keeps its Git database.

#### Recovering from an interrupted unload

**If preparation failed**, the checkout, Git metadata and dependency links are unchanged. Review any
`.jive-prepare-…` folder Jive reports and save changes you need. Its `.npmrc` and `bunfig.toml` may be links
to the dependent package's settings. Editing them can change that package's configuration. Fix the install
or directory link error and retry. Jive starts fresh and ignores old preparation folders.

**If Jive stopped while replacing links or Git refused removal**, keep every reported `.jive-unload-…`
folder in place. Jive tries to undo earlier replacements when a later step fails. Check each affected
package before retrying.

1. Save changes outside the workspace. Inspect the dependency path in `node_modules` and the recovery
   folder's `replacement` and `rollback` entries. A changed file can be in any of these locations.
2. Check the workspace with `git status` and `git diff --cached`. Verify that the checkout still exists
   and that the staged and working copies of `.gitmodules` agree with its location. Stop if the checkout
   or its registration is missing or inconsistent.
3. Compare the checkout's package name with the dependency in the dependent package's `package.json`.
   Compare the dependency version with the one in the recovery folder's `package.json`. Resolve any relative
   target of the saved link, `original`, from its original directory in `node_modules`. For a build link,
   verify the checkout's `dist/base` before restoring it.
4. If the dependency path is vacant and its parent directories are intact, retrying `jive pkg unload acme widget`
   can recreate a single unambiguous relative link directly to the checkout. The package name and version
   requirement must still match, and there must be no `rollback` entry. **Jive stops after recreating the link.**
5. If `original` is missing, `rollback` exists or the path is occupied, review the files manually. Never overwrite
   an existing entry. Restore a missing link only at a vacant path and only if you can verify its target.
   If you cannot identify the target, keep the checkout and recovery folder intact.

Once every dependency link resolves to the intended package and the Git state is consistent, move the
recovery folders outside the workspace and retry the unload.


## Git identity

Set your Git username and email in Account › Profile. When both are set, `jive init` applies them without asking
for an identity. Run it again in a workspace to apply the current profile to future commits. It configures the
workspace root, its submodules, and nested clones already configured by Jive, using their local Git config
(`user.name` and `user.email`). It leaves other repositories, global config, and existing commits alone.

If either field is unset or Jive cannot read the profile, `jive init` uses the root's local identity. When the root
has no complete identity, it asks for the name and email in a terminal. Without a terminal, it exits before
changing the workspace. To choose an identity in this mode, set both values in the root with `git config --local`
and run `jive init` again. `jive pkg load` copies the workspace identity into the repo it adds.

## Workspace links

Each repository in the workspace whose `package.json` declares a name is a member. Jive creates a relative
symlink at `node_modules/<name>` in the consuming package. Linking leaves `package.json` and `bun.lock`
unchanged. Each repository still uses its own pins in CI.

- **Before installation**, `jive pkg load` links required dependencies in `dependencies` and `devDependencies`
  only if the checkout version satisfies the declared range. For each linked package, Jive follows only its
  runtime dependencies (`dependencies`) and applies the same rule at each step. Jive passes direct links to
  `bun add --no-save` so Bun skips the registry for those packages and uses the lockfile for the rest.
  Without direct links, Jive runs `bun install`.
- **After installation**, Jive can replace an installed copy with a workspace link even if the checkout
  version falls outside the declared range. Jive reports the mismatch. If Bun can't install the requested
  version, the load stops before this step.
- **To refresh links across the workspace**, run `jive init` at the root. Jive applies the same rules to
  missing and installed packages without running Bun. Run `jive init` again if `bun install` or `bun add`
  restores registry copies.

```
$ jive init
…
Setting up the workspace at /home/ada/monorepo
…
Linked effective-modules into @jive-sh/jive: packages/effective-modules/dist/base (0.3.6)
Left jive-abstract-library into @jive-sh/jive: jive-abstract-library's build is 0.7.0-local and its checkout 0.13.1; run `bun run jive:cicd:build` in it, then `jive init`
1 workspace link in place; 1 left as installed
```

- **When Jive skips a link.** Jive leaves missing optional and peer-only dependencies to Bun. It keeps explicit
  `link:`, `file:`, `workspace:` and `portal:` paths and skips names shared by multiple workspace members.
- **Builds.** Jive links to the checkout if its `package.json` declares `exports`, `main` or `module`.
  Otherwise, Jive links to `dist/base` only if the build matches the package name and checkout version.
  A local build can have the `-local` suffix. If the build is missing or stale, run `bun run jive:cicd:build`
  in the dependency, then run `jive init` at the workspace root.
- **Shared peers.** A linked package resolves its own imports from its checkout, so a peer it shares with the
  dependent (`effect`) is a second copy there. TypeScript needs `"preserveSymlinks": true` in the dependent's
  tsconfig to type-check against one copy, as jive's has. At run time Bun loads both copies unless it runs with
  `NODE_PRESERVE_SYMLINKS=1` (or `bun --preserve-symlinks`), and values of one copy can fail in the other: a schema
  from a linked `jive-abstract-abstraction` build decoded with jive's own `effect` rejects a valid manifest. Run jive's
  tests and source as `NODE_PRESERVE_SYMLINKS=1 bun test src` while such a package is linked.

Why not bun's own mechanisms: a root `workspaces` list links a member only when its version satisfies the dependent's
range (a pin of `0.3.6` against a checkout at `0.3.7` installs the registry copy), and a `bun install` run inside a
member then writes the root lockfile instead of the member's own. `bun link` registers each package in bun's global
folder, where it replaces any globally installed package of the same name (a checkout of jive would replace the jive
you run), and its links are undone by the same `bun install`.

## CI login

In a GitHub Actions job with `id-token: write`, set `JIVE_ORGANIZATION` to the organization name and
`JIVE_ORGANIZATION_HTTP_URL` to its HTTPS Convex site origin, such as `https://acme-org.convex.site`.
Pin both values in the trusted workflow. Anyone who controls the destination can receive the job's ID token.

```sh
jive login --ci
jive org "$JIVE_ORGANIZATION" connectors
```

Login sends one GitHub ID token to the organization. On a POSIX runner, Jive saves the session in
`$RUNNER_TEMP/.jive-ci/session.json` with mode `0600`. Other steps in the same job can use it until it expires.
Run `jive init` and `jive pkg load` outside CI. They configure a person's Git identity and signing key.
Keep the runner's temporary directory private and out of caches and artifacts. The organization chooses the
workflow binding. If the session expires, run `jive login --ci` again before retrying the command.

## Signing in

Only `jive-daemon` signs a machine in to Jive. `jive user login`, a `jive` command that needs a session, and any program
that runs one of them ask the daemon on its socket, `~/.jive/jive-daemon.sock`
(`StartSignIn`), and the daemon:

1. Gets the connecting process from the socket (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` on macOS). For the approval
   page and phone notification, the daemon reads up to eight executable names from the operating system, oldest parent
   first (`zsh › bun › jive`). It skips command-line arguments and script names. See
   [how the daemon identifies programs](src/modules/caller-chain/program-names.ts).
2. When a request is already waiting, adds that program to it on the server and answers with the same page, so the
   person gets one prompt naming every program. Otherwise it opens a request at `@jive-sh/server`'s
   `POST /sign-in-requests`, naming the machine by its key and the name its operating system gives it, and signing the
   request with the machine's key. It names the session it last held, even an expired one, so the server pushes the
   request to that account's phones.
3. Claims the request every 2 seconds, each claim signed with the machine's key, until the person approves it with
   their passkey; then stores the session in `~/.jive/session.json`. The program that asked waits for that
   (`AwaitSignIn`) and reads the session from the file.

The phone's notification and the approval page show the programs, the machine's name, whether the account trusts the
machine, and the address the request came from. "Trust this machine" on the approval page names the machine and marks
it trusted; trust is only a label, and every sign-in still needs the passkey.

**The daemon says which computer the session is on,** so the account's list of linked devices on jive.sh shows it by name
and as in use: when it starts and every 10 minutes while a session is stored, it sends `@jive-sh/server`'s
`POST /computer-check-in` the machine's public key, where that key is kept and the name its operating system gives it,
signed with the machine's key together with the session ([`src/modules/machine-check-in`](src/modules/machine-check-in)).
A successful check-in extends the session to one day after the check-in. The daemon records a failed check-in in its log.

**The machine's key** is an ECDSA P-256 key the daemon makes the first time it signs in or checks in, in the machine's own hardware
where it has some, so it can sign but can never be read out, even by the daemon
([`src/modules/machine-identity`](src/modules/machine-identity)):
- **On a Mac with a Secure Enclave,** in the Secure Enclave, through `jive-secure-enclave`
  ([`native/secure-enclave/main.swift`](native/secure-enclave/main.swift)), a Swift helper jive's build makes on macOS and
  ships in `native/bin`. npm publishes it without its executable bit, so the daemon runs an owner-only copy,
  `~/.jive/bin/jive-secure-enclave`, made again whenever the shipped one changes. `~/.jive/machine-key.secure-enclave`
  holds only a handle that Mac's Secure Enclave can use.
- **On Linux with a TPM** the person can open (`/dev/tpmrm0`, usually through the `tss` group) and `tpm2-tools`
  installed, in the TPM. `~/.jive/machine-key-tpm/` holds only the blobs that TPM wrapped.
- **Elsewhere,** or when the hardware won't make a key, in `~/.jive/machine-key.json` (owner-only).

A key already in hardware is always used. A machine whose key is still a file gets a hardware key the first time
hardware is there, so its key name and trust change once. Only that machine can claim a session its request opened.

A daemon restart drops a sign-in still waiting, because the claim secret is kept in memory only.
The saved session file is owner-only. A passkey session expires after a day of inactivity. A pipeline session
from `jive user login --cicd` lasts an hour and cannot sign with an organization's SSH key.

## How signing works

The organization keeps its SSH private key on its own server. Your machine caches the public key at
`~/.jive/ssh/orgs/<organization>.pub`. Signing and connecting require OpenSSH (`ssh` and `ssh-keygen` on
`PATH`), a running `jive-daemon` and a signed-in user with access to the organization's key. GitHub must
recognize that key for SSH access and for commit verification. Jive needs no GitHub token for these operations.

1. For a connection, the organization comes from [`jive org studio ssh`](src/modules/ssh-wrappers/ssh.ts).
   For a commit, Git passes the repository's `user.signingKey` to [`jive-ssh-sign`](src/entrypoints/jive-ssh-sign.ts)
   as `-f`. The [signing helper](src/modules/ssh-wrappers/organization.ts) identifies the organization from
   that file's path. Neither command uses an environment variable or a machine default to select the organization.
2. The wrapper checks your session with `jive-daemon` over `~/.jive/jive-daemon.sock` and requests the
   organization's public key. The daemon derives a per-organization session token locally and
   reads the key from `keys:sshPublicKey` on the organization's server.
3. OpenSSH requests a signature through `~/.jive/signing-agent.sock`. The [agent](src/modules/signing-agent/impl.ts)
   lists cached organization keys. It accepts a request only when the key matches exactly one organization
   and asks that organization's server to sign through `keys:signWithSshKey`.

For a connection or signature, the wrappers require a confirmed session before starting OpenSSH. Run `jive user whoami` to check
the session and `jive user login` if it has ended. If the daemon is unavailable, `jive daemons` shows its status
and log. `jive upgrade` registers and starts it again. A client talking to the agent directly sees only
`agent refused operation` on refusal.

Jive keeps Git settings local to each repository and leaves `~/.ssh` untouched.

## Using an organization key outside Git

To connect to a server that accepts the organization's key, select the organization for the command.

```sh
jive org studio ssh user@host
```

Jive passes `-F none`, `IdentityAgent=~/.jive/signing-agent.sock`, `IdentityFile=~/.jive/ssh/orgs/studio.pub`,
`IdentitiesOnly=yes`, `PKCS11Provider=none` and `SecurityKeyProvider=none` to `ssh` before your arguments. If you
pass `-i`, `-F`, `-o IdentityFile`, `-o IdentityAgent`, `-o IdentitiesOnly`, `-o CertificateFile`,
`-o PKCS11Provider` or `-o SecurityKeyProvider`, Jive exits with status 255 before contacting the daemon or starting
`ssh`.

Forwarding the agent with `-A` or
`-o ForwardAgent=yes` lets the remote host request signatures with any organization key the agent lists.
`-G` prints the SSH configuration without contacting the daemon.

### Why `jive org <organization> ssh` ignores `~/.ssh/config`

OpenSSH parses CLI `-o` options *before* reading `~/.ssh/config` and `/etc/ssh/ssh_config`, and `IdentityFile` is
**cumulative**: every matching `IdentityFile` in `~/.ssh/config` (or the system config) is appended after CLI
`-o IdentityFile=...` — even when `-o IdentitiesOnly=yes` and `-o IdentityFile=none` are passed. Without `-F none`,
if an organization's SSH key is not accepted by a host (for example, an unregistered organization key on
`github.com`), OpenSSH silently falls through to another `IdentityFile` in `~/.ssh/config` (such as a personal or
work GitHub key) and authenticates as the wrong account.

Passing `-F none` (OpenSSH's cross-platform sentinel on Linux, macOS, and Windows that skips both `~/.ssh/config`
and `/etc/ssh/ssh_config`), together with `-o PKCS11Provider=none` and `-o SecurityKeyProvider=none` alongside
`IdentityAgent`, `IdentityFile`, and `IdentitiesOnly=yes`, guarantees that only the selected organization key
through Jive's signing agent is ever offered.

**Intentional trade-off:** `-F none` also skips non-identity `~/.ssh/config` settings such as `Host` aliases,
`ProxyJump`, and custom `Port` or `User` entries. Pass those explicitly on the command line instead (for example
`-p 2222`, `-J bastion`, or `user@host`). Skipping the config files avoids fragile `~/.ssh/config` parsing or
rewriting (`Include` and `Match` blocks) and preserves strict organization identity isolation, so `-F none` should
not be removed.

To use the same key from an OpenSSH client that reads `~/.ssh/config`, add a host entry after the
daemon has cached the organization's public key.

```
Host myserver
  HostName host
  User user
  IdentityAgent ~/.jive/signing-agent.sock
  IdentityFile ~/.jive/ssh/orgs/studio.pub
  IdentitiesOnly yes
```

To sign a file, pass the managed public key file for the organization.

```sh
jive-ssh-sign -Y sign -f ~/.jive/ssh/orgs/studio.pub -n file release.tar
```

This writes `release.tar.sig`. To verify it, use `ssh-keygen -Y verify` with an `allowed_signers` file.
Signing requires exactly one `-f` with the path to a managed organization public key. Jive refuses
missing or repeated keys and paths outside `~/.jive/ssh/orgs/`. Both commands exit 255 on refusal and
otherwise return the OpenSSH command's exit code.

### Test coverage

[`src/ssh.test.ts`](src/ssh.test.ts), [`src/organization-ssh.test.ts`](src/organization-ssh.test.ts),
[`src/modules/ssh-wrappers/through-agent.test.ts`](src/modules/ssh-wrappers/through-agent.test.ts),
[`src/modules/signing-agent/signing-agent.test.ts`](src/modules/signing-agent/signing-agent.test.ts) and
[`src/workspace-cutover.test.ts`](src/workspace-cutover.test.ts) use a scratch home and local test servers.

- `jive org studio ssh` connects to a local sshd with the organization's key and passes Git's `-o SendEnv=GIT_PROTOCOL`
  and ssh's exit code through. `jive-ssh-sign -Y sign` signs through the agent. Verification, key lookup and
  key generation pass through to `ssh-keygen` without asking the daemon.
- The wrapper tests cover missing keys, ignored environment variables, unexpected key files, explicit SSH
  identity/config/provider options, agent forwarding, `-G` config isolation against a `~/.ssh/config` with another
  `IdentityFile`, and refusals when the session or daemon is unavailable.
- `jive user whoami` reports the account, organizations and teams, including empty and unavailable lists
  ([user command tests](src/user-commands.test.ts)).
- Upgrading from 0.7.0 ([`src/upgrade-from-0.7.0.test.ts`](src/upgrade-from-0.7.0.test.ts)): the built installer removes the
  `jive-signing-agent` and `jive-extension-daemon` registrations and stops them, and `jive-daemon`, registered in their
  place, waits for them to exit and serves both sockets. The service manager is a fake that, like launchd's `bootout`,
  returns before a stopped daemon has exited; the test needs `bun run jive:cicd:build` first, and CI runs it.
- The agent refuses a sign request with no session, and one whose session the server has ended, without opening a
  sign-in; an unreachable server fails a sign request without asking the server a second time.
- After `jive init`, a commit is signed through `jive-ssh-sign`, verifies, and is pushed through `jive org <organization> ssh` to the
  sshd.
- In a fresh folder without an origin or a global Git identity, `jive init` asks for the author name and
  email and sets them locally without choosing a signing key.

These tests use local servers. They do not cover the manual `~/.ssh/config` entry or Linux.

## The daemon API socket

`jive-daemon` serves its local API on `~/.jive/jive-daemon.sock` (owner-only, `0o600`), using the same session
`jive user login` keeps in `~/.jive/session.json`. On startup it also removes any stale Chrome or Chromium native-messaging
host manifest (`sh.jive.daemon.json`) left behind by earlier versions of `jive-daemon`.

### The protocol

[`src/modules/extension-daemon/protocol.ts`](src/modules/extension-daemon/protocol.ts) is the one definition. Every
request carries `protocolVersion`, and a mismatch is refused with which side to upgrade.

| Request | Response |
| --- | --- |
| `ProxyOrganizationWorkerFunction { organization, kind, path, argsJson }` | `ProxiedWorkerFunction { status, bodyJson }` or `Refused { reason }`. Only the installed skill-sync daemon is answered, decided from the connected process before reading the session ([peer-program.ts](src/modules/caller-chain/peer-program.ts)). Resolves `organization`'s deployment URL, derives a per-organization `sessionToken` (`jive_org_...`) locally inside `jive-daemon`, injects it into allowlisted worker Convex functions (`workers:*`, `workflowComments:comment*`), and returns the raw status and JSON body without ever exposing credentials. |
| `ProxyOrganizationWorkerHttp { organization, method, pathAndQuery, contentType?, bodyBase64? }` | `ProxiedWorkerHttp { status, contentType?, bodyBase64 }` or `Refused { reason }`. Only the installed skill-sync daemon is answered. Proxies allowlisted `.convex.site` worker HTTP routes (`/worker/files`, `/worker/feedback`, `/worker/feedback/retract`) for `organization` with `Authorization: Bearer <derivedOrgToken>`, never returning credentials. |
| `AwaitOrganizationWorkerQuery { organization, path, argsJson, skipJson?, waitSeconds }` | `WorkerQueryAnswer { valueJson }`, `WorkerQueryWaitEnded`, or `Refused { reason }` (0.48.0). Only the installed skill-sync daemon is answered, decided as for `ProxyOrganizationWorkerFunction`. The daemon watches one allowlisted worker query (`workers:waiting`) of `organization`'s deployment live, over Convex's WebSocket client, with the locally derived per-organization `sessionToken`. It answers the first answer that differs from `skipJson`, as JSON, or `WorkerQueryWaitEnded` once `waitSeconds` pass (10 minutes at most) or a newer wait replaces it. It holds one wait per organization and program, and the subscription ends with the wait: answered, run out, replaced, or its connection closed. It keeps only the newest answer while it waits. An answer that holds a credential is refused. skill-sync asks again after each answer, so a session that expired during a wait is refused within 10 minutes, the longest a wait lasts. |
| `GetSession` | `SignedOut`, `SigningIn { loginUrl, expiresAt, approvalDevices }`, `SignedIn { username, expiresAt, confirmedByServer, unreachableServerUrl }`, or `Failed { message }` when the server refused to check the session. `confirmedByServer` is false when the server could not be reached: `username` and `expiresAt` are then the ones saved at the last check, and `unreachableServerUrl` names the server. `jive org <organization> ssh` and `jive-ssh-sign` send it on the daemon socket directly. |
| `WhoAmI { includeOrganizations? }` | As for `GetSession`, with a one-day renewal when the server confirms a personal session. Both forms of `whoami` set `includeOrganizations` to `true`. For the installed CLI, the daemon adds `organizations` to `SignedIn` when it can confirm memberships for the same personal session. An empty array means no memberships. An absent field means the list is unavailable. Each successful `teams:myTeams` query adds an `{ organization, teams }` entry to `organizationTeams`. A missing entry means the team list is unavailable. |
| `StartSignIn` | `SigningIn`, or `SignInFailed { reason }` when Jive can't be reached. Opens this machine's sign-in request, or adds the asking program to the one waiting (see Signing in). `jive user login` sends it on the daemon socket directly. |
| `AwaitSignIn` | `SignInFinished` once the sign-in under way stored its session, or `SignInFailed { reason }`. |
| `GetCompletions { organization? }` | `Completions { snapshot }` returns the local public index and, for a verified CLI with a current session, organization suggestions. |
| `SignOut` | `SignedOut` after cancelling any pending personal sign-in and removing this machine's personal session, or `Failed { message }` if removal fails. This request leaves cached SSH keys in place. |
| `SignOutAndConfirm` | `jive user logout` also clears the cached Jive SSH public keys and requires `SessionRemoved { sshKeyCacheCleared: true }`. The daemon accepts this request only from the installed CLI. |
| `GetNpmConnectionReadiness` | `Ready` or `NotReady { reason }`. |
| `PostNpmCredential { credential: { npmUser, token } }` | `Posted` or `Refused { reason }` |
| `ListConnectable { system: "github" }` | `Connectables { organizations }` lists the organizations the account's GitHub sign-in can serve. |
| `ConnectSystem { system: "github", oneTimeCode }` | `SystemConnected { account, previousNotEnded? }` or `SystemNotConnected { reason }`. Jive derives the eligible organizations from the session. |
| `AnswerSecurityKey { kind, organization, challenge, rpId, origin, crossOrigin, allowCredentials? }` | `SecurityKeyAnswer` or `SecurityKeyRefused { reason }`. `kind` is `create` or `get`, targeting `organization`'s Convex server via a locally derived per-organization `sessionToken`. `challenge` is the page's challenge, base64url. The answer's byte strings are standard base64: `credentialId`, `clientDataJSON`, `authenticatorData`, plus `attestationObject` on `create` only (`keys:createPasskey`, `fmt: "none"` with no signing) and `signature` on `get` only (raw ECDSA `r‖s` from `keys:signPasskeyAssertion` over `authenticatorData ‖ sha256(clientDataJSON)`). On `get`, the daemon first checks `keys:lookupPasskey` and refuses when unregistered or when a non-empty `allowCredentials` does not include the organization's `credentialId`, so personal passkeys fall through untouched. Called directly on `~/.jive/jive-daemon.sock` (for example by automated browsers). |
| `ResolveGitHostOrganization { owner }` | `GitHostOrganization { organization }` or `Refused { reason }`. For the installed CLI, the daemon reads `organizations:list` with the signed-in user's session and checks each server's `connectors:discover` declarations. It requires one matching Jive organization and the same user session throughout the lookup. |
| `GetOrganizationSshPublicKey { organization }` | `OrganizationSshPublicKey { organization, publicKey, publicKeyFile }` or `Refused { reason }`. Queries `keys:sshPublicKey` on `organization`'s Convex server via a locally derived per-organization `sessionToken` and caches the OpenSSH public key at `~/.jive/ssh/orgs/<organization>.pub`. |
| `Provision { kind, instance, repositoryOwner, repositoryName, environment? }` | `ProvisionReady { instanceId, outputs }`, `ProvisionInProgress { retryAfterSeconds }`, `ProvisionPersonNeeded { reason, url }`, `ProvisionPasskeyApproval { reason, url, rpId, passkeyId? }` or `ProvisionRefused { reason }`. The daemon retains this request for compatible clients and asks the server with this machine's session. `outputs` may hold a credential, so the daemon answers only the `jive` installed beside it, decided from the connected process itself: its executable is that file (device and inode) and its first argument, as the kernel holds it, names `jive` ([peer-program.ts](src/modules/caller-chain/peer-program.ts)). Any other program, including one that can't be read, is refused before the session is read. A daemon run from source looks for `jive` beside its `bun`, and refuses every program when there is none. Windows refuses every program. |
| `CreateOrganization { name, convexServer }` | `OrganizationCreated { url }` or `OrganizationRefused { reason }`. The installed jive asks after rendering an organization package. `convexServer` is `{ hosting: "managed" }` or `{ hosting: "selfHosted", url, adminKey }`. The daemon applies the same installed-jive peer check as `Provision`, before reading the session, and calls `organizations:create`. A successful reply contains the server address. If the reply echoes a submitted credential, the daemon returns a generic refusal. |
| `DescribeMachine` | `MachineDescribed { publicKey, keyStorage, osName }`: this machine's key, the one Jive's own machine sign-in names. `publicKey` is base64url of the raw uncompressed P-256 point (65 bytes); `keyStorage` is `secure-enclave`, `tpm` or `file`. Any program may ask: the public half is no secret. |
| `SignAsMachine { program: "skill-sync", message }` | `MachineSigned { signature }` or `Refused { reason }`. The key's ECDSA P-256 SHA-256 signature, raw `r‖s` in base64url, of `jive-program-signature\n<program>\n<message>` ([programSignedMessage](src/modules/extension-daemon/protocol.ts), exported from `@jive-sh/jive` so a program's tests can check their copy of this text), never of `message` alone, so no program can get a signature of Jive's own machine messages and one program's signature counts for no other. Only the installed skill-sync daemon is answered, decided from the connected process: its executable is `skill-sync-daemon` in the `@jive-sh/skill-sync` installed beside this jive ([peer-program.ts](src/modules/caller-chain/peer-program.ts)). skill-sync's service names each machine by this key and checks these signatures at sign-in and at each session. |
| `ChooseOrganizationRepository { name, repository: { owner, name } }` | The installed CLI asks after managed creation succeeds. The daemon reads `organizations:requiredResources`, resolves the organization's server through Jive, and uses a locally derived per-organization `sessionToken` for `connectors:groups` and `connectors:repositoryChoices` on that server. It sends the matching connection and instance ID to `organizations:chooseRequiredResource` on Jive. `OrganizationRepositorySelection` reports the recorded repository, a choice to finish in the app, or that all requirements are satisfied. `Refused` carries the error. The same installed-jive peer check protects both requests. |

No response carries the session token or the claim secret. Only the verified, installed `jive` CLI can receive credentials in `ProvisionReady`.

A stored session survives restarts until it expires.

**Not decided yet: who accepts the npm credential.** Either jive.sh or `@jive-sh/server`, which holds npm connections,
could. Posting is behind `INpmCredentialPoster` ([`src/modules/npm-credential-poster/interface.ts`](src/modules/npm-credential-poster/interface.ts)).
Until the decision, the daemon ships `NpmCredentialPosterNotDecidedImpl`, which answers `NotReady` with that reason.

## Developing

```sh
bun install
bun run jive:cicd:audit   # type check and tests
bun run install:local     # build with the jive-abstract-library checkout beside this one, install globally
```

Tests never reach jive.sh, the server or GitHub. The signing agent's tests run the real `ssh-keygen` and `ssh-add`
against a fake server; `src/workspace-cutover.test.ts` runs `jive init` on a scratch workspace with nested submodules,
signs a commit through the agent and pushes it over SSH to a local sshd. The daemon API tests
([`src/modules/extension-daemon/extension-daemon.test.ts`](src/modules/extension-daemon/extension-daemon.test.ts)) run the
daemon against a fake server and talk directly over `~/.jive/jive-daemon.sock`: stale legacy native-messaging manifest
cleanup, owner-only socket permissions, sign-in end to end into `~/.jive/session.json` (the request signed with the
machine's key and naming the program, two sign-ins sharing one request, and two separate `jive user login`-style processes
getting one request), a session `jive user login` stored, a restart, posting, sign-out, protocol refusal, and a second daemon
standing down. Not covered by tests: registration with the OS service manager, Linux, and Windows.
