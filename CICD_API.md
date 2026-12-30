# Jive's Universal CI/CD Contract

Jive's [reusable pipeline](.github/workflows/reusable-pipeline.yml) lets any package run builds,
audits, assembly, and deployments without writing custom GitHub Actions YAML. Jive orchestrates
standard `package.json` scripts that act as userland hooks; each abstract implements those hooks
for its package kind, and packages extend an abstract without hand-writing CI logic.

## The CI/CD Hooks

Packages define the following six scripts:

```json
{
  "scripts": {
    "jive:cicd:build:plan": "jive-library cicd build-plan",
    "jive:cicd:build": "jive-library cicd build",
    "jive:cicd:audit": "jive-library cicd audit",
    "jive:cicd:deploy:plan": "jive-library cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-library cicd upload-artifacts",
    "jive:cicd:deploy": "jive-library cicd deploy"
  }
}
```

Those subcommands read the input variables described below and honor the stdout rules, so a
package that extends an abstract unchanged writes no hook code of its own. A package that
needs different behavior for one hook replaces that single script; the rest keep delegating.

`build` finishes by installing its own output into the workspace, so a later `audit` exercises
the package the way a consumer machine would rather than the way the source tree does.

An abstract's repo cannot install itself from the registry, so it bootstraps: its own
`jive:cicd:build:plan` and `jive:cicd:build` run the CLI from source,
and every later hook uses the binary that build installed. That also makes each pipeline run an
integration test of the abstract against current source rather than its last release. A hook
that bootstraps must keep its build and install output off stdout when the pipeline parses it —
`build:plan` and `deploy:plan` are the cases that matter, since package manager
progress would otherwise land in the JSON the pipeline reads.

## Pipeline Jobs

1. **`context` (`Load Context`):** Runs on `ubuntu-latest`, computes `JIVE_PIPELINE_CONTEXT`, and runs `jive:cicd:build:plan`.
2. **`build` (`Build & Audit (<id>)`):** Matrix job over `tasks` from `build:plan` (skipped cleanly when `tasks` is `[]`). Each matrix entry runs on `task.runsOn` with `JIVE_BUILD_TARGET=<task.id>`, sets up `task.requiredSecrets`, runs `jive:cicd:build` and `jive:cicd:audit`, and uploads `dist/` (when present) as artifact `platform-output-<task.id>`.
3. **`assemble` (`Assemble & Plan Deploy`):** Runs once after the `build` matrix succeeds, unconditionally on `ubuntu-latest`. Installs dependencies, downloads all `platform-output-*` artifacts into `dist/` (never invoking `jive:cicd:build`), sets up `assembleRequiredSecrets` from the repository's own secrets (`phase: build`), invokes unified `jive:cicd:deploy:plan`, runs `jive:cicd:upload-artifacts`, uploads the unified `build-output` artifact when deployments are scheduled, and base64-encodes the deploy plan for `read-deploy-plan`.
4. **`read-deploy-plan` (`Read Deploy Plan`):** Runs on `ubuntu-latest` without reading any secrets (so GitHub Actions secret masks cannot drop JSON outputs) and decodes the deploy plan for `deploy`.
5. **`deploy` (`<task.name>`):** Matrix job over `tasks` from `deploy:plan` (skipped cleanly when `tasks` is `[]`). Each matrix entry runs on `task.runsOn` in GitHub environment `task.environment` with URL `task.url`, sets up `task.requiredSecrets` (asking Jive via OIDC for any secret the repository does not set), and runs `jive:cicd:deploy`.

## Hook Inputs

Every hook is invoked as `bun run <script-name>`, without positional arguments.

### `JIVE_PIPELINE_CONTEXT`

`JIVE_PIPELINE_CONTEXT` describes the run and is computed once per workflow in `context`. It is
identical in every job and passed to `build:plan`, `build`, `audit`, `deploy:plan`,
`upload-artifacts`, and `deploy`:

```json
{
  "provider": "Github",
  "repository": { "owner": "jive-sh", "name": "jive-abstract-library" },
  "sourceBranch": "feature/example",
  "sourceCommitSha": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  "event": { "type": "PULL_REQUEST", "id": "42", "destinationBranch": "main" }
}
```

