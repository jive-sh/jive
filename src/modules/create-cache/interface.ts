import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { CreatablePackage, CreatablePackageVersion } from "./schema";

/** The cache could not be asked: `jive-daemon` is not running, or did not answer; the reason says which. */
export class CreateCacheUnavailable extends e.Data.TaggedError("CreateCacheUnavailable")<{ readonly reason: string }> {}

/** `name` is no package `jive create` can use: npm has none, it has no template, or its create code failed when loaded. */
export class PackageNotCreatable extends e.Data.TaggedError("PackageNotCreatable")<{ readonly name: string; readonly reason: string }> {}

/**
 * The packages `jive create` can make packages from, and each one's create options: the inputs it asks for, each
 * choice's options as its create code computed them when that version was loaded from its npm tarball. `jive create`
 * asks `jive-daemon`, which holds the cache and watches npm for new versions (`ThroughDaemonCreateCacheImpl`); the
 * daemon answers from its own copy (`WatchedCreateCacheImpl`), and can later forward the same questions to a hosted
 * cache instead, with nothing changing for `jive create`.
 */
export interface ICreateCache {
  /** Every package the cache holds that `jive create` can use, at the version it holds. */
  listPackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>, CreateCacheUnavailable>;
  /** The package `name` at the version the cache holds, loaded into the cache first when it holds none. */
  getPackage(input: { readonly name: string }): EffectGen<CreatablePackage, CreateCacheUnavailable | PackageNotCreatable>;
}
