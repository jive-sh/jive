import * as e from "effect";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { currentEnvironment, OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { type BadArgumentError, BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { isBuildOfCheckout } from "@/modules/tool-state/workspace-layout";
import { LinkResult, LinkScope, type IBun, type RemoveCheckout, type WorkspaceInstall, type WorkspaceLink } from "./interface";

const UNLOAD_PREFIX = ".jive-unload-";
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
/** A dependent naming one of these already chose a local copy itself. */
const LOCAL_SPECIFIER = /^(link|file|workspace|portal):/;

const Dependencies = e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String));
const PackageManifest = e.Schema.fromJsonString(
  e.Schema.Struct({
    name: e.Schema.OptionFromOptionalKey(e.Schema.String),
    version: e.Schema.OptionFromOptionalKey(e.Schema.String),
    main: e.Schema.OptionFromOptionalKey(e.Schema.Unknown),
    module: e.Schema.OptionFromOptionalKey(e.Schema.Unknown),
    exports: e.Schema.OptionFromOptionalKey(e.Schema.Unknown),
    dependencies: Dependencies,
    devDependencies: Dependencies,
    optionalDependencies: Dependencies,
    peerDependencies: Dependencies,
  }),
);
type PackageManifest = typeof PackageManifest.Type;

interface WorkspacePackage {
  readonly name: string;
  readonly maybeVersion: e.Option.Option<string>;
  readonly directory: string;
  /** The directory with every symlink resolved, which is what two paths to one package share. */
  readonly realDirectory: string;
  readonly manifest: PackageManifest;
}

interface Replacement {
  readonly dependent: WorkspacePackage;
  readonly link: string;
  readonly original: string;
  readonly staged: string;
  readonly targetInfo: e.FileSystem.File.Info;
  readonly entries: ReadonlyMap<string, e.FileSystem.File.Info>;
}

export class BunImpl extends implementing(modules.bun).uses(modules.commandEcho, OSPlatform, e.FileSystem.FileSystem) implements IBun {
  *install({ directory, packageName, workspaceRoot, repositories }: WorkspaceInstall): EffectGen<void, BadPreconditionsError> {
    const root = yield* this.realPath(workspaceRoot);
    const checkout = yield* this.realPath(directory);
    const packages = (yield* this.workspacePackages(repositories)).filter(({ realDirectory }) => {
      const relative = path.relative(root, realDirectory);
      return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
    });
    const maybeLoaded = e.Array.findFirst(packages, (pkg) => pkg.realDirectory === checkout && pkg.name === packageName);
    const links: Array<string> = [];
    if (e.Option.isSome(maybeLoaded)) {
      // Bun resolves the target of link: without traversing its manifest. Prepare the reachable links ourselves.
      // Only the loaded checkout gets an install, so no sibling's install scripts are implicitly trusted.
      const byName = Map.groupBy(packages, ({ name }) => name);
      const reachable = new Set<WorkspacePackage>([maybeLoaded.value]);
      for (const dependent of reachable) {
        for (const [name, specifier] of dependenciesOf(dependent.manifest)) {
          // A transitive package's development tools are unrelated to running the loaded package.
          if (dependent !== maybeLoaded.value && !e.Option.exists(dependent.manifest.dependencies, (entries) => Object.hasOwn(entries, name))) continue;
          const maybeCandidates = e.Option.fromUndefinedOr(byName.get(name));
          if (e.Option.isNone(maybeCandidates) || maybeCandidates.value.length !== 1 || dependent.name === name) continue;
          const maybeCandidate = e.Array.head(maybeCandidates.value);
          if (e.Option.isNone(maybeCandidate) || !canLinkBeforeInstall(dependent.manifest, maybeCandidate.value, specifier)) continue;
          const dependency = maybeCandidate.value;
          const result = yield* this.link({ dependent, dependency, specifier, scope: LinkScope.Workspace() });
          if (result._tag !== "Linked") continue;
          reachable.add(dependency);
          if (dependent === maybeLoaded.value) {
            const relative = path.relative(directory, result.target).split(path.sep).join("/");
            links.push(`${name}@link:./${relative}`);
          }
        }
      }
    }
    // An ordinary install still resolves the original registry pins even if the links already exist.
    // Supply the replacements in memory, keeping the original working directory, package.json and lockfile.
    yield* this.bunIn(directory, packageName, links.length === 0 ? ["install"] : ["add", "--no-save", ...links]);
  }

