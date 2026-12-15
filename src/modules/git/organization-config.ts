import * as e from "effect";
import * as path from "node:path";
import type { EffectGen } from "effective-modules";
import type { IOSPlatform } from "jive-abstract-library";
import { installedCommandPath, SIGNING_COMMAND_NAME, SSH_COMMAND_NAME } from "@/constants";
import { BadPreconditionsError } from "@/errors";
import { jiveHomePaths, organizationPublicKeyFile } from "@/jive-home";
import { shellQuote } from "@/modules/command-echo/shell-command";
import type { GitHubRepositoryName } from "@/modules/github/repository-name";
import { RepositoryRead } from "@/modules/organizations/repository-read";
import { repositoryId, validGitIdentity } from "@/modules/organizations/resolve-repositories";
import { OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import type { GitIdentity } from "./identity";
import { GITHUB_HTTPS, GITHUB_SSH, githubHttpsUrl, repoOfGitHubRemote } from "./github-remote";
import type { ConfiguredRepository, RepositoryBinding } from "./organization-access";

// Proposed local format. These are selectors for a new authorization, never a persisted grant or daemon observation.
const contextKey = "jive.gitbinding";
const observed = RepositoryRead.members[1].fields.candidate.fields;
const RepositoryContext = e.Schema.Struct({
  accountId: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
  organizationId: OrganizationPublicKey.fields.organizationId,
  organization: OrganizationPublicKey.fields.organization,
  connectionId: observed.connectionId,
  immutableId: observed.immutableId,
  ownerImmutableId: observed.ownerImmutableId,
  url: e.Schema.String.check(e.Schema.isPattern(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/)),
});
export type RepositoryContext = typeof RepositoryContext.Type;
export const validRepositoryContext = e.Schema.is(RepositoryContext);
const decodeContext = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(RepositoryContext), { onExcessProperty: "error" });
export const repositoryContext = (binding: Omit<RepositoryBinding, "label" | "observationId">): RepositoryContext => ({
  accountId: binding.accountId,
  organizationId: binding.organizationId,
  organization: binding.organization,
  connectionId: binding.connectionId,
  immutableId: binding.immutableId,
  ownerImmutableId: binding.ownerImmutableId,
  url: binding.transport.url,
});

export interface GitLocation {
  readonly directory: string;
  /** A deinitialized submodule still has local configuration, but may have no working directory. */
  readonly retained?: { readonly gitDirectory: string; readonly parent: string };
}

export interface GitBinding {
  readonly binding: Omit<ConfiguredRepository, "label" | "observationId">;
  readonly sshProgram: string;
}

export function transportSettings({ binding, sshProgram }: GitBinding, fetchLocation?: GitLocation) {
  // Git clears its repository environment before running SSH. Only a fetch into a deinitialized submodule
  // runs from its parent's directory. Restore Git's two explicit paths for that invocation alone.
  const location = fetchLocation?.retained
    ? `GIT_DIR=${shellQuote(fetchLocation.retained.gitDirectory)} GIT_WORK_TREE=${shellQuote(fetchLocation.directory)} `
    : "";
  return {
    "core.sshcommand": `${location}${shellQuote(sshProgram)} -i ${shellQuote(binding.publicKeyFile)} -o IdentitiesOnly=yes`,
    "ssh.variant": "ssh",
  };
}

/** Index updates and checkout commands must not invoke local hooks while switching credentials. */
export const isolatedGitOptions = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false"];

export const gitConflict = (cause: string) => new BadPreconditionsError({
  cause, fix: "Review the Git environment, repository settings and organization access before trying again",
});

