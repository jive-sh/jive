import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { isAbstractName } from "@/modules/abstracts/new-package";
import { modules } from "@/modules";
import { CreateCacheUnavailable, PackageNotCreatable, type ICreateCache } from "./interface";
import type { CreatablePackage, CreatablePackageVersion } from "./schema";

/** Browse the signed-out public catalog locally. Only an explicit create may request a package from npm. */
export class WatchedCreateCacheImpl extends implementing(modules.createCache).uses(modules.abstractReleases, modules.completionCache) implements ICreateCache {
  *listPackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>> {
    const index = yield* this.dependencies.completionCache.publicIndex();
    return index.packages.flatMap((entry) =>
      entry.kind === "abstraction" && isAbstractName(entry.name)
        ? [
            {
              name: entry.name,
              version: entry.version,
              preview: entry.inputs.map(({ name, input }) => ({ name, input: input._tag === "Choice" ? input : { _tag: "FreeText" as const } })),
            },
          ]
        : [],
    );
  }

  *getPackage({ name }: { readonly name: string }): EffectGen<CreatablePackage, CreateCacheUnavailable | PackageNotCreatable> {
    const { abstractReleases } = this.dependencies;
    // Check npm on an explicit create even if the completion snapshot is old. A matching version
    // reuses the existing execution cache, including computed choices, without reinstalling anything.
    const cached = yield* e.pipe(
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
