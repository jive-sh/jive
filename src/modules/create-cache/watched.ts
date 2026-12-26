import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { CreateCacheUnavailable, PackageNotCreatable, type ICreateCache } from "./interface";
import type { CreatablePackage, CreatablePackageVersion } from "./schema";

/**
 * The create cache inside `jive-daemon`: the copy its watch over npm keeps (`modules/abstract-releases`). A package
 * it holds is answered as held, the watch keeping it current; one it holds none of is loaded now. A load that fails
 * for now (npm not answering, an install failing) answers that the cache can't be had, so `jive create` loads the
 * abstract itself; only npm having no such abstract, or a version that is none, answers that it can't be used.
 */
export class WatchedCreateCacheImpl extends implementing(modules.createCache).uses(modules.abstractReleases) implements ICreateCache {
  *listPackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>> {
    return (yield* this.dependencies.abstractReleases.cached()).flatMap((cached) =>
      cached._tag === "Creatable" ? [{ name: cached.package.name, version: cached.package.version }] : [],
    );
  }

  *getPackage({ name }: { readonly name: string }): EffectGen<CreatablePackage, CreateCacheUnavailable | PackageNotCreatable> {
    const { abstractReleases } = this.dependencies;
    const maybeHeld = e.Array.findFirst(
      yield* abstractReleases.cached(),
      (cached) => (cached._tag === "Creatable" ? cached.package.name : cached.name) === name,
    );
    const cached = e.Option.isSome(maybeHeld)
      ? maybeHeld.value
      : yield* e.pipe(
          e.Effect.gen(() => abstractReleases.refresh({ name })),
          e.Effect.catchTags({
            NotAnAbstract: ({ reason }) => e.Effect.fail(new PackageNotCreatable({ name, reason })),
            ReleaseCheckFailed: ({ reason }) => e.Effect.fail(new CreateCacheUnavailable({ reason: `jive-daemon could not load ${name}: ${reason}` })),
          }),
        );
    if (cached._tag === "NotCreatable") return yield* new PackageNotCreatable({ name, reason: `${cached.version}: ${cached.reason}` });
    return cached.package;
  }
}