const rewrite = `url.${GITHUB_SSH}.insteadof`;
const signingProgram = "gpg.ssh.program";
const signingKey = "user.signingkey";
const sshCommand = "core.sshcommand";
const originUrl = "remote.origin.url";
const markers: Readonly<Record<string, string>> = {
  [signingProgram]: "jive.signingprogram",
  [signingKey]: "jive.signingkey",
  [sshCommand]: "jive.sshcommand",
  [originUrl]: "jive.originurl",
  "ssh.variant": "jive.sshvariant",
  "commit.gpgsign": "jive.gpgsign",
  "gpg.format": "jive.gpgformat",
  "user.name": "jive.authorname",
  "user.email": "jive.authoremail",
};
const previousAuthor: Readonly<Record<string, string>> = {
  "user.name": "jive.previousname",
  "user.email": "jive.previousemail",
};
const configKeys = "^(core\\.sshcommand|ssh\\.variant|user\\.(name|email|signingkey)|gpg\\.(format|ssh\\.program)|commit\\.gpgsign|jive\\..*|remote\\.origin\\.(url|pushurl|vcs|uploadpack|receivepack)|remote\\.pushdefault|branch\\..*\\.(remote|pushremote)|url\\..*\\.(insteadof|pushinsteadof))$";

type Config = ReadonlyMap<string, ReadonlyArray<string>>;

function single(config: Config, key: string) {
  const values = config.get(key);
  return values?.length === 1 ? values[0] : undefined;
}

function managedSettings(input: { readonly local: Config; readonly accountFile: string; readonly accountCommand: string; readonly sshProgram: string }) {
  const { local, accountFile, accountCommand, sshProgram } = input;
  const signer = single(local, signingProgram);
  const ssh = single(local, sshCommand);
  const key = single(local, signingKey);
  const managed = new Set<string>();
  if (e.Option.isSome(decodeContext(single(local, contextKey)))) managed.add(contextKey);
  for (const [key, marker] of Object.entries(markers)) {
    if (local.has(marker) && single(local, marker) !== undefined && single(local, marker) === single(local, key)) managed.add(key);
  }
  // Account clients overwrite individual settings without updating the organization markers.
  const hasMarkers = local.has(contextKey) || Object.values(markers).some(marker => local.has(marker));
  const jiveSigner = signer !== undefined && [SIGNING_COMMAND_NAME, SIGNING_COMMAND_NAME + ".exe", "jive-ssh-keygen"].includes(path.basename(signer));
  const accountSsh = ssh === accountCommand || ssh === SSH_COMMAND_NAME ||
    (jiveSigner && signer !== undefined && ssh === shellQuote(installedCommandPath(signer, SSH_COMMAND_NAME)));
  // Only infer an unmarked organization's key and origin when no markers exist to identify manual replacements.
  const previousOrganization = !hasMarkers && jiveSigner && ssh?.startsWith(shellQuote(sshProgram) + " -i ") && ssh.endsWith(" -o IdentitiesOnly=yes");
  if (jiveSigner && (accountSsh || key === accountFile || previousOrganization)) managed.add(signingProgram);
  if (key === accountFile || (key !== undefined && previousOrganization)) managed.add(signingKey);
  if (accountSsh || previousOrganization) managed.add(sshCommand);
  if (previousOrganization && single(local, originUrl)) managed.add(originUrl);
  if ((accountSsh || previousOrganization) && single(local, "ssh.variant") === "ssh") managed.add("ssh.variant");
  if (jiveSigner && (key === accountFile || previousOrganization)) {
    if (single(local, "gpg.format") === "ssh") managed.add("gpg.format");
    if (single(local, "commit.gpgsign") === "true") managed.add("commit.gpgsign");
  }
  if ((accountSsh || key === accountFile) && local.get(rewrite)?.includes(GITHUB_HTTPS)) managed.add(rewrite);
  return managed;
}

/** Read Git's own resolution in the repository that will use a key. Never echo untrusted config or stderr. */
export class OrganizationConfig {
  constructor(private readonly os: IOSPlatform, readonly location: GitLocation) {}

