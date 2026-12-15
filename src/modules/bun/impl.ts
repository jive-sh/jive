import * as e from "effect";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { isBuildOfCheckout } from "@/modules/tool-state/workspace-layout";
import { LinkResult, LinkScope, type IBun, type WorkspaceLink } from "./interface";

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
/** A dependent naming one of these already chose a local copy itself. */
const LOCAL_SPECIFIER = /^(link|file|workspace|portal):/;

const Dependencies = e.Schema.optionalKey(e.Schema.Record(e.Schema.String, e.Schema.String));
const PackageManifest = e.Schema.fromJsonString(e.Schema.Struct({
  name: e.Schema.optionalKey(e.Schema.String),
  version: e.Schema.optionalKey(e.Schema.String),
  main: e.Schema.optionalKey(e.Schema.Unknown),
  module: e.Schema.optionalKey(e.Schema.Unknown),
  exports: e.Schema.optionalKey(e.Schema.Unknown),
  dependencies: Dependencies,
  devDependencies: Dependencies,
  optionalDependencies: Dependencies,
  peerDependencies: Dependencies,
}));
type PackageManifest = typeof PackageManifest.Type;

interface WorkspacePackage {
  readonly name: string;
  readonly version: string;
  readonly directory: string;
  /** The directory with every symlink resolved, which is what two paths to one package share. */
  readonly realDirectory: string;
  readonly manifest: PackageManifest;
}

function sameFile({ original, current }: { readonly original: e.FileSystem.File.Info; readonly current: e.FileSystem.File.Info }) {
  return e.Option.isSome(original.ino) && original.dev === current.dev && e.Equal.equals(original.ino, current.ino) &&
    e.Equal.equals(original.birthtime, current.birthtime);
}

export class BunImpl extends implementing(modules.bun).uses(modules.commandEcho, OSPlatform, e.FileSystem.FileSystem) implements IBun {
  *install({ directory, packageName }: { readonly directory: string; readonly packageName: string }): EffectGen<void, BadPreconditionsError> {
    yield* this.bunIn(directory, packageName, ["install"]);
  }

  *installPublishedDependencies({ directory, packageName }: { readonly directory: string; readonly packageName: string }): EffectGen<void, BadPreconditionsError> {
    yield* this.bunIn(directory, packageName, ["install", "--production", "--ignore-scripts"]);
  }

  *packageName(directory: string): EffectGen<e.Option.Option<string>> {
    const maybeManifest = yield* this.readManifest(directory);
    return e.Option.flatMap(maybeManifest, manifest => e.Option.fromUndefinedOr(manifest.name));
  }

  *linkWorkspace({ repositories, scope }: { readonly repositories: ReadonlyArray<string>; readonly scope: LinkScope }): EffectGen<ReadonlyArray<WorkspaceLink>, BadPreconditionsError> {
    const packages = yield* this.workspacePackages(repositories);
    const scopeDirectory = scope._tag === "Workspace" ? e.Option.none<string>() : e.Option.some(yield* this.realPath(scope.directory));
    const byName = new Map<string, Array<WorkspacePackage>>();
    for (const workspacePackage of packages) byName.set(workspacePackage.name, [...(byName.get(workspacePackage.name) ?? []), workspacePackage]);
    const links: Array<WorkspaceLink> = [];
    for (const dependent of packages) {
      for (const [dependencyName, specifier] of dependenciesOf(dependent.manifest)) {
        const candidates = byName.get(dependencyName);
        if (candidates === undefined || dependencyName === dependent.name || !inScope({ scope, scopeDirectory, dependent: dependent.realDirectory, dependency: candidates[0]!.realDirectory })) continue;
        const dependency = candidates[0]!;
        links.push({
          dependent: dependent.name,
          dependency: dependencyName,
          specifier,
          checkoutVersion: dependency.version,
          specifierSatisfied: Bun.semver.satisfies(dependency.version, specifier),
          result: candidates.length > 1
            ? LinkResult.SameName({ directories: candidates.map(candidate => candidate.directory) })
            : yield* this.link({ dependent, dependency, specifier }),
        });
      }
    }
    return links;
  }

