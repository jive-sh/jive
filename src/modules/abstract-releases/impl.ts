import * as e from "effect";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { CreateInput, createInputs } from "jive-abstract-abstraction";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import type { Abstract, NotAnAbstract } from "@/modules/abstracts/interface";
import type { CachedCreateInput } from "@/modules/create-cache/schema";
import { CachedPackage, ReleaseCheckFailed, type IAbstractReleases } from "./interface";

/**
 * How often the watch asks npm again. A check costs one search and one small document per package, and a new
 * abstract version is rare, so a few minutes keeps the cache close behind npm for little traffic.
 */
export const RELEASE_CHECK_INTERVAL = e.Duration.minutes(5);

/**
 * The abstracts on npm the watch checks without being asked, by fetching each one's registry document: every
 * `jive-abstract-*` package published on 2026-11-28. Any other abstract joins the cache, and from then on the watch,
 * the first time a `jive create` asks for it. npm's search is not used: it is full text, so "jive-abstract-" matches
 * thousands of unrelated packages.
 */
export const KNOWN_ABSTRACTS = [
  "jive-abstract-abstraction",
  "jive-abstract-app-expo",
  "jive-abstract-app-github-pages",
  "jive-abstract-backend-convex",
  "jive-abstract-library",
  "jive-abstract-resource",
  "jive-abstract-resource-connector",
  "jive-abstract-resource-connector-package-registry",
] as const;

const CacheFile =e.Schema.fromJsonString(e.Schema.Struct({ packages: e.Schema.Array(CachedPackage) }));
const decodeCacheFile = e.Schema.decodeUnknownOption(CacheFile);
const encodeCacheFile = e.Schema.encodeSync(CacheFile);

const nameOf = (cached: CachedPackage): string => cached._tag === "Creatable" ? cached.package.name : cached.name;
const versionOf = (cached: CachedPackage): string => cached._tag === "Creatable" ? cached.package.version : cached.version;