  *run(args: ReadonlyArray<string>, missing = false): EffectGen<string, BadPreconditionsError> {
    const { directory, retained } = this.location;
    const target = retained ? [`--git-dir=${retained.gitDirectory}`, `--work-tree=${directory}`] : [];
    const failure = () => gitConflict(`Cannot apply or verify organization Git settings in ${directory}`);
    const result = yield* e.pipe(
      e.Effect.gen(() => this.os.spawnProcess({
        command: "git", cwd: retained?.parent ?? directory,
        args: [...target, ...isolatedGitOptions, ...args],
        stdout: "pipe", stderr: "pipe",
      })),
      e.Effect.mapError(failure),
    );
    if (missing && result.exitCode === 1 && result.stderr === "") return "";
    if (result.exitCode !== 0) return yield* failure();
    return result.stdout;
  }

  private *config(local: boolean, pattern = configKeys): EffectGen<Config, BadPreconditionsError> {
    const data = yield* this.run(["config", ...(local ? ["--local", "--no-includes"] : ["--includes"]), "--null", "--get-regexp", pattern], true);
    const values = new Map<string, string[]>();
    for (const item of data.split("\0")) {
      if (!item) continue;
      const separator = item.indexOf("\n");
      const key = separator < 0 ? item : item.slice(0, separator);
      values.set(key, [...(values.get(key) ?? []), separator < 0 ? "" : item.slice(separator + 1)]);
    }
    return values;
  }

  *hasCommit(target: string): EffectGen<boolean, BadPreconditionsError> {
    return (yield* this.run(["--no-lazy-fetch", "rev-parse", "--quiet", "--verify", `${target}^{commit}`], true)).trim() === target;
  }

  /** Only a repository's own config can select a binding. Legacy calls can also run outside a repository. */
  *sshContext(): EffectGen<e.Option.Option<RepositoryContext & { readonly gitIdentity: GitIdentity }>, BadPreconditionsError> {
    // --local alone is fatal outside a repository. With -z, Git emits scope and value as separate NUL fields.
    const raw = yield* this.run(["config", "--no-includes", "--show-scope", "--null", "--get-all", contextKey], true);
    if (!raw.split("\0").some((field, index) => index % 2 === 0 && field === "local")) return e.Option.none();
    const local = yield* this.config(true);
    const maybeContext = decodeContext(single(local, contextKey));
    const invalid = () => gitConflict("Cannot confirm the local organization Git binding");
    if (e.Option.isNone(maybeContext)) return yield* invalid();
    const context = maybeContext.value;
    const gitIdentity = { name: single(local, "user.name") ?? "", email: single(local, "user.email") ?? "" };
    const maybeRepo = repoOfGitHubRemote(context.url);
    const maybeFile = organizationPublicKeyFile({ homeDirectory: yield* this.os.getHomeDirectory(), organization: context.organization });
    if (!validGitIdentity(gitIdentity) || e.Option.isNone(maybeRepo) || e.Option.isNone(maybeFile)) return yield* invalid();
    yield* this.verify({
      sshProgram: installedCommandPath(yield* this.os.getExecutablePath(), SSH_COMMAND_NAME),
      binding: {
        ...context, gitIdentity, transport: { url: context.url }, publicKeyFile: maybeFile.value,
        repository: { owner: maybeRepo.value.org, name: maybeRepo.value.repo },
      },
    }, true);
    return e.Option.some({ ...context, gitIdentity });
  }

  *origin(): EffectGen<e.Option.Option<GitHubRepositoryName>, BadPreconditionsError> {
    const local = yield* this.config(true);
    const url = single(local, originUrl);
    if (local.has(originUrl) && (url === undefined || /[\r\n]/.test(url))) {
      return yield* gitConflict(`Expected one origin URL in ${this.location.directory}`);
    }
    if (!url) return e.Option.none();
    return e.Option.map(repoOfGitHubRemote(url), ({ org, repo }) => ({ owner: org, name: repo }));
  }

  *requireOrigin(repository: GitHubRepositoryName): EffectGen<void, BadPreconditionsError> {
    if (!e.Option.exists(yield* this.origin(), (current) => repositoryId(current) === repositoryId(repository))) {
      return yield* gitConflict(`The checkout at ${this.location.directory} has a different origin`);
    }
  }

