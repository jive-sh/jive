# From `@ozyman42/ozy-cli` to `@jive-sh/jive`

**Status (2026-11-01):** `@jive-sh/jive` 0.2.0 is on npm; this document describes the tree after the change that
removes `jive git setup` (released as 0.3.0). `@ozyman42/ozy-cli` 0.5.4 is still installed and running on Alex's
machine (its `ozy-signing-agent` signs his commits); its npm deprecation waits on an npm sign-in as `ozyman42`, the
package's only owner.

Statuses: **ported** (jive does it), **replaced** (something else does it, named), **dropped** (nothing does it, on
purpose), **still to port** (wanted, not built yet).

## ozy-cli commands and modules

| ozy-cli | What it does | Status | Reason |
| --- | --- | --- | --- |
| `ozy git setup [owner/repo]` | GitHub OAuth; registers one key on GitHub as auth and signing key; points `~/.ssh/config`'s `github.com` at the agent; sets signing config in the repo and its submodules; can clone | replaced | Alex: "git setup probably goes away". `jive login` gets the account key; `jive load` registers it on GitHub and configures the repo and its submodules. Alex, 2026-11-06: jive never writes to `~/.ssh`; other SSH uses go through `~/.jive/ssh/account.pub` and the agent (README, "Using your Jive key for other SSH") |
| submodule repair inside `ozy git setup` (`git/submodule/*`) | Repairs `.git/modules`, gitlinks and submodule config left inconsistent | dropped | Not signing setup; `jive load` and `jive unload` add and remove submodules through git itself |
| `ozy git hosts` | Lists `github.com` hosts in `~/.ssh/config` | dropped | jive leaves `~/.ssh/config` alone and points each repo at the agent through `core.sshCommand` |
| `ozy pkg publish` / `package` module | Creates the GitHub repo, first npm publish, trusted publisher | replaced | The pipeline's deploy: `jive login --cicd`, then `jive provision connector-package-registry …` (still to port, below) |
| `ozy ssh sk-credential` | Reads a credential id from an `sk-` key file | dropped | No key on the machine any more |
| `ozy cloudflare token` / `cloudflare` module | Drives a browser to create a Cloudflare API token | dropped | jive.sh moved to EAS; DNS will be the proposed `jive-resource-connector-dns-cloudflare`. Its Playwright dependency doesn't bundle into a compiled binary |
| `ozy daemons` | Lists every registered Jive daemon | ported | `jive daemons` |
| `ozy upgrade` | Reinstalls the latest version with the installing package manager | ported | `jive upgrade` (jive-abstract-library's `upgrade`) |
| `ssh-agent` module, `ozy-signing-agent` daemon | SSH agent; key derived from a passkey PRF on a `localhost` page and cached | replaced | `jive-signing-agent` holds no key: it forwards each sign request to `@jive-sh/server`'s `ssh:sign` with the session (Alex: "the ssh key is no longer stored client side") |
| `ozy-ssh-keygen` | `gpg.ssh.program`: ssh-keygen pointed at the agent's socket | ported | `jive-ssh-sign`, which also checks with `jive-daemon` before signing |
| `agent-client` module | RPC from the CLI to the agent (`Setup`, `StartSession`) | dropped | The CLI and the agent share `~/.jive/session.json` and `~/.jive/ssh/account.pub`; nothing to call |
| `ozy-virtual-security-key` | Virtual HID experiment that only logs bytes | dropped | Experiment; no local key |
| `npm` module | npm login, publish, trusted publishers, placeholders, deprecations | replaced | `@jive-sh/server` with `jive-resource-connector-package-registry-npm`, reached through `jive provision` |
| `npm-web-auth`, `npm-website` modules (uncommitted in ozy-cli's checkout) | Completing npm's web sign-in and registering a security key on npmjs.com | replaced | npm is the server's connector's job; these files belong to another thread and were left untouched |
| `templates` module (ejs package template) | Scaffolds a package | dropped | Packages are created from abstracts (26e7176) |
| `crypto`, `kep-map-store` modules | PRF-derived key handling and its cache | dropped | No local key |
| `ssh-config` module | Edits `~/.ssh/config` | dropped | jive configures `core.sshCommand` per repo instead |
| `os-platform` module (incl. `virtual-hid`) | Host processes, paths, virtual HID | replaced | jive-abstract-library's `OSPlatform`; virtual HID dropped with the experiment |

## jive modules and commands

| jive | What it does | Status | Reason |
| --- | --- | --- | --- |
| `jive login` | Passkey sign-in request (`signInRequests:open`/`claim`), then the account key's public half (`ssh:publicKey`), kept at `~/.jive/ssh/account.pub` | ported | One of the two ways to a session (Alex: "only 2 of them are available via cli") |
| `jive login --cicd` | Exchanges the job's GitHub ID token (audience `https://api.jive.sh`) for a pipeline session (`pipelineSessions:signIn`) | ported | The other way to a session; the deploy hook's first step |
| `jive whoami` | Prints the session's account (`accounts:me`) | ported | |
| `jive load <org> <repo>` | Adds the repo as a submodule by its https URL, checks out its submodules, and configures it and them as `jive init` does | ported | Takes over `git setup`'s signing config. Fetches and pushes go over SSH by config (`url."git@github.com:".insteadOf`, `core.sshCommand`); `.gitmodules` holds only https URLs |
| `jive unload`, `jive on` | Remove a loaded repo; run a command in one | ported | |
| `jive daemons`, `jive upgrade` | As in ozy-cli | ported | |
| `jive provision <kind> <name>` | Makes sure a resource instance exists, e.g. `jive provision connector-package-registry @jive-sh/server-client`; the organization's configured implementation (npm for jive-sh) does it | ported (0.4.0) | Calls `provision` (docs/jive_server_provision_api.md section 2); the instance is `jive.resources.<kind>.<name>` in `./package.json` or `--instance`. The server's `provision` isn't deployed yet, so it answers an error until then |
| deploy hook on `jive login --cicd` + `jive provision` | jive-abstract-library's deploy runs `bun x @jive-sh/jive@0.4.1 login --cicd`, then `provision connector-package-registry <name> --instance {"packageName":…}` | ported (jive-abstract-library 0.11.0) | The only provisioning path. The direct `packages:provision` call, the library's ID-token fetch and the switch were deleted after a real deploy signed in and reached `provision` |
| package git URLs through `connector-code-repository` | `jive load` asks the server for the repo's URLs; the organization's configured code-repository implementation (GitHub for jive-sh) answers | still to port | Needs a server call (proposed below). Until then `github.remoteUrls` builds `https://github.com/<org>/<repo>.git` and `git@github.com:…` itself |
| `jive-signing-agent` (daemon), `jive-ssh-sign` | The agent, and git's signing program | ported | |
| `session`, `account-key`, `jive-server`, `pipeline-identity`, `signing-agent` modules | Session file and sign-in; the account key; calls to `@jive-sh/server`; the job's ID token; the agent protocol | ported | New with this migration |
| `browser` module | Opens a URL with the platform's opener (`open`, `xdg-open`, `start`) | ported | The sign-in page; tests never use the real one |
| `auth`, `github` modules | The workspace's GitHub sign-in (OAuth, kept in `.jive/users`) and key registration on GitHub | dropped (deleted) | The aligned design (Alex, 2026-11-01): "the agent talks to the jive server and forwards the ssh signature request and the jive server does it"; jive signs in to nothing but Jive, and fetches and pushes over SSH through the agent |
| `tool-state` module | The workspace: its root, loaded repos, the GitHub user's tokens | ported | Lost its local SSH key handling and the GitHub user and tokens |
| `bun` module | `bun install` and `bun link` in a loaded repo | ported | |
| `oauth2` module | An interface for refresh-token storage nothing implemented | dropped (deleted) | Dead; GitHub OAuth lives in `github/oauth` |
| `templates` module and `jive create` | Listed no templates; `create` only printed a line | dropped (deleted) | Templates were removed for abstracts (26e7176); `jive create <kind>` will resolve `jive-abstract-<kind>` when built |
| `npm` module | Four methods that each died "not implemented" | dropped (deleted) | npm is the server's connector's job |
| `jive init` | Makes the current repository a workspace: .gitmodules to https at every depth, missing submodules checked out (checked-out ones keep their HEAD), and the root and every submodule configured to sign with the account key and push through the agent | ported (0.5.0) | Brought back as the workspace command for the cutover; the 0.3.0 stub only printed a line. URLs come from `github.remoteUrls` until the server has a code-repository call |
| `jive git setup` | Signed in, registered the key, configured the current repo or cloned one | dropped (deleted) | Alex: "git setup probably goes away honestly" |
| `jive update self` / `update repos`, `jive daemon`, `daemon` module | Empty stubs; an in-process daemon | dropped (deleted) | `jive upgrade`; daemons are `src/daemons/` entries |
| `ssh`, `yubikey` modules, local key selection | Local or YubiKey SSH keys under `.jive/ssh` | dropped (deleted) | The key is on the server |

## Deleted in this pass

- `src/modules/templates/` and the `create` command
- `src/modules/npm/`
- `src/modules/oauth2/`
- the `init` command and the YubiKey/local-key TODO block in `src/program.ts`
- `jive git setup`, with `git.currentRepositoryRoot`, `git.cloneWithAccountKey`, `git.configureSigning` (folded
  into `jive load`'s configuration), `git.configureWorkspace` (never called) and `github.authorizeKeyRegistration`
- `github.getVerifiedEmails`, `github.setupOrgs`, `github.setupRemoteRepo` (unused or "not implemented")
- the `git-url-parse` dependency (only `configureWorkspace` used it)

Earlier in the migration (0.1.0): `src/modules/ssh/`, `src/modules/yubikey/`, `src/modules/daemon/`,
`auth/ssh-key-selection.ts`, `src/scripts/get-cicd-config.ts`, `src/temp-libs/`, `.github/json-schema.json`, and
the `daemon` and `update` commands.

## Proposed server call: a code repository's URLs

**Default in effect, for the server thread to confirm or change:** `codeRepositories:remote` (a Convex query).

```ts
args:   { sessionToken: string; owner: string; name: string }
value:  { status: "found", fetchUrl: string, pushUrl: string }   // e.g. https://github.com/jive-sh/jive.git, git@github.com:jive-sh/jive.git
      | { status: "refused", reason: string }                    // no live session, no implementation configured, unknown repo
```

The server answers through the organization's configured `connector-code-repository` implementation (GitHub for
jive-sh), the same one-implementation-per-kind lookup as `resources:provision`. A person's session may call it.
`jive init` and `jive load` write `fetchUrl` into `.gitmodules`; `githubHttpsUrl` in `src/modules/git/github-remote.ts` is
then deleted.

## The jive block shape `jive provision` reads

The provision contract's open question 2 leaves this to jive. **Built in 0.4.0, a default Alex can change:** a package declares its instances
by kind, each instance by name, holding the shape that kind's contract defines:

```json
"jive": {
  "resources": {
    "connector-package-registry": { "@jive-sh/server-client": { "packageName": "@jive-sh/server-client" } }
  }
}
```

`jive provision <kind> <name>` sends `{ kind, instance: <that object> }`; `--instance '<json>'` gives the object
instead, which is how jive-abstract-library's deploy hook names the package it publishes. The library's manifest
schema doesn't validate `jive.resources` yet.

## Switching Alex's machine from ozy to jive

ozy-cli is deprecated only once every check in step 4 passes on his workspace. ozy's agent keeps running throughout;
nothing here stops or edits it, so rolling back is only git config (step 5).

**State on 2026-11-01 (read-only check):** `@jive-sh/jive` 0.4.1 is installed globally (`~/.bun/bin/jive`) and its
`jive-signing-agent` runs (launchd, `~/.jive/signing-agent.sock`), with no session and no account key. The chaine root
and its 11 submodules sign through `ozy-ssh-keygen`; 9 more repositories under `packages/` are git repositories the
root doesn't track (`@jive-sh/server`, `@jive-sh/extension`, `jive-abstract-app-expo`,
`jive-abstract-backend-convex`, `jive-abstract-resource`, `jive-abstract-resource-connector`,
`jive-abstract-resource-connector-package-registry`, `jive-resource-connector-package-registry-npm`,
`@chaine-dance/jive-test-package`). A tenth, a separate extension daemon package, has since moved into jive as
`jive-extension-daemon` (2026-11-05) and is deleted. The root `.gitmodules` names 12 `git@github.com:` URLs and has a staged change
from another thread.

### 1. Upgrade jive (no prompt)

```sh
jive upgrade && jive --version && jive daemons
```

Expect the new version, then `jive-daemon — @jive-sh/jive: running`.

### 2. Sign in to Jive (one passkey approval)

```sh
jive login
```

The jive.sh sign-in page opens; approve with the jive.sh passkey. It prints `Signed in to Jive as <handle>; the session ends …` and where the
account's public key went (`~/.jive/ssh/account.pub`); the server creates the key on this first call.


### 3. Set up the workspace with Jive

```sh
cd /Users/alex/github.com/chaine-dance/chaine && jive init
```

`jive init` uses the Git username and email from Account › Profile when both are set, and reports when it applies
them. If either field is unset or the profile is unavailable, it uses the workspace root's local identity or asks
for both values in a terminal. Run `jive init` again to apply the current profile to future commits.

The command rewrites existing `.gitmodules` URLs to `https://github.com/<owner>/<repo>` in the working tree,
syncs them, and checks out missing submodules. Already checked-out submodules keep their HEAD. With a profile
identity it configures the root, its submodules, and nested clones Jive already configured. The settings are local
to each repository, and the command leaves existing commits as they are.

```text
user.name           Git username
user.email          Git email
gpg.format          ssh
user.signingkey     ~/.jive/ssh/account.pub
commit.gpgsign      true
gpg.ssh.program     …/@jive-sh/jive/bin/jive-ssh-sign
core.sshCommand     …/@jive-sh/jive/bin/jive-ssh
ssh.variant         ssh
url.git@github.com:.insteadOf   https://github.com/
```

### 4. Check Alex's bar (every line must hold)

```sh
cd /Users/alex/github.com/chaine-dance/chaine
jive daemons | grep jive-daemon
jive whoami
SSH_AUTH_SOCK=$HOME/.jive/signing-agent.sock ssh-add -L | diff - $HOME/.jive/ssh/account.pub && echo "agent holds the account key"
jive-ssh -T git@github.com
for d in . $(git submodule foreach --quiet --recursive pwd) $(git ls-files --others --exclude-standard --directory | sed -n 's#/$##p'); do [ -e "$d/.git" ] || continue; p=$(git -C "$d" config gpg.ssh.program); s=$(git -C "$d" config core.sshCommand); v=$(git -C "$d" config ssh.variant); u=$(git -C "$d" config url.git@github.com:.insteadOf); case "$p,$s,$v,$u" in */jive-ssh-sign,*/jive-ssh,ssh,https://github.com/) ;; *) echo "NOT ON JIVE: $d";; esac; done; echo "repo check done"
for f in .gitmodules $(git submodule foreach --quiet --recursive 'test -f .gitmodules && echo "$toplevel/$sm_path/.gitmodules"'); do grep -H "url = git@" "$f"; done; echo ".gitmodules check done"
```

Expect: the agent `running`; the account's handle; `agent holds the account key`; `Hi ozyman42! You've successfully
authenticated` (GitHub knows the account key; `Permission denied (publickey)` means it doesn't, and jive adds no
GitHub sign-in to fix that); no `NOT ON JIVE` line before `repo check done`; no `url = git@` line before
`.gitmodules check done`. Then a signed commit in a scratch repository verifies with `ssh-keygen -Y verify`, and
`git ls-remote` and a push of a scratch branch (deleted afterwards) to a jive-sh repository go through the agent.

### 5. Roll back to ozy (if any check fails)

```sh
cd /Users/alex/github.com/chaine-dance/chaine
for d in . $(git submodule foreach --quiet --recursive pwd) $(git ls-files --others --exclude-standard --directory | sed -n 's#/$##p'); do [ -e "$d/.git" ] || continue; [ -f "$d/.gitmodules" ] && git -C "$d" restore --worktree .gitmodules; done
git submodule sync --recursive
for d in . $(git submodule foreach --quiet --recursive pwd) $(git ls-files --others --exclude-standard --directory | sed -n 's#/$##p'); do [ -e "$d/.git" ] || continue
  git -C "$d" config gpg.ssh.program /Users/alex/.bun/install/global/node_modules/@ozyman42/ozy-cli/bin/ozy-ssh-keygen
  git -C "$d" config user.signingkey /Users/alex/.ssh/jive-immense-shadowed-camp.pub
  git -C "$d" config --unset core.sshCommand; git -C "$d" config --unset ssh.variant; git -C "$d" config --unset url.git@github.com:.insteadOf
done
```

This restores each `.gitmodules` to its staged version (the other thread's change stays staged) and syncs it back into
the submodules' remotes, then puts back ozy's `gpg.ssh.program` and signing key and removes jive's SSH config. ozy's
agent never stopped, so signing works again at once. `jive` stays installed and idle.