  *unlinkPackage({ repositories, packageDirectory, recovery }: Parameters<IBun["unlinkPackage"]>[0]): ReturnType<IBun["unlinkPackage"]> {
    if (!(yield* this.pathExistsWithoutFollowing(packageDirectory))) return [];
    const packages = yield* this.workspacePackages(repositories);
    const removedRealPath = yield* this.realPath(packageDirectory);
    const removed = packages.find(workspacePackage => workspacePackage.realDirectory === removedRealPath);
    if (removed === undefined) return [];
    const fs = this.getDependency(e.FileSystem.FileSystem);
    return yield* e.Effect.scopedWith(local => e.Effect.gen({ self: this }, function* () {
      const reinstalled: Array<string> = [];
      for (const dependent of packages) {
        if (dependent === removed) continue;
        const linkPath = nodeModulesEntry(dependent.directory, removed.name);
        if (!(yield* this.isSymlink(linkPath))) continue;
        const target = yield* this.realPath(linkPath);
        if (target !== removedRealPath && !target.startsWith(`${removedRealPath}${path.sep}`)) continue;
        const failure = () => BadPreconditionsError.withoutFix(`Cannot safely unlink ${linkPath}`);
        const parent = path.dirname(linkPath);
        const realParent = path.dirname(nodeModulesEntry(dependent.realDirectory, removed.name));
        if ((yield* this.realPath(parent)) !== realParent) return yield* failure();
        const original = yield* e.pipe(fs.readLink(linkPath), e.Effect.mapError(failure));
        const identity = yield* e.pipe(fs.stat(target), e.Effect.mapError(failure));
        if (e.Option.isNone(identity.ino)) return yield* failure();
        const owner = yield* e.pipe(fs.stat(dependent.directory), e.Effect.mapError(failure));
        if (e.Option.isNone(owner.ino)) return yield* failure();
        const restore = e.Effect.gen(function* () {
          // Bun can prune empty scope directories. Recreate only missing components under the same dependent.
          if ((yield* fs.realPath(dependent.directory)) !== dependent.realDirectory ||
              !sameFile({ original: owner, current: yield* fs.stat(dependent.directory) })) return yield* failure();
          let directory = dependent.realDirectory;
          for (const part of path.relative(directory, realParent).split(path.sep)) {
            directory = path.join(directory, part);
            const component = yield* e.Effect.result(fs.lstat(directory));
            if (e.Result.isSuccess(component)) {
              if (component.success.type !== "Directory") return yield* failure();
            } else if (component.failure.reason._tag === "NotFound") {
              yield* fs.makeDirectory(directory);
            } else return yield* failure();
          }
          // Never overwrite or remove an install script's replacement.
          const entry = yield* e.Effect.result(fs.lstat(linkPath));
          if (e.Result.isSuccess(entry)) return;
          if (entry.failure.reason._tag !== "NotFound") return yield* failure();
          const current = yield* e.Effect.result(fs.stat(path.resolve(parent, original)));
          if (e.Result.isSuccess(current) && sameFile({ original: identity, current: current.success })) {
            return yield* fs.symlink(original, linkPath);
          }
          if (!recovery) return yield* failure();
          const moved = yield* recovery.movedPackage();
          if (e.Option.isNone(moved)) return yield* failure();
          const destination = path.join(moved.value, path.relative(removedRealPath, target));
          if (!sameFile({ original: identity, current: yield* fs.stat(destination) })) return yield* failure();
          yield* fs.symlink(path.isAbsolute(original) ? destination : path.relative(parent, destination), linkPath);
        });
        yield* e.Scope.addFinalizerExit(recovery?.scope ?? local, exit => e.Exit.isSuccess(exit) ? e.Effect.void :
          e.pipe(restore, e.Effect.matchEffect({
            onFailure: () => e.Effect.logWarning(`Could not safely restore the workspace link at ${linkPath}`),
            onSuccess: () => e.Effect.void,
          })));
        yield* e.pipe(fs.remove(linkPath), e.Effect.mapError(failure));
        yield* this.bunIn(dependent.directory, dependent.name, ["install"]);
        reinstalled.push(dependent.name);
      }
      return reinstalled;
    }));
  }