  /** Git loads configured hooks independently of core.hooksPath. Never read or print their commands. */
  *requireNoConfiguredHooks(): EffectGen<void, BadPreconditionsError> {
    const events = yield* this.config(false, "^hook\\..*\\.event$");
    for (const [key, values] of events) {
      // An empty event clears all earlier registrations for this hook.
      if (values.at(-1) === "") continue;
      const enabled = key.replace(/\.event$/, ".enabled");
      if ((yield* this.run(["config", "--includes", "--type=bool", "--get", enabled], true)).trim() !== "false") {
        return yield* gitConflict(`A configured Git hook could run during organization setup in ${this.location.directory}`);
      }
    }
  }

  *checkDestination(url: string): EffectGen<void, BadPreconditionsError> {
    yield* this.requireNoConfiguredHooks();
    // Also works outside a repository, where Git cannot resolve a named remote yet.
    const config = yield* this.config(false);
    for (const [key, values] of config) {
      if (key.startsWith("url.") && values.some((prefix) => url.startsWith(prefix))) {
        return yield* gitConflict(`A Git URL rewrite conflicts with the selected transport in ${this.location.directory}`);
      }
    }
  }

  private *settings(input: GitBinding) {
    const context = repositoryContext(input.binding);
    const file = organizationPublicKeyFile({ homeDirectory: yield* this.os.getHomeDirectory(), organization: context.organization });
    if (!validRepositoryContext(context) || !e.Option.contains(file, input.binding.publicKeyFile)) {
      return yield* gitConflict("Cannot confirm the local organization Git binding");
    }
    return {
      [originUrl]: input.binding.transport.url,
      "user.name": input.binding.gitIdentity.name,
      "user.email": input.binding.gitIdentity.email,
      [signingKey]: input.binding.publicKeyFile,
      [signingProgram]: installedCommandPath(yield* this.os.getExecutablePath(), SIGNING_COMMAND_NAME),
      "gpg.format": "ssh", "commit.gpgsign": "true",
      ...transportSettings(input),
      [contextKey]: JSON.stringify(context),
    };
  }

  private *managed(local: Config, sshProgram: string) {
    return managedSettings({
      local, sshProgram,
      accountFile: jiveHomePaths(yield* this.os.getHomeDirectory()).accountPublicKeyFile,
      accountCommand: shellQuote(installedCommandPath(yield* this.os.getExecutablePath(), SSH_COMMAND_NAME)),
    });
  }

  *verify(input: GitBinding, installed = false): EffectGen<void, BadPreconditionsError> {
    const { directory } = this.location;
    const local = yield* this.config(true);
    const effective = yield* this.config(false);
    const managed = yield* this.managed(local, input.sshProgram);
    const settings = yield* this.settings(input);
    yield* this.requireOrigin(input.binding.repository);
    yield* this.checkDestination(settings[originUrl]);
    // Preview the two defaults we will write, leaving Git's role-specific settings and environment in effect.
    const { name, email } = input.binding.gitIdentity;
    const defaults = installed ? [] : ["-c", `user.name=${name}`, "-c", `user.email=${email}`];
    for (const variable of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
      const identity = yield* this.run([...defaults, "var", variable]);
      if (!identity.startsWith(`${name} <${email}> `)) {
        return yield* gitConflict(`Git's ${variable} does not match the selected Git host connection in ${directory}`);
      }
    }
    const conflict = () => gitConflict(`Conflicting Git signing, SSH or remote settings in ${directory}`);
    if (single(effective, originUrl) !== single(local, originUrl) || effective.has("remote.origin.pushurl") ||
        effective.has("remote.origin.vcs") || effective.has("remote.origin.uploadpack") || effective.has("remote.origin.receivepack")) {
      return yield* conflict();
    }
    for (const [key, values] of effective) {
      if ((key === "remote.pushdefault" || (key.startsWith("branch.") && key.endsWith("remote"))) && values.some(value => value !== "origin")) {
        return yield* conflict();
      }
    }
    for (const [key, value] of Object.entries(settings)) {
      if (installed) {
        if (single(local, key) !== value || effective.get(key)?.at(-1) !== value) return yield* conflict();
      } else if (key !== originUrl) {
        if (local.has(key) && single(local, key) === undefined) return yield* conflict();
        if (!previousAuthor[key] && local.has(key) && !managed.has(key) && single(local, key) !== value) return yield* conflict();
        if ((key === sshCommand || key === "ssh.variant") && effective.has(key) &&
            effective.get(key)?.at(-1) !== value && (!managed.has(key) || effective.get(key)?.at(-1) !== single(local, key))) {
          return yield* conflict();
        }
      }
    }
    for (const flags of [[], ["--push"]]) {
      const resolved = (yield* this.run(["remote", "get-url", ...flags, "--all", "origin"])).replace(/\n$/, "");
      const current = single(local, originUrl)!;
      const expected = installed ? settings[originUrl] : current;
      if (resolved !== expected && !(managed.has(rewrite) && current.startsWith(GITHUB_HTTPS) && !installed &&
          resolved === GITHUB_SSH + current.slice(GITHUB_HTTPS.length))) return yield* conflict();
    }
  }

