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
  provisioning, which makes sure every resource a package needs exists in its organization.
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

`jive create <kind words…>` makes a new package of a kind from its abstract's template: `jive create library`
resolves `jive-abstract-library`, and `jive create agentic workflow` would resolve `jive-abstract-agentic-workflow`.
Each abstract keeps a real, working sample package of its kind at `src/template/`, and its build, which comes from
`jive-abstract-abstraction`, turns that sample into the `.ejs` template it publishes, replacing the literals its
`jive.abstract.replacements` names with the inputs `jive create` asks for. An abstract can also supply create code
(`jive-abstract-abstraction`'s `AbstractCreate`): inputs that are a choice among options it computes when `jive create`
asks, inputs only its post-template hook uses, and that hook, which runs on the new package's folder after the template
is written. `jive create` stays jive's command either way. Whatever the kind, jive also asks for the GitHub repository the
package goes in, `--repository <owner>/<name>`, an input of its own that no abstract may name and nothing derives from
the abstract's inputs: the package is still named by its manifest, and the output names that repository and the
`jive load <owner> <name>` that adds it once it exists. `jive create` with no kind lists every abstract on npm with
its inputs and asks which to use, and Tab completes the kind's words, a kind's inputs and a choice's options; all of it
comes from `jive-daemon`'s create cache (`~/.jive/create-cache.json`). Every 5 minutes the daemon reads the names of
every `jive-abstract-*` package from npm's name-sorted listing (`replicate.npmjs.com/registry/_all_docs`; npm's search
is full text and lags), and of each one's latest version. New kinds do not need a Jive release to be discovered.
A version npm marks deprecated is no kind to create from: the daemon drops it from the cache and `jive create`
refuses it, quoting npm's deprecation message. On a new version
it downloads the tarball, unpacks it under `~/.jive/abstracts` with its dependencies installed and no install script
run, imports its `abstractCreate` export and caches the inputs and each choice's options; but only when the npm account
that published that version is the one that publishes jive, whose code already runs on the machine. Anyone can publish
a `jive-abstract-*`: another account's version is listed with the account's name, from npm's document for it, and
nothing of it is downloaded until someone runs `jive create` for it, which says who published it before its template
or its code runs. `jive create` then imports the code itself only to run its hook. A workspace build of an abstract
skips the cache: its code is imported from `packages/<name>/dist/base` and its options computed each time. When the
daemon can't be asked, `jive create` loads the abstract from npm itself, and says the same about its publisher.