| Field | Contract |
| --- | --- |
| `provider` | `"Github"` or `"Gitlab"`. |
| `repository` | `owner` and `name` of the repository being built. |
| `sourceBranch` | The branch the work is on — a pull request's source branch, otherwise the branch built. |
| `sourceCommitSha` | The commit that was pushed. Never a merge commit synthesized by the provider for a pull request. |
| `event` | Tagged union: `PULL_REQUEST` with `id` and `destinationBranch`, or `COMMIT`, or `DIRECT_WORKFLOW_RUN`. |

Because `event` is tagged, a field only exists where it is meaningful: there is no PR number
to ignore on a push, and no null branch to guard against.

### `JIVE_BUILD_TARGET`

`JIVE_BUILD_TARGET` is a bare string passed to `jive:cicd:build` and `jive:cicd:audit` in each
`build` matrix job. It equals the current task's `id` (for example `base`, `linux-x64`, or
`darwin-arm64`). `jive:cicd:build` runs only in the `build` matrix — never in the post-matrix
`assemble` job.

### `JIVE_DEPLOY_ENVIRONMENT`

`JIVE_DEPLOY_ENVIRONMENT` is a bare string, not JSON. It is passed to `jive:cicd:deploy` and
equals the deploy task's `environment` (for example `latest` or `Preview`). `jive:cicd:deploy:plan`
does **not** receive `JIVE_DEPLOY_ENVIRONMENT` because it plans all deploy targets for the run in
one call.

### `GITHUB_TOKEN`

`jive:cicd:audit` receives `GITHUB_TOKEN`, the run's own token with `contents: read`, so it can
read the run history of the branch it builds (`jive-library` tests only what changed since the
branch's last passed run).

### Secret Setup

Secret setup puts each secret listed in the current task's `requiredSecrets` into the hooks'
environment under that name, and nothing else. It takes a secret from the repository's own secrets
when the repository sets it.
In the `deploy` job, it asks Jive for each one the repository does not set: the job signs in to
`@jive-sh/server` with its GitHub Actions ID token (`id-token: write`), and Jive hands over each
secret a connector of the repository's organization provides (`NPM_TOKEN` from its npm connection
today). Jive decides this from the token's claims, never from the repository: only the shared
pipeline's `deploy` job, run from `jive-sh/jive`'s `main` on the repository's `main` after a push
or manual run, in a repository of an organization registered with Jive, receives one.

A `deploy` job still missing a required secret fails before `jive:cicd:deploy` runs, naming each
missing secret and Jive's reason. The `build` and `assemble` jobs never ask Jive: they set what
the repository sets (from `task.requiredSecrets` in `build` and `assembleRequiredSecrets` in
`assemble`) and list the rest as deferred to `deploy`. A hook in `build` or `assemble` must
therefore not depend on a secret left to Jive.

## Hook Overview

| Script | Input | Output |
| --- | --- | --- |
| `jive:cicd:build:plan` | `JIVE_PIPELINE_CONTEXT: PipelineContext` | `BuildPlan` JSON |
| `jive:cicd:build` | `JIVE_BUILD_TARGET: string`, `JIVE_PIPELINE_CONTEXT: PipelineContext` | `void` |
| `jive:cicd:audit` | `GITHUB_TOKEN: string`, `JIVE_BUILD_TARGET: string`, `JIVE_PIPELINE_CONTEXT: PipelineContext` | `void` |
| `jive:cicd:deploy:plan` | `JIVE_PIPELINE_CONTEXT: PipelineContext` | `UnifiedDeployPlan` JSON |
| `jive:cicd:upload-artifacts` | `JIVE_PIPELINE_CONTEXT: PipelineContext` | `void` |
| `jive:cicd:deploy` | `JIVE_DEPLOY_ENVIRONMENT: string`, `JIVE_PIPELINE_CONTEXT: PipelineContext` | `void` |

All scripts must exit zero on success and nonzero on failure. For stdout-parsed hooks
(`build:plan` and `deploy:plan`), print only the documented JSON object on stdout and send
diagnostics to stderr. Other hooks may log to stdout or stderr; their logs are not parsed.
Scripts do not write GitHub Actions outputs themselves.

Define every hook reached by your pipeline. Jive does not skip missing scripts. A hook with no
work can be an explicit successful no-op, except that plan hooks must still print valid JSON.