export class AbstractReleasesImpl extends implementing(modules.abstractReleases).uses(
  modules.abstracts,
  modules.abstractCreateCode,
  OSPlatform,
  e.FileSystem.FileSystem,
) implements IAbstractReleases {
  /** The cache in memory, read from its file the first time it is needed; none until then. */
  private readonly packages = e.Ref.makeUnsafe(e.Option.none<ReadonlyArray<CachedPackage>>());
  /** One package loads at a time, so the watch and a `jive create` asking for a package not cached yet never load it twice. */
  private readonly loading = e.Semaphore.makeUnsafe(1);

  *cached(): EffectGen<ReadonlyArray<CachedPackage>> {
    const maybePackages = yield* e.Ref.get(this.packages);
    if (e.Option.isSome(maybePackages)) return maybePackages.value;
    const fromFile = yield* this.readCacheFile();
    yield* e.Ref.set(this.packages, e.Option.some(fromFile));
    return fromFile;
  }

  *refresh({ name }: { readonly name: string }): EffectGen<CachedPackage, ReleaseCheckFailed | NotAnAbstract> {
    return yield* this.loading.withPermits(1)(e.Effect.gen(() => this.refreshNow(name)));
  }

  *watch(): EffectGen<never> {
    return yield* e.Effect.forever(e.pipe(
      e.Effect.gen(() => this.refreshAll()),
      e.Effect.andThen(e.Effect.sleep(RELEASE_CHECK_INTERVAL)),
    ));
  }

  private *refreshAll(): EffectGen<void> {
    const names = new Set([...KNOWN_ABSTRACTS, ...(yield* this.cached()).map(nameOf)]);
    for (const name of [...names].sort()) {
      const refreshed = yield* e.Effect.result(e.Effect.gen(() => this.refresh({ name })));
      if (e.Result.isFailure(refreshed)) yield* e.Effect.logWarning(`Could not check ${name} for a new version: ${refreshed.failure.reason}`);
    }
  }

  private *refreshNow(name: string): EffectGen<CachedPackage, ReleaseCheckFailed | NotAnAbstract> {
    const failed = (reason: string) => new ReleaseCheckFailed({ name, reason });
    const maybeHeld = (yield* this.cached()).find((cached) => nameOf(cached) === name);
    // npm having no such package is an answer, passed on as it is; npm not answering is a failed check.
    const version = yield* e.pipe(e.Effect.gen(() => this.dependencies.abstracts.latestPublishedVersion(name)), e.Effect.catchTag("AbstractUnavailable", ({ reason }) => e.Effect.fail(failed(reason))));
    if (maybeHeld !== undefined && versionOf(maybeHeld) === version) return maybeHeld;

    const published = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.abstracts.getPublished({ name, maybeVersion: e.Option.some(version) })));
    if (e.Result.isFailure(published)) {
      // A version npm can't serve now is tried again at the next check; one that is no abstract stays so until a new version.
      if (published.failure._tag === "AbstractUnavailable") return yield* failed(published.failure.reason);
      return yield* this.hold({ _tag: "NotCreatable", name, version, reason: published.failure.reason });
    }
    const creatable = yield* e.pipe(e.Effect.scoped(e.Effect.gen(() => this.createOptionsOf(published.success))), e.Effect.mapError(failed));
    yield* e.Effect.log(`Loaded the create options of ${name} ${version} into the create cache`);
    return yield* this.hold({ _tag: "Creatable", package: creatable });
  }

  /** The inputs `jive create` asks for from `abstract`, each choice's options computed now by its create code. */
  private *createOptionsOf(abstract: Abstract): EffectGen<{ readonly name: string; readonly version: string; readonly inputs: ReadonlyArray<CachedCreateInput>; readonly hasCreateCode: boolean }, string, e.Scope.Scope> {
    const maybeCreateCode = yield* e.pipe(e.Effect.gen(() => this.dependencies.abstractCreateCode.load(abstract)), e.Effect.mapError(({ reason }) => reason));
    const asked = yield* e.pipe(
      createInputs({ replacements: abstract.replacements, declared: e.Option.isSome(maybeCreateCode) ? maybeCreateCode.value.inputs : {} }),
      e.Result.mapError((reason) => `its create code names inputs jive can't ask for: ${reason}`),
      e.Effect.fromResult,
    );
    const inputs: Array<CachedCreateInput> = [];
    for (const { name, input } of asked) {
      inputs.push({
        name,
        input: yield* e.pipe(input, CreateInput.$match({
          FreeText: () => e.Effect.succeed<CachedCreateInput["input"]>({ _tag: "FreeText" }),
          Choice: ({ options }) => e.pipe(
            e.Effect.gen(() => options()),
            e.Effect.map((computed): CachedCreateInput["input"] => ({ _tag: "Choice", options: computed })),
            e.Effect.mapError((reason) => `its create code could not list the options for ${name}: ${reason}`),
          ),
        })),
      });
    }
    return { name: abstract.name, version: abstract.version, inputs, hasCreateCode: e.Option.isSome(maybeCreateCode) };
  }

  /** Puts `cached` in the cache in place of whatever it held for that package, and writes the cache file. */
  private *hold(cached: CachedPackage): EffectGen<CachedPackage> {
    const packages = [...(yield* this.cached()).filter((held) => nameOf(held) !== nameOf(cached)), cached].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    yield* e.Ref.set(this.packages, e.Option.some(packages));
    yield* this.writeCacheFile(packages);
    return cached;
  }

  private *cacheFile(): EffectGen<string> {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory()).createCacheFile;
  }

  /** The cache file's packages; none when there is no file yet, or it can't be read, as the watch fills it again. */
  private *readCacheFile(): EffectGen<ReadonlyArray<CachedPackage>> {
    const file = yield* this.cacheFile();
    const read = yield* e.Effect.result(this.getDependency(e.FileSystem.FileSystem).readFileString(file));
    if (e.Result.isFailure(read)) return [];
    const maybeDecoded = decodeCacheFile(read.success);
    if (e.Option.isNone(maybeDecoded)) {
      yield* e.Effect.logWarning(`${file} is not a create cache this jive reads; starting it again`);
      return [];
    }
    return maybeDecoded.value.packages;
  }

  /** Writes beside the file and renames over it, so a reader never sees half a cache. A failure is logged: the cache in memory still answers. */
  private *writeCacheFile(packages: ReadonlyArray<CachedPackage>): EffectGen<void> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const file = yield* this.cacheFile();
    const partial = `${file}.partial`;
    const written = yield* e.Effect.result(e.pipe(
      fs.makeDirectory(path.dirname(file), { recursive: true }),
      e.Effect.andThen(fs.writeFileString(partial, `${encodeCacheFile({ packages })}\n`)),
      e.Effect.andThen(fs.rename(partial, file)),
    ));
    if (e.Result.isFailure(written)) yield* e.Effect.logWarning(`Could not write the create cache to ${file}: ${written.failure.message}`);
  }
}