  /** Points the dependent's `node_modules/<dependency>` at the dependency's checkout, unless something stops it. */
  private *link({ dependent, dependency, specifier }: { readonly dependent: WorkspacePackage; readonly dependency: WorkspacePackage; readonly specifier: string }): EffectGen<LinkResult, BadPreconditionsError> {
    if (LOCAL_SPECIFIER.test(specifier)) return LinkResult.LocalSpecifier();
    const linkPath = nodeModulesEntry(dependent.directory, dependency.name);
    if (!(yield* this.pathExistsWithoutFollowing(linkPath))) return LinkResult.NotInstalled();
    const maybeTarget = yield* this.linkTarget(dependency);
    if (maybeTarget._tag !== "Linked") return maybeTarget;
    const { target } = maybeTarget;
    if ((yield* this.isSymlink(linkPath)) && (yield* this.realPath(linkPath)) === (yield* this.realPath(target))) return maybeTarget;
    yield* this.removePath(linkPath);
    // Relative, as `bun link` writes it, so the link survives the workspace moving.
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).symlink(path.relative(path.dirname(linkPath), target), linkPath),
      e.Effect.mapError(({ message }) => BadPreconditionsError.withoutFix(`Failed to link ${linkPath} to ${target}`, message)),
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
    if (manifest.main !== undefined || manifest.module !== undefined || manifest.exports !== undefined) {
      return LinkResult.Linked({ target: dependency.directory });
    }
    const build = path.join(dependency.directory, "dist", "base");
    const maybeBuilt = yield* this.readManifest(build);
    if (e.Option.isNone(maybeBuilt) || maybeBuilt.value.name !== dependency.name) return LinkResult.NotBuilt();
    const builtVersion = maybeBuilt.value.version ?? "";
    if (!isBuildOfCheckout({ builtVersion, checkoutVersion: dependency.version })) {
      return LinkResult.StaleBuild({ builtVersion });
    }
    return LinkResult.Linked({ target: build });
  }

  /** Every repository among `repositories` whose package.json names a package. */
  private *workspacePackages(repositories: ReadonlyArray<string>): EffectGen<ReadonlyArray<WorkspacePackage>, BadPreconditionsError> {
    const packages: Array<WorkspacePackage> = [];
    for (const directory of repositories) {
      const maybeManifest = yield* this.readManifest(directory);
      if (e.Option.isNone(maybeManifest) || maybeManifest.value.name === undefined) continue;
      packages.push({ name: maybeManifest.value.name, version: maybeManifest.value.version ?? "", directory, realDirectory: yield* this.realPath(directory), manifest: maybeManifest.value });
    }
    return packages;
  }

  /** The package.json in `directory`; none when it has none, or one that isn't a package manifest. */
  private *readManifest(directory: string): EffectGen<e.Option.Option<PackageManifest>> {
    const file = path.join(directory, "package.json");
    const fs = this.getDependency(e.FileSystem.FileSystem);
    if (!(yield* e.pipe(fs.exists(file), e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false))))) return e.Option.none();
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

  private *bunIn(directory: string, packageName: string, args: ReadonlyArray<string>): EffectGen<void, BadPreconditionsError> {
    const commandLine = `bun ${args.join(" ")}`;
    // Echoed as the command that does the same from where jive was started.
    const elsewhere = directory !== (yield* this.dependencies.OSPlatform.getCurrentDirectory());
    yield* this.dependencies.commandEcho.show({ program: "bun", optionLines: [], arguments: elsewhere ? [...args, "--cwd", directory] : args });
    const { exitCode } = yield* e.pipe(
      e.Effect.gen(() => this.dependencies.OSPlatform.spawnProcess({ command: "bun", args, cwd: directory, stdout: "inherit", stderr: "inherit" })),
      e.Effect.mapError(message => BadPreconditionsError.withoutFix(`Failed to run ${commandLine}`, message)),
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
      e.Effect.map(info => info.type === "SymbolicLink"),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }

  private *realPath(target: string): EffectGen<string, BadPreconditionsError> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).realPath(target),
      e.Effect.mapError(({ message }) => BadPreconditionsError.withoutFix(`Failed to resolve ${target}`, message)),
    );
  }

  private *removePath(target: string): EffectGen<void, BadPreconditionsError> {
    yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).remove(target, { recursive: true, force: true }),
      e.Effect.mapError(({ message }) => BadPreconditionsError.withoutFix(`Failed to remove ${target}`, message)),
    );
  }
}

/** Each workspace dependency once, from the first field naming it (a runtime dependency before a dev or peer one). */
function dependenciesOf(manifest: PackageManifest): ReadonlyMap<string, string> {
  const dependencies = new Map<string, string>();
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, specifier] of Object.entries(manifest[field] ?? {})) {
      if (!dependencies.has(name)) dependencies.set(name, specifier);
    }
  }
  return dependencies;
}

function inScope({ scope, scopeDirectory, dependent, dependency }: { readonly scope: LinkScope; readonly scopeDirectory: e.Option.Option<string>; readonly dependent: string; readonly dependency: string }): boolean {
  return e.pipe(scope, LinkScope.$match({
    Workspace: () => true,
    Touching: () => e.Option.contains(scopeDirectory, dependent) || e.Option.contains(scopeDirectory, dependency),
  }));
}

function nodeModulesEntry(directory: string, packageName: string): string {
  return path.join(directory, "node_modules", ...packageName.split("/"));
}