  *installPublishedDependencies({
    directory,
    packageName,
  }: {
    readonly directory: string;
    readonly packageName: string;
  }): EffectGen<void, BadPreconditionsError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    yield* e.Effect.scoped(
      e.Effect.gen({ self: this }, function* () {
        const cacheDirectory = yield* e.pipe(
          fs.makeTempDirectoryScoped({ directory: path.dirname(directory), prefix: ".bun-cache-" }),
          e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to prepare a temporary bun cache for ${packageName}`, message)),
        );
        // Bun's --no-cache skips only manifest metadata, not extracted packages, and BUN_INSTALL_CACHE_DIR overrides
        // --cache-dir. Setting both keeps ephemeral unpacks out of the machine's global cache.
        yield* this.bunIn(
          directory,
          packageName,
          ["install", "--production", "--ignore-scripts", "--omit=optional", "--no-cache", `--cache-dir=${cacheDirectory}`],
          e.Option.some({ ...currentEnvironment(), BUN_INSTALL_CACHE_DIR: cacheDirectory }),
        );
      }),
    );
  }

  *packageName(directory: string): EffectGen<e.Option.Option<string>> {
    const maybeManifest = yield* this.readManifest(directory);
    return e.Option.flatMap(maybeManifest, (manifest) => manifest.name);
  }

  *linkWorkspace({
    repositories,
    scope,
  }: {
    readonly repositories: ReadonlyArray<string>;
    readonly scope: LinkScope;
  }): EffectGen<ReadonlyArray<WorkspaceLink>, BadPreconditionsError> {
    const packages = yield* this.workspacePackages(repositories);
    const maybeScopeDirectory = scope._tag === "Workspace" ? e.Option.none<string>() : e.Option.some(yield* this.realPath(scope.directory));
    const byName = Map.groupBy(packages, ({ name }) => name);
    const links: Array<WorkspaceLink> = [];
    for (const dependent of packages) {
      for (const [dependencyName, specifier] of dependenciesOf(dependent.manifest)) {
        const candidates = e.Option.getOrElse(e.Option.fromUndefinedOr(byName.get(dependencyName)), (): ReadonlyArray<WorkspacePackage> => []);
        const maybeDependency = e.Option.filter(
          e.Array.head(candidates),
          ({ realDirectory }) =>
            dependencyName !== dependent.name && inScope({ scope, maybeScopeDirectory, dependent: dependent.realDirectory, dependency: realDirectory }),
        );
        if (e.Option.isNone(maybeDependency)) continue;
        const dependency = maybeDependency.value;
        links.push({
          dependent: dependent.name,
          dependency: dependencyName,
          specifier,
          maybeCheckoutVersion: dependency.maybeVersion,
          specifierSatisfied: e.Option.exists(dependency.maybeVersion, (version) => Bun.semver.satisfies(version, specifier)),
          result:
            candidates.length > 1
              ? LinkResult.SameName({ directories: candidates.map((candidate) => candidate.directory) })
              : yield* this.link({ dependent, dependency, specifier, scope }),
        });
      }
    }
    return links;
  }

  *unlinkPackage({
    repositories,
    packageDirectory,
    removeCheckout,
  }: {
    readonly repositories: ReadonlyArray<string>;
    readonly packageDirectory: string;
    readonly removeCheckout: RemoveCheckout;
  }): EffectGen<ReadonlyArray<string>, BadArgumentError | BadPreconditionsError> {
    if (!(yield* this.pathExistsWithoutFollowing(packageDirectory))) {
      yield* removeCheckout();
      return [];
    }
    const packages = yield* this.workspacePackages(repositories);
    const removedRealPath = yield* this.realPath(packageDirectory);
    const maybeRemoved = e.Array.findFirst(packages, (workspacePackage) => workspacePackage.realDirectory === removedRealPath);
    // A changed or missing manifest must not hide a swap that had already displaced a link.
    for (const repository of repositories) {
      yield* e.pipe(
        e.Effect.gen(() => this.checkInterruptedUnload(repository, removedRealPath, maybeRemoved)),
        e.Effect.catchTag("PlatformError", ({ message }) =>
          e.Effect.fail(BadPreconditionsError.fromInternalError(`Cannot check for interrupted unloads in ${repository}`, message)),
        ),
      );
    }
    if (e.Option.isNone(maybeRemoved)) {
      yield* removeCheckout();
      return [];
    }
    const removed = maybeRemoved.value;
    if (!PACKAGE_NAME.test(removed.name)) {
      return yield* new BadPreconditionsError({
        cause: `Cannot identify the dependency to restore for ${packageDirectory}`,
        fix: "Correct the package name and try again",
      });
    }
    return yield* e.pipe(
      e.Effect.gen({ self: this }, function* () {
        const replacements: Array<Replacement> = [];
        for (const dependent of packages) {
          if (dependent.realDirectory === removedRealPath) continue;
          const link = nodeModulesEntry(dependent.realDirectory, removed.name);
          if ((yield* this.missingParents(dependent.realDirectory, link)).length > 0) continue;
          const fs = this.getDependency(e.FileSystem.FileSystem);
          const entry = yield* e.Effect.result(fs.lstat(link));
          if (e.Result.isFailure(entry)) {
            if (entry.failure.reason._tag === "NotFound") continue;
            return yield* entry.failure;
          }
          if (entry.success.type !== "SymbolicLink") continue;
          const target = yield* this.realPath(link);
          if (target !== removedRealPath && !target.startsWith(`${removedRealPath}${path.sep}`)) continue;
          const original = yield* fs.readLink(link);
          const targetInfo = yield* fs.stat(link);
          const staged = yield* this.stageReplacement(dependent, removed.name);
          const entries = yield* this.packageEntries(staged);
          replacements.push({ dependent, link, original, staged, targetInfo, entries });
        }
        yield* e.Effect.uninterruptible(e.Effect.gen(() => this.replaceLinks(replacements, removeCheckout)));
        return replacements.map(({ dependent }) => dependent.name);
      }),
      e.Effect.scoped,
      e.Effect.catchTag("PlatformError", ({ message }) =>
        e.Effect.fail(BadPreconditionsError.fromInternalError(`Failed to restore ${removed.name} before unloading it`, message)),
      ),
    );
  }

  /** Scan the raw repository list, including repositories no longer recognized as workspace packages. */
  private *checkInterruptedUnload(
    repository: string,
    checkout: string,
    maybeRemoved: e.Option.Option<WorkspacePackage>,
  ): EffectGen<void, BadPreconditionsError | e.PlatformError.PlatformError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const directory = yield* this.realPath(repository);
    const pending: Array<{ readonly stage: string; readonly name: string; readonly pin: string; readonly link: string; readonly saved: string }> = [];
    const entriesInRepository = yield* fs.readDirectory(directory);
    for (const entry of entriesInRepository) {
      if (!entry.startsWith(UNLOAD_PREFIX)) continue;
      const stage = path.join(directory, entry);
      const kind = (yield* fs.lstat(stage)).type;
      if (kind === "File") continue;
      const unknown = new BadPreconditionsError({
        cause: `Cannot identify the interrupted unload in ${stage}`,
        fix: "Keep the staging folder in place. Review the saved package and restore its original dependency link before retrying",
      });
      if (kind !== "Directory") return yield* unknown;
      const original = path.join(stage, "original");
      const info = yield* e.Effect.result(fs.lstat(original));
      if (e.Result.isFailure(info)) {
        if (info.failure.reason._tag === "NotFound") continue;
        return yield* info.failure;
      }
      if (info.success.type !== "SymbolicLink" || (yield* fs.lstat(path.join(stage, "package.json"))).type !== "File") return yield* unknown;
      const maybeStage = yield* this.readManifest(stage);
      if (e.Option.isNone(maybeStage)) return yield* unknown;
      const entries = [...dependenciesOf(maybeStage.value)];
      const maybeEntry = e.Array.head(entries);
      if (entries.length !== 1 || e.Option.isNone(maybeEntry)) return yield* unknown;
      const [name, pin] = maybeEntry.value;
      if (!PACKAGE_NAME.test(name)) return yield* unknown;
      const link = nodeModulesEntry(directory, name);
      const saved = yield* fs.readLink(original);
      const target = path.resolve(path.dirname(link), saved);
      if (target !== checkout && !target.startsWith(checkout + path.sep) && e.Option.exists(maybeRemoved, (pkg) => pkg.name !== name)) continue;
      pending.push({ stage, name, pin, link, saved });
    }
    const maybePending = e.Array.head(pending);
    if (e.Option.isNone(maybePending)) return;
    const { stage, name, pin, link, saved } = maybePending.value;
    const recovery = new BadPreconditionsError({
      cause: `An interrupted unload of ${name} needs review in ${directory}`,
      fix: `Keep ${stage} in place. Move any new file at ${link} to safety. Verify the manifests and restore the original link at ${link} to the checkout or its dist/base build. Only then move the staging folder outside the workspace and retry`,
    });
    if (pending.length !== 1 || !e.Option.exists(maybeRemoved, (pkg) => pkg.name === name)) return yield* recovery;
    const maybeDependent = yield* this.readManifest(directory);
    if (e.Option.isNone(maybeDependent) || e.Option.isNone(maybeDependent.value.name)) return yield* recovery;
    if (LOCAL_SPECIFIER.test(pin) || !e.Option.contains(e.Option.fromUndefinedOr(dependenciesOf(maybeDependent.value).get(name)), pin)) return yield* recovery;
    if ((yield* this.missingParents(directory, link)).length > 0) return yield* recovery;
    // Recreate only a direct workspace link. Do not reuse an arbitrary saved path or replace an occupied entry.
    const target = path.relative(path.dirname(link), checkout);
    if (saved !== target) return yield* recovery;
    const current = yield* e.Effect.result(fs.lstat(link));
    if (e.Result.isSuccess(current) || current.failure.reason._tag !== "NotFound") return yield* recovery;
    yield* fs.symlink(target, link);
    return yield* new BadPreconditionsError({
      cause: `The previous unload stopped. Restored the workspace link at ${link}`,
      fix: `Verify the link and move ${stage} outside the workspace before retrying`,
    });
  }

  private *stageReplacement(
    dependent: WorkspacePackage,
    name: string,
  ): EffectGen<string, BadPreconditionsError | e.PlatformError.PlatformError, e.Scope.Scope> {
    const maybePin = e.Option.fromUndefinedOr(dependenciesOf(dependent.manifest).get(name));
    if (e.Option.isNone(maybePin) || LOCAL_SPECIFIER.test(maybePin.value)) {
      return yield* new BadPreconditionsError({
        cause: `${dependent.name} links to ${name} without a registry dependency`,
        fix: `Choose a published version of ${name} in ${dependent.name} or remove its local link before unloading`,
      });
    }
    const fs = this.getDependency(e.FileSystem.FileSystem);
    // Install just this pin. Other dependencies may themselves be unpublished workspace links.
    const directory = yield* e.Effect.acquireRelease(fs.makeTempDirectory({ directory: dependent.realDirectory, prefix: UNLOAD_PREFIX }), (directory, exit) =>
      e.pipe(
        e.Effect.gen(function* () {
          // A relative link can be dangling while parked. Keep it if rollback could not put it back.
          if (e.Exit.isFailure(exit)) {
            const original = yield* e.Effect.result(fs.lstat(path.join(directory, "original")));
            if (e.Result.isSuccess(original) || original.failure.reason._tag !== "NotFound") return;
          }
          yield* fs.remove(directory, { recursive: true, force: true });
        }),
        e.Effect.catchTag("PlatformError", ({ message }) => e.Effect.logWarning(`Could not clean up ${directory}. ${message}`)),
      ),
    );
    for (const file of ["bun.lock", "bun.lockb"]) {
      const source = path.join(dependent.realDirectory, file);
      if (yield* fs.exists(source)) yield* fs.copyFile(source, path.join(directory, file));
    }
    // Bun may rewrite the lock. Read registry settings in place so even a killed install leaves no copy of credentials.
    const settings: Array<string> = [];
    for (const file of [".npmrc", "bunfig.toml"]) {
      const source = path.join(dependent.realDirectory, file);
      if (!(yield* fs.exists(source))) continue;
      const reference = path.join(directory, file);
      yield* fs.symlink(path.relative(directory, source), reference);
      settings.push(reference);
    }
    yield* fs.writeFileString(path.join(directory, "package.json"), JSON.stringify({ private: true, dependencies: { [name]: maybePin.value } }));
    yield* this.bunIn(directory, dependent.name, ["install", "--ignore-scripts", "--linker=hoisted"]);
    for (const reference of settings) yield* fs.remove(reference);
    const installed = nodeModulesEntry(directory, name);
    const maybeManifest = yield* this.readManifest(installed);
    if (
      e.Option.isNone(maybeManifest) ||
      !e.Option.contains(maybeManifest.value.name, name) ||
      !e.Option.exists(maybeManifest.value.version, (version) => Bun.semver.satisfies(version, maybePin.value)) ||
      (yield* this.realPath(installed)) !== installed
    ) {
      return yield* new BadPreconditionsError({
        cause: `Bun did not install ${name}@${maybePin.value} for ${dependent.name}`,
        fix: "Check the registry version and access, then try again",
      });
    }
    // Keep Bun's hoisted dependencies with the restored package without overwriting the dependent's other entries.
    const staged = path.join(directory, "replacement");
    yield* fs.rename(installed, staged);
    yield* fs.rename(path.join(directory, "node_modules"), path.join(staged, "node_modules"));
    return staged;
  }

  /** Directory identity alone misses edits inside the registry package while removal runs. Never follow its symlinks. */
  private *packageEntries(directory: string): EffectGen<Map<string, e.FileSystem.File.Info>, e.PlatformError.PlatformError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const entries = new Map<string, e.FileSystem.File.Info>();
    const pending = [""];
    for (const folder of pending) {
      for (const name of yield* fs.readDirectory(path.join(directory, folder))) {
        const relative = path.join(folder, name);
        const info = yield* fs.lstat(path.join(directory, relative));
        entries.set(relative, info);
        if (info.type === "Directory") pending.push(relative);
      }
    }
    return entries;
  }

  private *replaceLinks(
    replacements: ReadonlyArray<Replacement>,
    removeCheckout: RemoveCheckout,
  ): EffectGen<void, BadArgumentError | BadPreconditionsError | e.PlatformError.PlatformError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const applied: Array<{
      replacement: Replacement;
      packageInfo: e.FileSystem.File.Info;
      installed: boolean;
    }> = [];
    const result = yield* e.Effect.result(
      e.Effect.gen({ self: this }, function* () {
        for (const replacement of replacements) {
          const { dependent, link, original, staged } = replacement;
          yield* this.missingParents(dependent.realDirectory, link);
          if ((yield* fs.readLink(link)) !== original || !sameEntry(replacement.targetInfo, yield* fs.stat(link))) {
            return yield* new BadPreconditionsError({
              cause: `The link at ${link} changed during unload`,
              fix: "Check the workspace link and try again",
            });
          }
          const change = { replacement, packageInfo: yield* fs.lstat(staged), installed: false };
          yield* fs.rename(link, path.join(path.dirname(staged), "original"));
          applied.push(change);
          yield* fs.rename(staged, link);
          change.installed = true;
        }
        yield* removeCheckout();
      }),
    );
    if (e.Result.isSuccess(result)) return;

    const failures: Array<string> = [];
    for (const { replacement, packageInfo, installed } of applied.reverse()) {
      const { dependent, link, staged, original, targetInfo, entries } = replacement;
      const backup = path.join(path.dirname(staged), "original");
      const restored = yield* e.Effect.result(
        e.Effect.gen({ self: this }, function* () {
          yield* this.missingParents(dependent.realDirectory, link);
          const destination = path.resolve(path.dirname(link), original);
          if (!sameEntry(targetInfo, yield* fs.stat(destination)) || e.Option.isNone(yield* this.readManifest(destination))) return false;
          if ((yield* fs.readLink(backup)) !== original) return false;
          if (installed) {
            // Never move an entry somebody else put here into the temporary directory that the scope deletes.
            const current = yield* fs.lstat(link);
            if (!sameEntry(packageInfo, current) || current.mode !== packageInfo.mode) return false;
            const now = yield* this.packageEntries(link);
            if (entries.size !== now.size) return false;
            for (const [name, before] of entries) {
              const maybeAfter = e.Option.fromUndefinedOr(now.get(name));
              if (e.Option.isNone(maybeAfter)) return false;
              const after = maybeAfter.value;
              if (!sameEntry(before, after) || before.mode !== after.mode || !e.Equal.equals(before.size, after.size)) return false;
              if (!e.Equal.equals(before.mtime, after.mtime)) return false;
            }
            yield* fs.rename(link, staged);
          }
          const entry = yield* e.Effect.result(fs.lstat(link));
          if (e.Result.isSuccess(entry) || entry.failure.reason._tag !== "NotFound") return false;
          yield* fs.rename(backup, link);
          return true;
        }),
      );
      if (e.Result.isFailure(restored) || !restored.success) failures.push(`${link} (original at ${backup})`);
    }
    if (failures.length > 0) {
      return yield* new BadPreconditionsError({
        cause: `Could not restore workspace links at ${failures.join(", ")} after unload failed`,
        fix: "Check the checkout and save any changes at the listed paths. Move each original link back only when its target exists and its old path is free.",
      });
    }
    return yield* result.failure;
  }

  private *missingParents(directory: string, linkPath: string): EffectGen<ReadonlyArray<string>, BadPreconditionsError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const missing: Array<string> = [];
    // Check both ancestors before inspecting or removing an entry. A redirected scope can hide an unrelated installation.
    for (const parent of new Set([path.join(directory, "node_modules"), path.dirname(linkPath)])) {
      const info = yield* e.Effect.result(fs.lstat(parent));
      if (e.Result.isFailure(info)) {
        if (info.failure.reason._tag !== "NotFound") return yield* BadPreconditionsError.fromInternalError(`Failed to inspect ${parent}`, info.failure.message);
        missing.push(parent);
      } else if (info.success.type !== "Directory") {
        return yield* new BadPreconditionsError({
          cause: `Cannot link ${linkPath} through ${parent}`,
          fix: "Use a regular node_modules directory and scope folder, then try again",
        });
      }
    }
    return missing;
  }

  /** Points the dependent's `node_modules/<dependency>` at the dependency's checkout, unless something stops it. */
  private *link({
    dependent,
    dependency,
    specifier,
    scope,
  }: {
    readonly dependent: WorkspacePackage;
    readonly dependency: WorkspacePackage;
    readonly specifier: string;
    readonly scope: LinkScope;
  }): EffectGen<LinkResult, BadPreconditionsError> {
    if (LOCAL_SPECIFIER.test(specifier)) return LinkResult.LocalSpecifier();
    if (!PACKAGE_NAME.test(dependency.name)) return LinkResult.NotInstalled();
    const linkPath = nodeModulesEntry(dependent.directory, dependency.name);
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const missing = yield* this.missingParents(dependent.directory, linkPath);
    const installed = missing.length === 0 && (yield* this.pathExistsWithoutFollowing(linkPath));
    if (!installed && (scope._tag !== "Workspace" || !canLinkBeforeInstall(dependent.manifest, dependency, specifier))) return LinkResult.NotInstalled();
    const maybeTarget = yield* this.linkTarget(dependency);
    if (maybeTarget._tag !== "Linked") return maybeTarget;
    const { target } = maybeTarget;
    if (installed) {
      if ((yield* this.isSymlink(linkPath)) && (yield* this.realPath(linkPath)) === (yield* this.realPath(target))) return maybeTarget;
      if (!e.Option.contains(yield* this.packageName(linkPath), dependency.name)) {
        return yield* new BadPreconditionsError({
          cause: `The existing entry at ${linkPath} is not an installation of ${dependency.name}`,
          fix: "Move the unrelated entry out of the way and try again",
        });
      }
      yield* this.removePath(linkPath);
    }
    for (const parent of missing) {
      yield* e.pipe(
        fs.makeDirectory(parent),
        e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to create ${parent}`, message)),
      );
    }
    // Relative, as `bun link` writes it, so the link survives the workspace moving.
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).symlink(path.relative(path.dirname(linkPath), target), linkPath),
      e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to link ${linkPath} to ${target}`, message)),
    );
    return maybeTarget;
  }

  /**
   * Where a dependent's link to `dependency` points. A package whose source package.json names an entry point is
   * imported from its checkout. One built by a Jive abstract names none (the build writes `exports`), so it is imported
   * from the build jive-abstract-library writes to `dist/base`, which must be of the checkout's version; a local build
   * stamps it `<version>-local`.
   */
  private *linkTarget(dependency: WorkspacePackage): EffectGen<LinkResult, BadPreconditionsError> {
    const { manifest } = dependency;
    if ([manifest.main, manifest.module, manifest.exports].some(e.Option.isSome)) {
      return LinkResult.Linked({ target: dependency.directory });
    }
    const build = path.join(dependency.directory, "dist", "base");
    const maybeBuilt = yield* this.readManifest(build);
    if (e.Option.isNone(maybeBuilt) || !e.Option.contains(maybeBuilt.value.name, dependency.name)) return LinkResult.NotBuilt();
    const maybeBuiltVersion = maybeBuilt.value.version;
    // A build and a checkout that both state no version are one another's.
    const isCurrent = e.Option.match(e.Option.all({ builtVersion: maybeBuiltVersion, checkoutVersion: dependency.maybeVersion }), {
      onNone: () => e.Option.isNone(maybeBuiltVersion) && e.Option.isNone(dependency.maybeVersion),
      onSome: isBuildOfCheckout,
    });
    if (!isCurrent) return LinkResult.StaleBuild({ maybeBuiltVersion });
    return LinkResult.Linked({ target: build });
  }

  /** Every repository among `repositories` whose package.json names a package. */
  private *workspacePackages(repositories: ReadonlyArray<string>): EffectGen<ReadonlyArray<WorkspacePackage>, BadPreconditionsError> {
    const packages: Array<WorkspacePackage> = [];
    for (const directory of repositories) {
      const maybeManifest = yield* this.readManifest(directory);
      const maybeNamed = e.Option.flatMap(maybeManifest, (manifest) => e.Option.map(manifest.name, (name) => ({ name, manifest })));
      if (e.Option.isNone(maybeNamed)) continue;
      const { name, manifest } = maybeNamed.value;
      packages.push({ name, maybeVersion: manifest.version, directory, realDirectory: yield* this.realPath(directory), manifest });
    }
    return packages;
  }

  /** The package.json in `directory`; none when it has none, or one that isn't a package manifest. */
  private *readManifest(directory: string): EffectGen<e.Option.Option<PackageManifest>> {
    const file = path.join(directory, "package.json");
    const fs = this.getDependency(e.FileSystem.FileSystem);
    if (
      !(yield* e.pipe(
        fs.exists(file),
        e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
      ))
    )
      return e.Option.none();
    return yield* e.pipe(
      fs.readFileString(file),
      e.Effect.flatMap(e.Schema.decodeUnknownEffect(PackageManifest)),
      e.Effect.map(e.Option.some),
      e.Effect.catchTags({
        PlatformError: () => e.Effect.succeed(e.Option.none()),
        SchemaError: () => e.Effect.succeed(e.Option.none()),
      }),
    );
  }

  private *bunIn(
    directory: string,
    packageName: string,
    args: ReadonlyArray<string>,
    maybeEnv: e.Option.Option<Readonly<Record<string, string>>> = e.Option.none(),
  ): EffectGen<void, BadPreconditionsError> {
    const commandLine = `bun ${args.join(" ")}`;
    // Echoed as the command that does the same from where jive was started.
    const elsewhere = directory !== (yield* this.dependencies.OSPlatform.getCurrentDirectory());
    yield* this.dependencies.commandEcho.show({ program: "bun", optionLines: [], arguments: elsewhere ? [...args, "--cwd", directory] : args });
    const { exitCode } = yield* e.pipe(
      e.Effect.gen(() =>
        this.dependencies.OSPlatform.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: "bun",
          args,
          maybeCwd: e.Option.some(directory),
          maybeEnv,
          stdout: "inherit",
          stderr: "inherit",
        }),
      ),
      e.Effect.mapError((message) => BadPreconditionsError.fromInternalError(`Failed to run ${commandLine}`, message)),
    );
    if (exitCode !== 0) {
      return yield* new BadPreconditionsError({
        cause: `${commandLine} in ${packageName} exited with code ${exitCode}`,
        fix: "Fix what bun reported, then run the command again",
      });
    }
  }

  private *pathExistsWithoutFollowing(target: string): EffectGen<boolean> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).lstat(target),
      e.Effect.as(true),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }

  private *isSymlink(target: string): EffectGen<boolean> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).lstat(target),
      e.Effect.map((info) => info.type === "SymbolicLink"),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }

  private *realPath(target: string): EffectGen<string, BadPreconditionsError> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).realPath(target),
      e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to resolve ${target}`, message)),
    );
  }

  private *removePath(target: string): EffectGen<void, BadPreconditionsError> {
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).remove(target, { recursive: true, force: true }),
      e.Effect.mapError(({ message }) => BadPreconditionsError.fromInternalError(`Failed to remove ${target}`, message)),
    );
  }
}

