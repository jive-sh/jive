import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { NotAnAbstract } from "@/modules/abstracts/interface";
import { CreatablePackage } from "@/modules/create-cache/schema";

/** What the cache holds for one package, at the version npm last named its latest. */
export const CachedPackage = e.Schema.Union([
  e.Schema.TaggedStruct("Creatable", { package: CreatablePackage }),
  /** That version can't be used: npm's tarball holds no template, or its package.json no replacements. */
  e.Schema.TaggedStruct("NotCreatable", { name: e.Schema.NonEmptyString, version: e.Schema.NonEmptyString, reason: e.Schema.String }),
]);
export type CachedPackage = typeof CachedPackage.Type;

/** npm could not be asked about `name`, or its latest version could not be loaded; the cache keeps what it held. */
export class ReleaseCheckFailed extends e.Data.TaggedError("ReleaseCheckFailed")<{ readonly name: string; readonly reason: string }> {}

/**
 * Execution metadata for requested packages only. An explicit create checks the npm publisher before loading
 * any code. The public completion index can never authorize execution or supply a template.
 */
export interface IAbstractReleases {
  /** Every package the cache holds, as last loaded. */
  cached(): EffectGen<ReadonlyArray<CachedPackage>>;
  /**
   * `name` as the cache holds it once npm has been asked: its latest version loaded first when the cache holds another or
   * none. Fails with `NotAnAbstract` when npm has no package of that name.
   */
  refresh(input: { readonly name: string }): EffectGen<CachedPackage, ReleaseCheckFailed | NotAnAbstract>;
}
