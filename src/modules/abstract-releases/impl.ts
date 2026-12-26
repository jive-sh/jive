import * as e from "effect";
import * as path from "node:path";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { CreateInput, createInputs } from "jive-abstract-abstraction";
import { jiveHomePaths } from "@/jive-home";
import { MOST_ABSTRACTS } from "@/modules/abstracts/impl";
import { modules } from "@/modules";
import { NotAnAbstract, otherPublisher, type Abstract, type AbstractRelease } from "@/modules/abstracts/interface";
import type { CachedCreateInput } from "@/modules/create-cache/schema";
import { CachedPackage, ReleaseCheckFailed, type IAbstractReleases } from "./interface";

/**
 * How often the watch asks npm again. A check costs one search and one small document per package, and a new
 * abstract version is rare, so a few minutes keeps the cache close behind npm for little traffic.
 */
export const RELEASE_CHECK_INTERVAL = e.Duration.minutes(5);

/** 2: each package says who published it when that isn't jive's own account. A file of another format is started again. */
const CacheFile = e.Schema.fromJsonString(e.Schema.Struct({ format: e.Schema.Literal(2), packages: e.Schema.Array(CachedPackage) }));
const decodeCacheFile = e.Schema.decodeUnknownOption(CacheFile);
const encodeCacheFile = e.Schema.encodeSync(CacheFile);

const nameOf = (cached: CachedPackage): string => (cached._tag === "Creatable" ? cached.package.name : cached.name);
const versionOf = (cached: CachedPackage): string => (cached._tag === "Creatable" ? cached.package.version : cached.version);

/** What the cache holds for another account's release, of which nothing was downloaded. */
const fromDocument = ({ release, publisher }: { readonly release: AbstractRelease; readonly publisher: string }): CachedPackage => {
  const { name, version, maybeReplacements } = release;
  const inputs = e.Option.isSome(maybeReplacements)
    ? createInputs({ replacements: maybeReplacements.value, declared: {} })
    : e.Result.fail("its package.json lacks jive.abstract.replacements: it was not built with jive-abstract-abstraction");
  return e.Result.isFailure(inputs)
    ? { _tag: "NotCreatable", name, version, reason: inputs.failure }
    : {
        _tag: "Creatable",
        package: {
          name,
          version,
          inputs: inputs.success.map((asked) => ({ name: asked.name, input: { _tag: "FreeText" } })),
          hasCreateCode: true,
          otherPublisher: e.Option.some(publisher),
        },
      };
};