  private *unset(key: string, value: string) {
    yield* this.run(["config", "--local", "--fixed-value", "--unset-all", "--", key, value]);
  }

  *bind(input: GitBinding): EffectGen<void, BadPreconditionsError> {
    yield* this.verify(input);
    const settings = yield* this.settings(input);
    const local = yield* this.config(true);
    const managed = yield* this.managed(local, input.sshProgram);
    if (managed.has(rewrite)) yield* this.unset(rewrite, GITHUB_HTTPS);
    for (const [key, value] of Object.entries(settings)) {
      const current = single(local, key);
      const marker = markers[key];
      // Remember only changes Jive owns. A re-init must not claim an independently configured matching value.
      if (!managed.has(key) && current === value) continue;
      const previous = previousAuthor[key];
      if (previous && !managed.has(key)) {
        if (current !== undefined) yield* this.run(["config", "--local", "--replace-all", "--", previous, current]);
        else if (local.has(previous)) yield* this.run(["config", "--local", "--unset-all", previous]);
      }
      if (marker && single(local, marker) !== value) yield* this.run(["config", "--local", "--replace-all", "--", marker, value]);
      if (current !== value) yield* this.run(["config", "--local", "--", key, value]);
    }
    yield* this.verify(input, true);
  }

  *disable({ sshProgram, accountId }: { readonly sshProgram: string; readonly accountId: string }): EffectGen<void, BadPreconditionsError> {
    const local = yield* this.config(true);
    // A new account with no memberships cannot revoke a previous account’s checkout.
    if (local.has(contextKey) && !e.Option.exists(decodeContext(single(local, contextKey)), context => context.accountId === accountId)) return;
    const managed = yield* this.managed(local, sshProgram);
    for (const key of managed) {
      if (key === originUrl) {
        const maybeRepo = repoOfGitHubRemote(single(local, key) ?? "");
        if (e.Option.isSome(maybeRepo)) yield* this.run(["config", "--local", key, githubHttpsUrl(maybeRepo.value)]);
      } else if (key === rewrite) {
        yield* this.unset(rewrite, GITHUB_HTTPS);
      } else if (previousAuthor[key] && single(local, previousAuthor[key]) !== undefined) {
        yield* this.run(["config", "--local", "--fixed-value", "--replace-all", "--", key, single(local, previousAuthor[key])!, single(local, key)!]);
      } else {
        yield* this.unset(key, single(local, key)!);
      }
    }
    for (const marker of [...Object.values(markers), ...Object.values(previousAuthor)]) {
      if (local.has(marker)) yield* this.run(["config", "--local", "--unset-all", marker]);
    }
  }
}