function sameEntry(before: e.FileSystem.File.Info, after: e.FileSystem.File.Info): boolean {
  return before.type === after.type && before.dev === after.dev && e.Option.exists(before.ino, (ino) => e.Option.contains(after.ino, ino));
}

/** Before an install, only a matching required package may supply a missing entry. Leave optional and peer-only choices to Bun. */
function canLinkBeforeInstall(manifest: PackageManifest, dependency: WorkspacePackage, specifier: string): boolean {
  const { name, maybeVersion } = dependency;
  if (!e.Option.exists(maybeVersion, (version) => Bun.semver.satisfies(version, specifier))) return false;
  if (e.Option.exists(manifest.optionalDependencies, (entries) => Object.hasOwn(entries, name))) return false;
  return [manifest.dependencies, manifest.devDependencies].some((maybeField) => e.Option.exists(maybeField, (entries) => Object.hasOwn(entries, name)));
}

/** Each workspace dependency once, from the first field naming it (a runtime dependency before a dev or peer one). */
function dependenciesOf(manifest: PackageManifest): ReadonlyMap<string, string> {
  const dependencies = new Map<string, string>();
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, specifier] of Object.entries(e.Option.getOrElse(manifest[field], (): Readonly<Record<string, string>> => ({})))) {
      if (!dependencies.has(name)) dependencies.set(name, specifier);
    }
  }
  return dependencies;
}

function inScope({
  scope,
  maybeScopeDirectory,
  dependent,
  dependency,
}: {
  readonly scope: LinkScope;
  readonly maybeScopeDirectory: e.Option.Option<string>;
  readonly dependent: string;
  readonly dependency: string;
}): boolean {
  return e.pipe(
    scope,
    LinkScope.$match({
      Workspace: () => true,
      Touching: () => e.Option.contains(maybeScopeDirectory, dependent) || e.Option.contains(maybeScopeDirectory, dependency),
    }),
  );
}

function nodeModulesEntry(directory: string, packageName: string): string {
  return path.join(directory, "node_modules", ...packageName.split("/"));
}