## Shared Runner Selector (`RunsOn`)

Both `build:plan` and `deploy:plan` select runners with a `RunsOn` value matching GitHub Actions'
`runs-on` syntax:

```ts
type RunsOn =
  | string // non-empty runner label, e.g. "ubuntu-latest"
  | [string, ...string[]] // non-empty array of non-empty labels
  | { group?: string; labels?: string | [string, ...string[]] }; // at least one of group or labels
```

## `jive:cicd:build:plan`

Runs in the `context` job on `ubuntu-latest` after checkout, Bun setup, and dependency
installation (unless `prepare_workspace_in_deploy` is enabled). Secret setup has not run yet.

Receives `JIVE_PIPELINE_CONTEXT` and prints one JSON object matching `BuildPlan`:

```ts
type BuildPlan = {
  tasks: Array<{
    id: string; // non-empty, unique across tasks, no whitespace or / \ : " < > | * ?
    runsOn: RunsOn;
    requiredSecrets?: string[]; // defaults to [] when omitted
  }>;
  ordering: "parallel" | "sequential";
  assembleRequiredSecrets?: string[]; // defaults to [] when omitted; repository secrets for deploy:plan and upload-artifacts
};
```

Example for a multi-platform library:

```json
{
  "tasks": [
    { "id": "base", "runsOn": "ubuntu-latest", "requiredSecrets": [] },
    { "id": "linux-x64", "runsOn": "ubuntu-latest", "requiredSecrets": [] },
    { "id": "darwin-arm64", "runsOn": "macos-latest", "requiredSecrets": [] }
  ],
  "ordering": "parallel"
}
```

Example skipping build cleanly (for example on a pull request when PR builds are disabled):

```json
{
  "tasks": [],
  "ordering": "parallel"
}
```

Validation rules:

- Extra unknown keys are rejected (`onExcessProperty: "error"`).
- `requiredSecrets` and `assembleRequiredSecrets` may be omitted (normalized to `[]`), but must not be `null` or contain empty strings. `tasks[].requiredSecrets` are scoped to their individual `build` matrix jobs and are never automatically forwarded to `assemble`.
- Each task `id` must be unique and valid as part of the `platform-output-<id>` artifact name.
- `ordering: "sequential"` runs matrix entries one at a time (`max-parallel: 1`); `"parallel"` runs them concurrently (`max-parallel: 256`).
- Returning `tasks: []` skips `build`, `assemble`, `read-deploy-plan`, and `deploy`, and the workflow succeeds.

## `jive:cicd:build` and Post-Matrix Assembly

- **Per-target `build` matrix jobs (`JIVE_BUILD_TARGET=<task.id>`):** `jive:cicd:build` runs only in the `build` matrix (including any base package leg such as `base`, alongside per-platform legs such as `linux-x64` or `darwin-arm64`). Each leg compiles, bundles, or prepares its output under `dist/` (for example `dist/base/` or `dist/linux-x64/`), and installs locally if `jive:cicd:audit` tests the installed package. After `audit` succeeds, the job uploads `dist/` (when present) as `platform-output-<task.id>` using `actions/upload-artifact@v7`.
- **Post-matrix `assemble` job (`ubuntu-latest`):** Runs once after all matrix build/audit jobs succeed. The job checks out the repository, installs dependencies, downloads all `platform-output-*` artifacts into `dist/` (`actions/download-artifact@v4` with `pattern: platform-output-*`, `merge-multiple: true`, `path: dist`), sets up `assembleRequiredSecrets` (`phase: build`), runs `jive:cicd:deploy:plan`, runs `jive:cicd:upload-artifacts`, and uploads `build-output` when deployments are scheduled. It never invokes `jive:cicd:build`. GitHub Actions artifact transport strips POSIX executable bits, so abstracts that ship executables restore executable permissions in their own packaging or deploy hooks.

## `jive:cicd:audit`

Runs after `jive:cicd:build` in each `build` matrix job. Perform unit tests, linting, type
checking, or other checks for the current `JIVE_BUILD_TARGET`. There is no structured stdout
result; exit nonzero to stop assembly and deployment.

## `jive:cicd:deploy:plan`