**Connectors** let an organization use accounts on outside systems. `jive-abstract-connector` is the shared base.
A provider defines the resource types and operations that a connector can implement. For example,
`jive-connector-github` implements the `git-host` provider. An organization can connect several accounts.
Each [named resource](#connectors-and-named-resources) identifies one instance on one connection.
Public *ecosystem* packages include abstracts and connectors. A *usage* package consumes them.

### Creating an organization

```sh
jive create organization --name acme-infra --organization acme-labs --hosting managed --repository acme/platform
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

- **One checkout for local work:** `jive init` makes any git repository a workspace and `jive load` adds repos to it as
  submodules at `packages/<package name>` ([Workspace layout](#workspace-layout)), all signing and pushing the same
  way, and the packages in it are linked to each other, so each one runs its workspace dependencies from their
  checkouts while its own lockfile and CI stay as they are ([Workspace links](#workspace-links)).
- **One way to ship:** every repository runs the same reusable pipeline through its abstract.
- **No secrets per repository:** the pipeline's deploy job asks `@jive-sh/server` for each secret its package needs
  that the repository doesn't set, signing in with its GitHub Actions ID token, and the server hands over the
  organization's connector credential (`NPM_TOKEN` today) only to the shared pipeline's deploy job on `main` in a
  repository of an organization registered with Jive ([Secret setup](CICD_API.md#secret-setup)).
- **Connectors instead of shared code:** a package declares the resources it needs and the organization's connectors
  provide them, so nothing has to live in the same repository to work together. *Planned:* the code-repository
  resource of the git host provider (`jive-abstract-connector-git-host`, GitHub for jive-sh), so a package's repository and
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
you, a scheduled task on Windows).

## Commands

**CLI v2 preview.** These changes are unreleased. The default CLI in the preview includes
[connector management and named resources](#connectors-and-named-resources). It still uses the account key
for `jive load` and `jive init`. [Organization Git access](#organization-git-access) and `jive pkg load` remain disabled.

Use `jive pkg` for GitHub repositories and `jive user` for the session on this machine. For example, run
`jive load acme widget`, then `jive pkg on acme widget git -- status --short`. Here `acme` is the GitHub owner.
For `jive org studio workflow list`, `studio` is a Jive organization. Press Tab after `jive org` to see your memberships.
Use `jive org studio workflow release task list` to find a task ID, then
`jive org studio workflow release task <task-id> get` to inspect it. Tab completes installed workflow names and task IDs.
If a workflow is named `list`, use `jive org studio workflow list get` to inspect it.
Jive issues one organization token per command. For connector lists and workflow reads, the daemon
checks your membership and the managed deployment URL before each request and after each response.
If either check fails while reading a page, the daemon discards the entire list.
The organization must have a managed deployment with the corresponding
[member queries](https://github.com/jive-sh/jive-abstract-organization#workflow-views-090). A refused or unavailable
query fails the command without printing partial results. Upgrade the CLI and restart `jive-daemon` together.

The preview disables task creation and manual moves. Who may create or move tasks is still undecided.
In the approved design, `jive org studio workflow release task <task-id> move-to review` makes `review` the
next step without replaying an event. If several queues lead to `review`, Jive uses its dedicated manual-entry
queue. If the task is running, Jive names the running step and refuses the move. The task stays in place.
Jive schedules no move for later.

Run `jive pkg create library --help` or `jive create library --help` from any directory.
Both show usage and any cached template input names. Neither command contacts npm, prompts for inputs,
runs template code or writes files.

Existing scripts can still use `jive create`, `jive load`, `jive unload`, `jive on`, `jive login` and `jive whoami`.
Keep each deployment job's pinned CLI, sign-in steps, `jive provision` arguments and JSON output handling.

| Command | What it does |
| --- | --- |
| `jive user login` | Asks `jive-daemon` to sign this machine in (see Signing in), opens `https://jive.sh/login?request=…`, where you sign in with your jive.sh passkey, and waits for the daemon to store the session; then prints the account you signed in as, saves its handle beside the session, and fetches your account's public key (`ssh:publicKey`) into `~/.jive/ssh/account.pub`. Two programs signing in at once get one request, and one prompt on your phone. |
| `jive user login --cicd` | In a GitHub Actions job with `id-token: write`: exchanges the job's ID token for a session of its pipeline. |
| `jive user logout` | Cancels pending personal sign-in, signs out the CLI and browser extension on this machine, and removes Jive's cached organization public keys and `~/.jive/ssh/account.pub`. The machine credential, unrelated keys and any active CI session stay in place. Other machines stay signed in. Requires the installed CLI and a daemon that can [verify the caller and confirm logout](#the-protocol) on macOS or Linux. |
| `jive user whoami` | Prints your handle, a blank line and `Organizations`, then each Jive organization you belong to once in alphabetical order, one per line indented by two spaces. Use those names with `jive org <organization>`. A confirmed empty list shows `No organizations`. If memberships cannot be confirmed, you see `Organizations unavailable`. Offline, the saved handle still includes `(not confirmed: can't reach Jive's server)`. A confirmed personal session extends by one day. Exits 0 for a session, 3 when signed out and 1 during sign-in or if the session check fails. `jive whoami` keeps the same exit codes and prints only the account line. |
| `jive init` | Sets up the workspace: the nearest git repository from the current folder up, at any nesting level (a submodule is a repository of its own), found by the nearest folder holding `.git`; in a folder in no repository, it makes that folder a new repository on branch `main` (`git init -b main`) first. The only files it changes are the `.gitmodules` already there, at every depth, whose GitHub URLs it rewrites to `https://github.com/<owner>/<repo>` in the working tree (a repository with none gets none); nothing is asked except the git identity below. It uses the complete Git identity from Account › Profile and reports that it applied it. If either field is unset or the profile is unavailable, it uses the root's own Git config or asks in a terminal (see Git identity). Then it rewrites those `.gitmodules` URLs, syncs them, checks out every submodule not yet checked out, at every depth, fetching over SSH through `jive-ssh` (one already checked out keeps its HEAD), and configures the root and its workspace repositories: `user.name` and `user.email` (the workspace's git identity), `gpg.format=ssh`, `user.signingKey` (the account key's public half), `commit.gpgSign=true`, `gpg.ssh.program=jive-ssh-sign`, `core.sshCommand=jive-ssh`, `ssh.variant=ssh`, and `url."git@github.com:".insteadOf "https://github.com/"` so https URLs fetch and push over SSH. Then it links the packages among those repositories with each other (see Workspace links). Nothing else, and no GitHub sign-in. Safe to run again: a submodule already checked out keeps its HEAD, and the links are made again. |
| `jive load <owner> <repo>` | In a git repository, adds the GitHub repo to the workspace, the nearest git repository from where it runs (see Workspace layout), as a submodule by its https URL at `packages/<its package.json name>`, logging `Loading <owner>/<repo> into <root>/packages/<package name>, in the workspace at <root>`: it clones it, or adopts a checkout of it already there (one whose remote names the repo), keeping its uncommitted work. It stages only its own `.gitmodules` entry and gitlink, so uncommitted edits to `.gitmodules` stay unstaged, and commits nothing; the workspace's other GitHub URLs in that `.gitmodules` move to https in the working tree, unstaged. A workspace root with no git identity is refused, with `jive init` as the fix. It runs `bun install` in the repo, links it with the workspace's packages (its workspace dependencies into it, and it into every workspace package that depends on it), and ends by running `jive init` in it with the workspace's git identity, which moves its own `.gitmodules` to https, checks out its submodules and configures it and them. Run again on a loaded repo, it only installs, links and runs `jive init`. In a folder in no repository, it clones the repo into `./<repo>` as `git clone` does (the echoed `git clone` shows where) and sets up the clone, asking for its Git identity if its local config has none. Give the GitHub owner and repository as separate words. An invalid argument count prints usage and exits 2. |
| `jive pkg create [<kind…>] [--repository <owner>/<repo>] [--<template-input> <value>]` | Makes a new package at `packages/<its package name>` in the workspace, the nearest git repository from where it runs, from the template of `jive-abstract-<kind words joined by hyphens>`: the workspace's build of it when the workspace has one at `packages/<that name>/dist/base`, otherwise its latest version on npm, as the first log line says. Asks for each input the template names (`jive.abstract.replacements` in the abstract's published package.json), or takes it as `--<input> <value>` or `--<input>=<value>`; a flag the template doesn't name is refused, except `--repository <owner>/<name>`, the GitHub repository the package goes in, which jive asks for itself whatever the kind, refuses in any other shape, and never derives from the other inputs. An input the abstract's create code makes a choice is asked for by listing the options that code computes, numbered, and its flag must name one of them exactly; once the files are written, the abstract's post-template hook runs on the new package's folder with every input. That create code is the `abstractCreate` export of the abstract's package entrypoint, imported from the workspace's build, or from the npm tarball unpacked under `~/.jive/abstracts` with `bun install --production --ignore-scripts` and removed when the command ends; an abstract with no entrypoint has none, so every input is free text and no hook runs. The new package's dependency on the abstract is pinned to the version it was made from, and it refuses to write over a directory already there. The GitHub repository can be created separately and added with `jive load <owner> <name>`. For a managed organization, the CLI also uses that input to [choose the infrastructure repository](#creating-an-organization). |
| `jive pkg unload <owner> <repo>` | Removes workspace links to the package, runs `bun install` in affected dependents to restore their registry copies, then forcibly removes the checkout and its Git directory. Save local work first. Both `jive pkg unload` and `jive unload` reject extra arguments, including those after `--`, before removing links. |
| `jive pkg on <owner> <repo> <command> [-- <args…>]` | Runs the command in a loaded checkout and forwards its exit code. Use `--` to pass flags to the command. Tab completes loaded owners and repositories. |
| `jive org <organization> connector list` | Prints each installed connector mount once, one per line, including connectors with no connected accounts. An empty list prints nothing. You must be a signed-in member of a managed organization whose deployment provides `connectors:groups`. |
| `jive org <organization> connector install <connector>` | An owner chooses an available connector by its short name, such as `github`. In a terminal, select resource types by number. All start unchecked. Installation grants no access and connects no account. |
| `jive org <organization> connector uninstall <mount>` | An owner requests removal by the installed name from `connector list`. The standard template lacks the [checks required for removal](#connectors-and-named-resources). |
| `jive org <organization> resource <provider>.<resource-name> <operation> [--input <json>]` | Runs an operation on a [named resource](#connectors-and-named-resources) with your existing permissions. Supply only the provider's arguments as a JSON object. Never include credentials. |
| `jive org <organization> workflow list` | Prints one installed workflow name per line. Requires a signed-in member and a managed organization deployment with the workflow list query. The daemon checks membership even when you type the name yourself. |
| `jive org <organization> workflow <workflow> get` | Prints the registered version, budgets and graph as JSON, including the steps, lines and end states. |
| `jive org <organization> workflow <workflow> counts` | Prints task counts by line, step and end state in the current graph as JSON. A line out of an end state shares its queue, so adding the counts can double-count tasks. |
| `jive org <organization> workflow <workflow> task list` | Prints retained task IDs once each, oldest first, one per line. Includes tasks at places removed from the graph. Listing and ID completion require `workflowView:taskIds`. If that query is missing, listing fails and Tab offers no IDs. Tasks can be created or removed between pages. |
| `jive org <organization> workflow <workflow> task <task-id> get` | Prints the task's fields, file references, places and retained step runs as JSON. |
| `jive org <organization> workflow <workflow> task <task-id> notes` | Prints notes from retained step runs as a JSON array, oldest first. The member task view omits separate requeue reasons and notes from pruned runs. |
| `jive provision <kind> <name>` | Ensures a resource exists for a deployment. Reads `--instance '<json>'` first, then `jive.resources.<kind>.<name>` in `package.json`. The default is `{"packageName":"<name>"}` for `connector-package-registry` and `{"name":"<name>"}` for `convex-deployment`. See [deployment jobs and personal provisioning](#deployment-jobs-and-personal-provisioning) for access and output handling. |
| `jive daemons` | Lists every Jive daemon registered on this machine, with its state, executable and log. First it deletes any broken registration record, and for one whose package is still installed it warns, naming that package, that it must be reinstalled to register its daemon again. |
| `jive upgrade` | Upgrades jive with the package manager that installed it. |

Before each git or bun command whose output you see, jive prints the command itself on stderr, in teal when stderr is
a terminal and `NO_COLOR` is not set to a value, as a shell command you could paste and run from where you ran jive:
`-C <folder>` (git) or `--cwd <folder>` (bun) when it runs elsewhere, and each `-c key=value` on a line of its own:

```
git \
  -c core.sshCommand=/home/ada/.bun/bin/jive-ssh \
  -c ssh.variant=ssh \
  -c url.git@github.com:.insteadOf=https://github.com/ \
  clone https://github.com/ozyman42/workspace /home/ada/src/workspace
```

`--help`, `--version` and Tab completion (`jive --setup-completion`) work as for every command built with
`jive-abstract-library`'s `Cli`.

Two more commands are installed beside `jive`, for git and for you:

| Command | What it does |
| --- | --- |
| `jive-ssh <ssh arguments…>` | ssh with your Jive key and no other: runs `ssh -o IdentityAgent=~/.jive/signing-agent.sock -o IdentityFile=~/.jive/ssh/account.pub -o IdentitiesOnly=yes <ssh arguments…>`, after asking `jive-daemon` whether the key can sign (see How signing works). git runs it as `core.sshCommand`. ssh's exit code is its own; a refusal exits 255, as ssh does. |
| `jive-ssh-sign <ssh-keygen arguments…>` | git's `gpg.ssh.program`: stock ssh-keygen with every argument unchanged and `SSH_AUTH_SOCK` set to the agent's socket, so `-Y sign -f ~/.jive/ssh/account.pub` signs with your Jive key. Before `-Y sign` it makes the same check; git's other uses (`-Y verify`, `-Y find-principals`, `-Y check-novalidate`) and anything else run as plain ssh-keygen would. ssh-keygen's exit code is its own. |

A repository jive 0.7.0 configured names `jive-ssh-keygen` as git's `gpg.ssh.program`, which 0.9.1 no longer installs, so
its commits fail until `jive init` runs in it.

### Connectors and named resources

For connector changes and named resources, use the CLI installed alongside a matching `jive-daemon`.
Sign in as a person. Jive's `organizations:currentMember` must confirm your session, membership, role and
the selected organization's managed deployment. Each action must report version 1 support for the exact
operation. Tab completion grants no access. The daemon repeats the checks when you run the command.
If Jive cannot confirm a change, check the repository or resource before trying again.

**Connector changes.** Before installing a connector, an owner must select one Git host account for the
organization's source repository. CI jobs that use this setting share the selection. Selecting an account
grants no permissions. The organization's server must already have `read` and `write-source` permissions
for that repository through the selected account.

Both `dependencies:connectorIndex` and `dependencies:changeConnector` must support
the requested operation, `Install` or `Uninstall`. Removal also requires proof
that the connector is unused and will stay unused through deployment. An accepted change updates the
organization's repository. Its pipeline still has to deploy the change.

**Named resources.** The standard template publishes none. Suppose `acme` publishes the GitHub repository
`team/web` as `git-host.site`. The assigned connection must have repositories enabled. You must already
have `read` permission for that repository on that connection.

```sh
jive org acme resource git-host.site get
```

The deployment must support `Index` on `namedResources:index` and `GetRepository` on `namedResources:call`.
Repositories allow only `get`. For a Git host organization or a static site, `get`, `create`, `update` and
`remove` require `Operation` on `namedResources:call`. The connector must implement the operation and
allow you to perform it on that instance.

**Provision a GitHub Pages site (unreleased CLI v2 preview).**

```sh
jive org acme resource static-site-host.docs provision
```

Use this command to enable GitHub Pages for an existing repository. In this example, `acme` registered
`static-site-host.docs` for `team/handbook`. You must already have `administer` permission on that site
through the registered connection. Omit `--input` or pass `--input '{}'`.

For a new site, the GitHub connector selects GitHub Actions as the publishing source. It leaves an
existing site unchanged. In either case, the command prints `{"status":"ready","resource":{"id":"team/handbook"}}`.
The command publishes no files and does not check publication status.
Jive's branch-based publisher requires the root of `gh-pages` as the site's source.

This example requires matching preview versions of the CLI, daemon, organization server, static site
provider and GitHub connector. The server must support `Index` on `namedResources:index` and `Provision`
on `namedResources:call`. With the dependencies pinned in `bun.lock`, Tab omits `provision` and the CLI
rejects it. The CLI never substitutes `create` or `jive provision`. Keep
[`jive provision <kind> <name>` in deployment jobs](#deployment-jobs-and-personal-provisioning).

**List objects in a bound bucket (unreleased CLI v2 proposal).** The published
`jive-abstract-resource-provider-object-store@0.2.0` defines `listObjects`. The proposed CLI command
lists keys and sizes in one bucket. It requires `Index` on `namedResources:index` and `Operation` on
`namedResources:call`.

Suppose `acme` explicitly registers `object-store.build-artifacts` in the organization template's
`src/convex/resources.ts`. The binding identifies one bucket (`account/location/name`) and one
connection (`<mount>:<connection-id>`). That exact account must have buckets enabled, and you must
already have explicit `read` permission on that bucket through that connection. Neither installing a
connector nor binding a workflow resource registers a CLI name. Registration grants no access.
Jive never tries another account.

```sh
jive org acme resource object-store.build-artifacts listObjects --input '{"prefix":"releases/"}'
```

Each successful page has the shape
`{ status: "listed", objects: [{ key: string, size: number }], cursor: string | null }`.
Sizes are in bytes. A `null` cursor ends the listing. Otherwise, keep the prefix identical and pass
the opaque cursor unchanged as a JSON string. This example assumes the page returned `"n8Jv2Q=="`.

```sh
jive org acme resource object-store.build-artifacts listObjects --input '{"prefix":"releases/","cursor":"n8Jv2Q=="}'
```

The proposed object-store command excludes bucket enumeration, `getObject`, signed downloads,
mutations and provisioning.

### Deployment jobs and personal provisioning

Keep `jive provision <kind> <name>` in existing deploy hooks. A Convex deploy job uses the session from
`jive login --cicd`. An npm publishing job that uses GitHub Actions OIDC directly requires an existing
npm connection and publish permission. Keep the sign-in step in older hooks that require it.
Deploy jobs omit `--repository` and `--environment`.

For personal Convex provisioning, use `--repository <owner>/<repo>` for a repository registered to an
organization you own. Add `--environment <name>` when required. The daemon uses your personal session.
Your session can obtain a one-hour deploy key. Code deployed with it stays in place after the key expires.

The command prints one JSON object on stdout and logs to stderr. It prints `{}` when there are no outputs.
**Treat stdout as secret.** Pipe it directly to the program that uses it. For a personal request, the CLI
exits with status 1 if stdout is a terminal, file or socket. A pipe can still lead to a transcript or log.

## Workspace layout

A workspace is the nearest git repository from the folder a command runs in: the nearest folder, from there up, holding
`.git` (a repository's directory, or the file a submodule or worktree has). Any nesting level works, and nothing else
picks it: no file marks it, and there is no flag or question. Inside a submodule, the submodule is the workspace; to work
in an outer repository, `cd` there first. `jive init`, `jive load`, `jive unload`, `jive on`, `jive create` and Tab
completion all use this rule. Each repo `jive load` adds is a submodule at `packages/<its package.json name>`, the one
layout tools built on jive rely on: `@jive-sh/jive` at `packages/@jive-sh/jive`, `jive-abstract-library` at
`packages/jive-abstract-library`. There is no option to put a repo elsewhere. A repo without a package.json naming its
package can't be loaded, and a checkout of the repo somewhere else under `packages/` is refused with the `git mv` that
puts it in place. `jive unload` and `jive on` find a loaded repo by the GitHub URL in the workspace's `.gitmodules`.

## Git identity

The installed CLI still uses the legacy account settings. If Account › Profile contains a Git name and email,
`jive init` applies them without asking for an identity. Run it again to update future commits. It configures the
workspace root, its submodules, and nested clones already configured by Jive, using their local Git config
(`user.name` and `user.email`). It leaves other repositories, global config, and existing commits alone.

If either field is unset or Jive cannot read the profile, `jive init` uses the root's local identity. When the root
has no complete identity, it asks for the name and email in a terminal. Without a terminal, it exits before
changing the workspace. To choose an identity in this mode, set both values in the root with `git config --local`
and run `jive init` again. `jive load` copies the workspace identity into the repo it adds.

## Organization Git access

Organization checkout is disabled in the installed CLI. It requires a provider that verifies current repository
ownership and access to both signing and SSH transport. With that provider, `jive load <owner> <repo>` and
`jive pkg load <owner> <repo>` use the same organization checks, including on a repeat load.

`jive init` checks the workspace repositories. A load checks the requested repository, its dependencies and
existing nested checkouts. Each organization declares its repositories. Jive checks the declarations of the
organizations you belong to and lists each eligible Git host connection. A single match is automatic. If several connections
qualify, even in one organization, you choose one per repository in a single prompt.

The Git host resource provider supplies the selected connection's `user.name` and `user.email`. Git uses
the same organization key for signing and transport. Jive writes all Git settings to the repository's
local configuration and leaves the organization's CI account unchanged.
This mode never copies author details from your personal Jive profile or workspace root.

If no organization you belong to owns a repository, Jive warns, skips fetching it and removes stale
Jive-managed settings. A denied or unavailable connection stops the command. Jive leaves unrelated Git
settings alone and never retries with an account key.

Before installing a package, Jive configures the selected signing key, SSH identity and origin. It refuses
conflicting SSH overrides, URL rewrites and mismatched fetch or push destinations. If a submodule was
deinitialized, its saved origin must still match the repository in `.gitmodules`.

### Organization SSH keys

The organization keeps its private key and authorizes signatures. Login caches the public key at
`~/.jive/ssh/<org>.pub`. With organization SSH enabled, run `jive user whoami` after a key rotation or
rename. Jive checks the stable organization ID before replacing the key or moving it to the new name.
When Jive confirms you no longer belong to an organization, it removes that key. Sign in again to
load keys for new memberships. Logout removes the managed public keys.

When an owner authorizes registration, the Git host connector adds missing authentication and signing
entries. On GitHub, new entries for `acme` are titled `Jive - acme`. The connector recognizes an existing key
by its contents and preserves its title.

Git passes the repository's key path to `jive-ssh` with `-i` and to `jive-ssh-sign` with `-f`.
Only current organization owners can use the key for direct SSH and file signing outside Git.
With organization support enabled, an owner can select a default for a single command.

```sh
JIVE_SSH_ORG=acme jive-ssh user@host
JIVE_SSH_ORG=acme jive-ssh-sign -Y sign -n file release.tar
```

For direct SSH with an organization key, `~/.ssh/known_hosts` must already contain exactly one distinct
Ed25519 host key for the destination host and port. Jive looks up `host` for port 22 and `[host]:port`
for other ports. Jive refuses the username `git` on any host. It also refuses direct SSH to `github.com`
and `ssh.github.com` for any username.

To sign standard input, omit the filename or use `-`. The signature goes to standard output.
Save it separately from the original bytes. The `git` namespace requires repository authorization.

```sh
JIVE_SSH_ORG=acme jive-ssh-sign -Y sign -n file < release.tar > release.stdin.sig
```

An explicit key path takes precedence over the shell default. A refused selection stops the command.
Older releases ignore `JIVE_SSH_ORG` and may offer the personal key.

## Workspace links

A workspace's packages are separate repositories, each with its own `package.json`, `bun.lock` and pipeline. Linking
makes them use each other the way a monorepo's members do, without changing what any of them installs in CI.

Every repository in the workspace whose `package.json` names a package is a member. Wherever one member depends on
another, `jive load` and `jive init` replace the dependent's `node_modules/<name>` with a relative
symlink to the dependency's checkout:

```
$ jive init
…
Setting up the workspace at /home/ada/monorepo
0 submodule URLs moved to https; 0 submodules checked out; 12 repositories commit as Ada Lovelace <ada@example.com>, sign with your Jive account key and fetch and push over SSH through jive's agent
Linked effective-modules into @jive-sh/jive: packages/effective-modules/dist/base (0.3.6)
Left jive-abstract-library into @jive-sh/jive: jive-abstract-library's build is 0.7.0-local and its checkout 0.13.1; run `bun run jive:cicd:build` in it, then `jive init`
1 workspace link in place; 1 left as installed
```

- **What a link points at.** A package whose source `package.json` names an entry point (`exports`, `main` or
  `module`) is linked at its checkout. A package built by a Jive abstract names none, since its build writes
  `exports`, so it is linked at the build in its `dist/base`, which must be of its checkout's version; after editing
  it, rebuild it (`bun run jive:cicd:build`) and the link serves the new build.
- **The checkout wins over the pin.** A link is made whatever version the dependent pins, and the line says when the
  checkout's version is outside the pin, since CI will install the pin.
- **Nothing in any repository changes.** No `package.json` or `bun.lock` is written, so each repository installs alone
  from its own lockfile, locally and in CI, exactly as before.
- **Left as installed:** a dependency the dependent names locally itself (`link:`, `file:`, `workspace:`), one `bun
  install` didn't install there (a peer dependency), one with no build or a build of another version, and a name two
  members share.
- **A `bun install` or `bun add` in a dependent puts the registry copies back.** Run `jive init` again afterwards.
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

## Signing in

Only `jive-daemon` signs a machine in to Jive. `jive login`, a `jive` command that needs a session, the Jive browser
extension and any program that runs one of them ask the daemon on its socket, `~/.jive/jive-daemon.sock`
(`StartSignIn`), and the daemon:

1. Reads which program asked from the socket itself: the kernel gives the connecting process (`SO_PEERCRED` on Linux,
   `LOCAL_PEERPID` on macOS), and the daemon walks up its parents and keeps each one's program name, plus its first
   argument when that is a plain word (`agenticloud-connect › jive login`). Nothing else of a command line leaves
   the machine ([`src/modules/caller-chain`](src/modules/caller-chain)).
2. When a request is already waiting, adds that program to it on the server and answers with the same page, so the
   person gets one prompt naming every program. Otherwise it opens a request at `@jive-sh/server`'s
   `POST /sign-in-requests`, naming the machine by its key and the name its operating system gives it, and signing the
   request with the machine's key. It names the session it last held, even an expired one, so the server pushes the
   request to that account's phones.
3. Claims the request every 2 seconds, signing each claim with the machine's key. After the person approves it
   with their passkey, the daemon stores the session in `~/.jive/session.json`. Each new login gets a local
   number called its generation.

The CLI waits for the attempt it started or joined. If logout cancels the attempt while the browser opens,
the CLI cannot finish with a different account. It checks that the generation the daemon confirmed still
matches the saved personal session before using it. If the daemon cannot confirm the attempt, upgrade Jive,
restart `jive-daemon` and sign in again. [Older protocol v1 clients](#the-protocol) can still use the upgraded
daemon, but they do not check the attempt or generation.

`jive user logout` removes the personal login on this machine without revoking the credential on the server.
The CLI and daemon use `~/.jive/session.json.sqlite` to serialize changes and remember which login is current.
An older client can still read a stale session file because it does not check that record.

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

## How signing works

Your SSH key lives with your Jive account on [`@jive-sh/server`](https://github.com/jive-sh/server); this machine keeps
only its public key (`~/.jive/ssh/account.pub`). A session comes only from your passkey (`jive login`) or, for a
pipeline, its GitHub OIDC token (`jive login --cicd`), and is kept in `~/.jive/session.json` (owner-only), with the
handle of its account as the server last confirmed it. A passkey session ends a day after its last use: each signature
moves its end a day on, on the server, so a machine that signs at least daily stays signed in; once the server refuses
the session, signing stops and says to run `jive login`. A pipeline's session lasts an hour.

The CLI checks the login generation under the session lock before replacing `~/.jive/ssh/account.pub`.
The daemon checks the requested SSH key against that account's public key. For both SSH and npm passkey
requests it checks the original login again before asking the server to sign and before returning the
signature. If you log out or switch accounts during a request, retry it under the intended account.

`jive-daemon` serves the SSH agent protocol on `~/.jive/signing-agent.sock`: it lists the public key and sends
each request's bytes to the server's `ssh:sign`. It never signs you in: with no live session it refuses. That covers
git commit signatures and GitHub's SSH authentication alike: each repository `jive init` or `jive load` configures signs
through `jive-ssh-sign` and fetches and pushes over SSH through `jive-ssh`. jive holds no GitHub token and never signs
in to GitHub; GitHub must know the account key's public half as an SSH and signing key. Signing needs `ssh` and
`ssh-keygen` (OpenSSH) on PATH.

The SSH agent protocol refuses with one byte and no reason, which ssh reports as `agent refused operation` and then
`Permission denied (publickey)`. So before ssh or ssh-keygen runs, `jive-ssh` and `jive-ssh-sign` ask `jive-daemon` on
its own socket, `~/.jive/jive-daemon.sock`, who is signed in (`GetSession`, which checks with the server), and stop
with the reason when the key can't sign:

```text
jive-ssh: not signed in to Jive; run `jive login`
jive-ssh: your computer can't reach Jive's server (https://…) to sign as <you>; reconnect and run the command again
jive-ssh: jive's daemon is not running; run `jive daemons` to see why; `jive upgrade` registers and starts it again, and so does logging in again
```

`jive-ssh-sign` says the same, named `jive-ssh-sign:`. The server check gives up after 5 seconds, so a network that
swallows requests reads as unreachable.

jive never writes to `~/.ssh`: no key file and no `~/.ssh/config` block. Everything it sets up is per repository.

## Using your Jive key for other SSH

Your Jive key works for anything that takes an SSH key, not only git and GitHub. `jive-ssh` stands in for ssh and
`jive-ssh-sign` for ssh-keygen; signing with either needs `jive-daemon` running (`jive daemons`).

**Sign in to an SSH server.** Add the contents of `~/.jive/ssh/account.pub` to `~/.ssh/authorized_keys` on the server,
then:

```sh
jive-ssh user@host
```

Every argument goes to ssh after jive's three options. ssh keeps the first value of an option, so `jive-ssh` names on
stderr each option of yours that changes nothing or more than you may expect:

```text
$ jive-ssh -o IdentitiesOnly=no -o IdentityFile=~/.ssh/other -A user@host
jive-ssh: warning: -o IdentitiesOnly=no has no effect: jive-ssh passes IdentitiesOnly=yes first, and ssh keeps the first value
jive-ssh: warning: -o IdentityFile=~/.ssh/other adds a second key: ssh offers your Jive account key, ~/.jive/ssh/account.pub, first, then ~/.ssh/other
jive-ssh: warning: -A forwards jive's agent: while you are connected, the remote host can sign as <you> with your Jive key
```

`-i` is refused, even naming the Jive key: `jive-ssh` always logs in with your Jive key, so log in with another key
with plain `ssh -i <key>`. `-G`, which only prints ssh's configuration, runs without asking the daemon.

To use the key without jive, for example from a GUI client, add a block like this to your own `~/.ssh/config`. That
client talks to the agent directly, so a refusal there reads only `agent refused operation`; `jive whoami` says why.

```
Host myserver
  HostName host
  User user
  IdentityAgent ~/.jive/signing-agent.sock
  IdentityFile ~/.jive/ssh/account.pub
  IdentitiesOnly yes
```

**Sign a file, or anything else.** Use `jive-ssh-sign -Y sign` with your own namespace (`-n`), and `ssh-keygen -Y
verify` with an `allowed_signers` file to check it:

```sh
jive-ssh-sign -Y sign -f ~/.jive/ssh/account.pub -n file release.tar
```

which runs `SSH_AUTH_SOCK=~/.jive/signing-agent.sock ssh-keygen -Y sign -f ~/.jive/ssh/account.pub -n file
release.tar` and writes `release.tar.sig`.

What is tested, in [`src/ssh.test.ts`](src/ssh.test.ts),
[`src/modules/signing-agent/signing-agent.test.ts`](src/modules/signing-agent/signing-agent.test.ts) and
[`src/workspace-cutover.test.ts`](src/workspace-cutover.test.ts), with a scratch home and a fake Jive server that
signs with a key the test makes and can be made unreachable:
- `jive-ssh` and `jive-ssh-sign` run as processes, as git runs them, against jive-daemon's two sockets. `jive-ssh` logs
  in to an sshd on the same machine that accepts only the account key, passes git's `-o SendEnv=GIT_PROTOCOL` and
  ssh's exit code on, and prints nothing of its own. `jive-ssh-sign -Y sign` signs through the agent, and
  `-Y verify`, `-Y find-principals`, `-Y check-novalidate`, `-l` and key generation pass to ssh-keygen unchanged
  without asking the daemon.
- Not signed in, the server unreachable and the daemon not running: each command prints exactly the line above, exits
  255, and nothing signs or opens a sign-in. `-i` in each spelling is refused with its message; the ignored `-o`
  options and `-A` warn with the lines above; `-G` prints exactly what plain ssh with jive's options prints.
- `jive whoami` prints the confirmed account, the saved one marked unconfirmed while offline, and the fix when signed
  out or when no daemon runs.
- Upgrading from 0.7.0 ([`src/upgrade-from-0.7.0.test.ts`](src/upgrade-from-0.7.0.test.ts)): the built installer removes the
  `jive-signing-agent` and `jive-extension-daemon` registrations and stops them, and `jive-daemon`, registered in their
  place, waits for them to exit and serves both sockets. The service manager is a fake that, like launchd's `bootout`,
  returns before a stopped daemon has exited; the test needs `bun run jive:cicd:build` first, and CI runs it.
- The agent refuses a sign request with no session, and one whose session the server has ended, without opening a
  sign-in; an unreachable server fails a sign request without asking the server a second time.
- After `jive init`, a commit is signed through `jive-ssh-sign`, verifies, and is pushed through `jive-ssh` to the
  sshd.
- With no global git identity, where a plain `git commit` fails for want of one, a fresh folder goes
  through `jive init` (its questions answered by the test) and its first commit is made as that identity and signed.

Not tested: a remote server, the `~/.ssh/config` block (it sets the same options as `jive-ssh`), and Linux.

## The Jive browser extension

The Jive browser extension (`@jive-sh/extension`, a proof of concept) signs this machine in to Jive and collects
credentials from the person's own signed-in browser, such as an npm token. It never holds the session: it asks
`jive-daemon`, which uses the same session `jive login` keeps in `~/.jive/session.json`. The session goes
from Jive to the daemon and never passes through the browser or the extension.

- **Native host.** Chrome starts a program when the extension calls `chrome.runtime.connectNative("sh.jive.daemon")`.
  Chrome can only start a host, never attach to a running process, so `jive-native-host` relays the extension's messages
  to the daemon's socket, `~/.jive/jive-daemon.sock` (owner-only). It relays only the requests the extension sends
  (`RELAYED_REQUESTS`), as the parsed message written again, and reads no more of one than its request's tag: what it
  wouldn't relay, such as `Provision`, it refuses itself.
- **Page script.** On `https://www.npmjs.com/*` and `https://npmjs.com/*`, `page.js` runs in the page's own world at
  the start of the document and wraps `navigator.credentials.create` and `get` only when the call carries `publicKey`.
  An isolated script relays that ask to the service worker, which is the only extension page that calls `connectNative`.
- **Registration with Chrome.** At each start the daemon writes the host manifest,
  `~/Library/Application Support/{Google/Chrome,Chromium}/NativeMessagingHosts/sh.jive.daemon.json` on macOS and
  `~/.config/{google-chrome,chromium}/NativeMessagingHosts/` on Linux, only where that browser is installed. It allows
  only the Jive extension's id, which Chrome derives from the extension's public key. Windows (the registry) is not
  done yet.

### The protocol

[`src/modules/extension-daemon/protocol.ts`](src/modules/extension-daemon/protocol.ts) is the one definition, and the
extension imports it from jive's source (jive exports no library yet). Every request carries `protocolVersion`, and a
mismatch is refused with which side to upgrade.

| Request | Response |
| --- | --- |
| `GetSession` | `SignedOut`, `SigningIn { loginUrl, expiresAt, approvalDevices }`, `SignedIn { username, expiresAt, confirmedByServer, unreachableServerUrl }`, or `Failed { message }` when the server refused to check the session. `confirmedByServer` is false when the server could not be reached: `username` and `expiresAt` are then the ones saved at the last check, and `unreachableServerUrl` names the server. `jive-ssh` and `jive-ssh-sign` send it on the daemon socket directly. |
| `WhoAmI` | Like `GetSession`, with a one-day renewal for a confirmed personal session. Only `jive user whoami` requests `includeOrganizations: true`. For the installed CLI, the daemon adds `organizations` to `SignedIn` when it confirms memberships for that session. The array contains only names. An empty array means no memberships. An absent field means the list is unavailable. The native host cannot relay `WhoAmI`. |
| `StartSignIn { bindAttempt? }` | Opens a sign-in or joins the one waiting. With `bindAttempt: true`, the daemon adds an opaque `attemptId` to `SigningIn`. Programs joining the same attempt get the same ID. Legacy clients omit the flag and receive the original `SigningIn` fields. Failure returns `SignInFailed { reason }`. |
| `AwaitSignIn { attemptId? }` | For a matching attempt, the daemon returns `SignInFinished { attemptId, generation }` once it has saved the session. A cancelled or replaced attempt returns `SignInFailed { reason }`. Legacy callers omit the ID and receive `SignInFinished` without fields for the current attempt. |
| `SignOut` | The installed `jive-native-host` relays this protocol v1 request for the extension. The daemon accepts it from that host or the installed CLI and returns `SignedOut` after cancelling pending personal sign-in, removing the personal login and clearing Jive's cached SSH public keys. A stored pipeline session stays in place. |
| `SignOutAndConfirm` | Only the installed CLI can request confirmation directly. The native host refuses to relay it. `jive user logout` requires `SessionRemoved` with the matching request ID and `sshKeyCacheCleared: true`. You can repeat logout to finish cleanup after the session has ended. If an older daemon cannot confirm key removal, run `jive upgrade`, restart `jive-daemon` and retry logout. |
| `GetNpmConnectionReadiness` | `Ready` or `NotReady { reason }`. The extension asks this before it changes anything on npm. |
| `PostNpmCredential { credential: { npmUser, token } }` | `Posted` or `Refused { reason }` |
| `ListConnectable { system: "github" }` | `Connectables { organizations }` lists the organizations the account's GitHub sign-in can serve. |
| `ConnectSystem { system: "github", oneTimeCode }` | `SystemConnected { account, previousNotEnded? }` or `SystemNotConnected { reason }`. Jive derives the eligible organizations from the session. |
| `PrepareSigningPasskey { repositoryOwner, repositoryName }` | `SigningPasskeyPrepared`. Stores that repository in `~/.jive/signing-passkey-repository.json` and uses it after a restart. `jive npm-passkey --repository <owner>/<name>` sends it, then opens npm's sign-in page. The page does not name a repository. Sign in, then Account, Two-Factor Authentication, Add security key. The extension answers that prompt with the organization's passkey. |
| `AnswerSecurityKey { kind, challenge, rpId, origin, crossOrigin }` | `SecurityKeyAnswer` or `SecurityKeyRefused { reason }`. `kind` is `create` or `get`. `challenge` is the page's challenge, base64url. The answer's byte strings are standard base64: `credentialId`, `clientDataJSON`, `authenticatorData`, `signature`, and `attestationObject` on `create` only. The daemon sends `authenticatorData` concatenated with the SHA-256 of `clientDataJSON` to `signingPasskey:sign`. The server returns raw ECDSA `r‖s` and does not interpret those bytes. |
| `Provision { kind, instance, repositoryOwner, repositoryName, environment? }` | `ProvisionReady { instanceId, outputs }`, `ProvisionInProgress { retryAfterSeconds }`, `ProvisionPersonNeeded { reason, url }`, `ProvisionPasskeyApproval { reason, url, rpId, passkeyId? }` or `ProvisionRefused { reason }`. `jive provision` sends it on the daemon socket directly, and the daemon asks the server with this machine's session. `outputs` may hold a credential, so the daemon answers only the `jive` installed beside it, decided from the connected process itself: its executable is that file (device and inode) and its first argument, as the kernel holds it, names `jive` ([peer-program.ts](src/modules/caller-chain/peer-program.ts)). Any other program, the native host and one that can't be read included, is refused before the session is read. A daemon run from source looks for `jive` beside its `bun`, and refuses every program when there is none. Windows refuses every program. |
| `CreateOrganization { name, convexServer }` | `OrganizationCreated { url }` or `OrganizationRefused { reason }`. The installed jive asks after rendering an organization package. `convexServer` is `{ hosting: "managed" }` or `{ hosting: "selfHosted", url, adminKey }`. The daemon applies the same installed-jive peer check as `Provision`, before reading the session, and calls `organizations:create`. The native host never relays this request. A successful reply contains the server address. If the reply echoes a submitted credential, the daemon returns a generic refusal. |
| `ChooseOrganizationRepository { name, repository: { owner, name } }` | The installed CLI asks after managed creation succeeds. The daemon reads `organizations:requiredResources`, resolves the organization's server through Jive, and uses an organization access token for `connectors:groups` and `connectors:repositoryChoices` on that server. It sends the matching connection and instance ID to `organizations:chooseRequiredResource` on Jive. `OrganizationRepositorySelection` reports the recorded repository, a choice to finish in the app, or that all requirements are satisfied. `Refused` carries the error. The same installed-jive peer check protects both requests. |

The upgraded CLI uses protocol v1 and requires a matching request ID for each sign-in reply. It requests
an attempt ID before opening the page and accepts only that ID and a positive integer generation in
`SignInFinished`. It never falls back to an unbound wait.

For both logout requests, [the daemon](src/modules/extension-daemon/socket-server.ts) checks the connected
process's executable file (device and inode) and command name against `jive` or `jive-native-host` beside the
running daemon. If it cannot [verify the process](src/modules/caller-chain/peer-program.ts), it refuses logout
and leaves the session in place. This includes clients run from source with Bun, a separate copy of the
executable, and Windows, where the peer check is unavailable.

No response carries the session token or the claim secret. The daemon restricts `ProvisionReady` to the
installed CLI and `WorkerToken` to the installed skill-sync daemon.

### How the extension signs in

1. The extension's Sign in button sends `StartSignIn`, through the native host, so the request names
   `jive-native-host` and the browser that started it.
2. The daemon signs in as for any program (see Signing in) and answers with the page, `https://jive.sh/login?request=…`.
3. The extension opens the page, and the person signs in there with their jive.sh passkey.
4. Once the daemon has stored the session, the extension sees `SignedIn` on its next `GetSession`.

A stored session survives restarts until it expires.

**Not decided yet: who accepts the npm credential.** Either jive.sh or `@jive-sh/server`, which holds npm connections,
could. Posting is behind `INpmCredentialPoster` ([`src/modules/npm-credential-poster/interface.ts`](src/modules/npm-credential-poster/interface.ts)).
Until the decision, the daemon ships `NpmCredentialPosterNotDecidedImpl`, which answers `NotReady` with that reason,
so the extension stops before it touches npm.

## Developing

```sh
bun install
bun run jive:cicd:audit   # type check and tests
bun run install:local     # build with the jive-abstract-library checkout beside this one, install globally
```

Tests never reach jive.sh, the server or GitHub. The signing agent's tests run the real `ssh-keygen` and `ssh-add`
against a fake server; `src/workspace-cutover.test.ts` runs `jive init` on a scratch workspace with nested submodules,
signs a commit through the agent and pushes it over SSH to a local sshd. The extension daemon's tests
([`src/modules/extension-daemon/extension-daemon.test.ts`](src/modules/extension-daemon/extension-daemon.test.ts)) run the
daemon against a fake server and speak Chrome's framing to the native host started from the manifest the daemon
wrote: sign-in end to end into `~/.jive/session.json` (the request signed with the machine's key and naming the program, two sign-ins sharing one request, and two separate `jive login`-style processes getting one request), a session `jive login` stored, a restart, posting, sign-out,
protocol refusal, a second daemon standing down, and the native host reporting a stopped daemon. Not covered by tests:
registration with the OS service manager, the compiled binary under a real Chrome, Linux, and Windows.
