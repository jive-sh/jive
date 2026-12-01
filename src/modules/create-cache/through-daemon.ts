import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { isRetiredAbstract } from "@/modules/abstracts/new-package";
import type { DaemonDidNotAnswer, DaemonNotRunning } from "@/modules/daemon-client/interface";
import { CreateCacheUnavailable, type ICreateCache, type PackageNotCreatable } from "./interface";
import type { CreatablePackage, CreatablePackageVersion } from "./schema";

const unavailable = (error: DaemonNotRunning | DaemonDidNotAnswer) => new CreateCacheUnavailable({
  reason: error._tag === "DaemonNotRunning" ? `jive-daemon is not running (nothing listens on ${error.socketPath})` : `jive-daemon did not answer: ${error.detail}`,
});

/** The create cache as `jive create` reaches it: it asks `jive-daemon`, which holds the cache, on its socket. */
export class ThroughDaemonCreateCacheImpl extends implementing(modules.createCache).uses(modules.daemonClient) implements ICreateCache {
  *listPackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>, CreateCacheUnavailable> {
    const packages = yield* e.pipe(e.Effect.gen(() => this.dependencies.daemonClient.listCreatablePackages()), e.Effect.mapError(unavailable));
    return packages.filter(({ name }) => !isRetiredAbstract(name));
  }

  *getPackage({ name }: { readonly name: string }): EffectGen<CreatablePackage, CreateCacheUnavailable | PackageNotCreatable> {
    return yield* e.pipe(
      e.Effect.gen(() => this.dependencies.daemonClient.getCreatablePackage({ name })),
      e.Effect.catchTags({ DaemonNotRunning: (error) => e.Effect.fail(unavailable(error)), DaemonDidNotAnswer: (error) => e.Effect.fail(unavailable(error)) }),
    );
  }
}