Runs once in the `assemble` job after downloaded matrix outputs are merged into `dist/` and before `jive:cicd:upload-artifacts`. Receives
`JIVE_PIPELINE_CONTEXT` (and no `JIVE_DEPLOY_ENVIRONMENT`) and owns all branch, event, preview,
and version-bump decisions. Prints one JSON object matching `UnifiedDeployPlan`:

```ts
type UnifiedDeployPlan = {
  tasks: Array<{
    name: string; // display name for the deploy job, e.g. "Publish Tag latest"
    environment: string; // GitHub Actions environment name and JIVE_DEPLOY_ENVIRONMENT
    url: string; // absolute HTTP(S) URL for the GitHub deployment link
    runsOn: RunsOn;
    requiredSecrets?: string[]; // defaults to [] when omitted
  }>;
  ordering: "parallel" | "sequential";
};
```

Example publishing a package to npm:

```json
{
  "tasks": [
    {
      "name": "Publish Tag latest",
      "environment": "latest",
      "url": "https://www.npmjs.com/package/@jive-sh/jive/v/0.42.0",
      "runsOn": "ubuntu-latest",
      "requiredSecrets": ["NPM_TOKEN"]
    }
  ],
  "ordering": "sequential"
}
```

Example when nothing should deploy (for example an unmapped branch, or a library whose version is
already published):

```json
{
  "tasks": [],
  "ordering": "parallel"
}
```

Validation rules:

- Extra unknown keys are rejected (`onExcessProperty: "error"`).
- `url` must be an absolute `http:` or `https:` URL containing no whitespace.
- `requiredSecrets` defaults to `[]` when omitted and must not be `null`.
- When `tasks` is `[]`, `will-deploy` is `false`, `build-output` is not uploaded, the `deploy` job is skipped, and the workflow succeeds.
- `ordering: "sequential"` runs deploy tasks one at a time (`max-parallel: 1`) in listed order; `"parallel"` runs them all at once (`max-parallel: 256`).

## `jive:cicd:upload-artifacts`

Runs in `assemble` after deploy planning, including when no deployment is
scheduled. Receives `JIVE_PIPELINE_CONTEXT` and has no structured stdout result.

After this hook succeeds, if `will-deploy` is `true`, Jive uploads `.` (excluding `node_modules`,
including hidden files) as the unified `build-output` workflow artifact. The `deploy` job
downloads `build-output` and runs `bun install --frozen-lockfile` without checking out the
repository (unless `prepare_workspace_in_deploy` is `true`), so the workspace must contain every
assembled file the deploy hook needs besides `node_modules`.

## `jive:cicd:deploy`

Runs once per planned deploy task after artifact download (or workspace preparation when
`prepare_workspace_in_deploy` is `true`), Bun setup, dependency installation, and secret setup.
Reads the target environment from `JIVE_DEPLOY_ENVIRONMENT` and run metadata from
`JIVE_PIPELINE_CONTEXT`, then performs the deployment. Each matrix job runs in the GitHub Actions
environment named `task.environment` with URL `task.url`. Printing a URL here does not change the
GitHub deployment URL resolved by `deploy:plan`.

## Trying Hooks Locally

Supply `JIVE_PIPELINE_CONTEXT` manually when testing plan hooks outside CI:

```sh
JIVE_PIPELINE_CONTEXT='{"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"feature/example","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"PULL_REQUEST","id":"42","destinationBranch":"main"}}' \
  bun run jive:cicd:build:plan
```

```sh
JIVE_PIPELINE_CONTEXT='{"provider":"Github","repository":{"owner":"jive-sh","name":"example"},"sourceBranch":"main","sourceCommitSha":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678","event":{"type":"COMMIT"}}' \
  bun run jive:cicd:deploy:plan
```

`JIVE_PIPELINE_CONTEXT` is a complete value, not an abbreviation — every field above is present
in a real run, and there are no others. Build, upload, and deploy hooks can have side effects;
these examples invoke only planning hooks.

## Abstract `package.json` Validation

A package's `package.json` is validated against the JSON Schema of the Jive abstract that package
extends — a library package, for example, extends `jive-abstract-library`. The abstract's build
renders that schema to `package.schema.json`, a gitignored sibling of `package.json`, and points
the manifest's `$schema` at it so an editor validates the config as you type. Rebuilding refreshes
it.

```json
{
  "$schema": "./package.schema.json"
}
```
