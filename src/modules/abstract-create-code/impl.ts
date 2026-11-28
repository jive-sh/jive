import * as e from "effect";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { readAbstractCreate, type AbstractCreate } from "jive-abstract-abstraction";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import type { Abstract } from "@/modules/abstracts/interface";
import { AbstractCreateCodeUnavailable, type IAbstractCreateCode } from "./interface";

/** npm puts a package's files under `package/` in its tarball. */
const TARBALL_ROOT = "package";

export class AbstractCreateCodeImpl extends implementing(modules.abstractCreateCode).uses(modules.bun, OSPlatform, e.FileSystem.FileSystem) implements IAbstractCreateCode {
  *load(abstract: Abstract): EffectGen<e.Option.Option<AbstractCreate>, AbstractCreateCodeUnavailable, e.Scope.Scope> {
    if (!abstract.hasEntrypoint) return e.Option.none();
    const directory = abstract.source._tag === "Workspace"
      ? abstract.source.directory
      : yield* this.unpackWithDependencies({ name: abstract.name, version: abstract.version, tarball: abstract.source.tarball });
    const entrypoint: { readonly [exportName: string]: unknown } = yield* e.Effect.tryPromise({
      try: () => import(directory),
      catch: (error) => new AbstractCreateCodeUnavailable({ reason: `cannot import ${directory}: ${error instanceof Error ? error.message : String(error)}` }),
    });
    return yield* e.pipe(readAbstractCreate(entrypoint), e.Result.mapError((reason) => new AbstractCreateCodeUnavailable({ reason })), e.Effect.fromResult);
  }

  /** Unpacks the tarball into a folder of its own under `~/.jive/abstracts`, removed when the scope closes, and installs its dependencies. */
  private *unpackWithDependencies({ name, version, tarball }: { readonly name: string; readonly version: string; readonly tarball: Uint8Array }): EffectGen<string, AbstractCreateCodeUnavailable, e.Scope.Scope> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { abstractsDirectory } = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    const cannotUnpack = (message: string) => new AbstractCreateCodeUnavailable({ reason: `cannot unpack ${name}@${version} into ${abstractsDirectory}: ${message}` });
    const folder = yield* e.pipe(
      fs.makeDirectory(abstractsDirectory, { recursive: true }),
      // The prefix only names the folder for a person looking; the random suffix keeps two runs apart.
      e.Effect.andThen(fs.makeTempDirectoryScoped({ directory: abstractsDirectory, prefix: `${name.replace("@", "").replace("/", "-")}-${version}-` })),
      e.Effect.mapError(({ message }) => cannotUnpack(message)),
    );
    yield* e.Effect.tryPromise({
      try: () => new Bun.Archive(tarball).extract(folder),
      catch: (error) => cannotUnpack(error instanceof Error ? error.message : String(error)),
    });
    const packageDirectory = path.join(folder, TARBALL_ROOT);
    yield* e.pipe(
      e.Effect.gen(() => this.dependencies.bun.installPublishedDependencies({ directory: packageDirectory, packageName: `${name}@${version}` })),
      e.Effect.mapError(({ cause }) => new AbstractCreateCodeUnavailable({ reason: `cannot install its dependencies: ${cause}` })),
    );
    return packageDirectory;
  }
}