export class AbstractReleasesImpl
  extends implementing(modules.abstractReleases).uses(modules.abstracts, modules.abstractCreateCode, OSPlatform, e.FileSystem.FileSystem)
  implements IAbstractReleases
{
  /** The cache in memory, read from its file the first time it is needed; none until then. */
  private readonly packages = e.Ref.makeUnsafe(e.Option.none<ReadonlyArray<CachedPackage>>());
  /** A request and the watch may both need the file at startup. Only one reads and migrates it. */
  private readonly reading = e.Semaphore.makeUnsafe(1);
  /** One package loads at a time, so the watch and a `jive create` asking for a package not cached yet never load it twice. */
  private readonly loading = e.Semaphore.makeUnsafe(1);

  *cached(): EffectGen<ReadonlyArray<CachedPackage>> {
    const maybePackages = yield* e.Ref.get(this.packages);
    if (e.Option.isSome(maybePackages)) return maybePackages.value;
    return yield* this.reading.withPermits(1)(
      e.Effect.gen({ self: this }, function* () {
        const maybeLoaded = yield* e.Ref.get(this.packages);
        if (e.Option.isSome(maybeLoaded)) return maybeLoaded.value;
        const fromFile = yield* this.readCacheFile();
        yield* e.Ref.set(this.packages, e.Option.some(fromFile));
        return fromFile;
      }),
    );
  }

  *refresh({ name }: { readonly name: string }): EffectGen<CachedPackage, ReleaseCheckFailed | NotAnAbstract> {
    return yield* this.loading.withPermits(1)(e.Effect.gen(() => this.refreshNow(name)));
  }

  *watch(): EffectGen<never> {
    return yield* e.Effect.forever(
      e.pipe(
        e.Effect.gen(() => this.refreshAll()),
        e.Effect.andThen(e.Effect.sleep(RELEASE_CHECK_INTERVAL)),
      ),
    );
  }

  private *refreshAll(): EffectGen<void> {
    const listed = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.abstracts.publishedNames()));
    if (e.Result.isFailure(listed)) yield* e.Effect.logWarning(`Could not list the abstracts on npm: ${listed.failure.reason}`);
    const names = new Set([...(e.Result.isSuccess(listed) ? listed.success : []), ...(yield* this.cached()).map(nameOf)]);
    for (const name of [...names].sort()) {
      const refreshed = yield* e.Effect.result(e.Effect.gen(() => this.refresh({ name })));
      if (e.Result.isSuccess(refreshed)) continue;
      // npm has no package of that name any more, or marks it deprecated, so nothing can be created from it. That is
      // npm's answer, not a failed check, so it is no warning: a deprecated name stays in npm's listing for good.
      if (refreshed.failure._tag === "NotAnAbstract") {
        if ((yield* this.cached()).some((cached) => nameOf(cached) === name)) yield* this.drop(name);
        continue;
      }
      yield* e.Effect.logWarning(`Could not check ${name} for a new version: ${refreshed.failure.reason}`);
    }
  }

  private *refreshNow(name: string): EffectGen<CachedPackage, ReleaseCheckFailed | NotAnAbstract> {
    const failed = (reason: string) => new ReleaseCheckFailed({ name, reason });
    const maybeHeld = e.Array.findFirst(yield* this.cached(), (cached) => nameOf(cached) === name);
    // npm having no such package is an answer, passed on as it is; npm not answering is a failed check.
    const unavailable = ({ reason }: { readonly reason: string }) => e.Effect.fail(failed(reason));
    const { abstracts } = this.dependencies;
    const release = yield* e.pipe(
      e.Effect.gen(() => abstracts.release({ name, maybeVersion: e.Option.none() })),
      e.Effect.catchTag("AbstractUnavailable", unavailable),
    );
    const { version } = release;
    if (e.Option.isSome(maybeHeld) && versionOf(maybeHeld.value) === version) return maybeHeld.value;
    if (e.Option.isNone(maybeHeld) && (yield* this.cached()).length >= MOST_ABSTRACTS)
      return yield* failed(`the create cache is full: it holds ${MOST_ABSTRACTS} packages`);

    // Who published it is asked before anything of it is downloaded.
    const maybeOther = otherPublisher({
      release,
      jives: yield* e.pipe(
        e.Effect.gen(() => abstracts.jivesPublisher()),
        e.Effect.catchTag("AbstractUnavailable", unavailable),
      ),
    });
    if (e.Option.isSome(maybeOther)) return yield* this.hold(fromDocument({ release, publisher: maybeOther.value }));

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
  private *createOptionsOf(abstract: Abstract): EffectGen<
    {
      readonly name: string;
      readonly version: string;
      readonly inputs: ReadonlyArray<CachedCreateInput>;
      readonly hasCreateCode: boolean;
      readonly otherPublisher: e.Option.Option<string>;
    },
    string,
    e.Scope.Scope
  > {
    const maybeCreateCode = yield* e.pipe(
      e.Effect.gen(() => this.dependencies.abstractCreateCode.load(abstract)),
      e.Effect.mapError(({ reason }) => reason),
    );
    const asked = yield* e.pipe(
      createInputs({ replacements: abstract.replacements, declared: e.Option.isSome(maybeCreateCode) ? maybeCreateCode.value.inputs : {} }),
      e.Result.mapError((reason) => `its create code names inputs jive can't ask for: ${reason}`),
      e.Effect.fromResult,
    );
    const inputs: Array<CachedCreateInput> = [];
    for (const { name, input } of asked) {
      inputs.push({
        name,
        input: yield* e.pipe(
          input,
          CreateInput.$match({
            FreeText: () => e.Effect.succeed<CachedCreateInput["input"]>({ _tag: "FreeText" }),
            Choice: ({ options }) =>
              e.pipe(
                e.Effect.gen(() => options()),
                e.Effect.map((computed): CachedCreateInput["input"] => ({ _tag: "Choice", options: computed })),
                e.Effect.mapError((reason) => `its create code could not list the options for ${name}: ${reason}`),
              ),
          }),
        ),
      });
    }
    return { name: abstract.name, version: abstract.version, inputs, hasCreateCode: e.Option.isSome(maybeCreateCode), otherPublisher: e.Option.none() };
  }

  /** Removes `name` from the cache, and writes the cache file. */
  private *drop(name: string): EffectGen<void> {
    const packages = (yield* this.cached()).filter((held) => nameOf(held) !== name);
    yield* e.Ref.set(this.packages, e.Option.some(packages));
    yield* this.writeCacheFile(packages);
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
    const written = yield* e.Effect.result(
      e.pipe(
        fs.makeDirectory(path.dirname(file), { recursive: true }),
        e.Effect.andThen(fs.writeFileString(partial, `${encodeCacheFile({ format: 2, packages })}\n`)),
        e.Effect.andThen(fs.rename(partial, file)),
      ),
    );
    if (e.Result.isFailure(written)) yield* e.Effect.logWarning(`Could not write the create cache to ${file}: ${written.failure.message}`);
  }
}
