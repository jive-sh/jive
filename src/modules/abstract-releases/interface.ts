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
 * `jive-daemon`'s watch over npm for the abstracts `jive create` can use, and the cache it fills: for each one, the
 * create options of the version npm's `latest` tag names, read from that version's tarball. Its create code is loaded
 * here (`modules/abstract-create-code`, which unpacks it into a folder of its own and installs its dependencies with no
 * install script run) only when the npm account that published that version also publishes `@jive-sh/jive`, whose code
 * already runs on this machine: the code runs in this daemon, which holds the account's session, and anyone can publish
 * a `jive-abstract-*`. So someone who takes that npm account gets code into running daemons without an upgrade. Of any
 * other account's version nothing is downloaded: its inputs come from npm's document for it, and `jive create` loads
 * the package itself when someone creates from it, saying first who published it. The cache is kept in `~/.jive/create-cache.json`, so a restarted daemon answers at once.
 */
export interface IAbstractReleases {
  /** Every package the cache holds, as last loaded. */
  cached(): EffectGen<ReadonlyArray<CachedPackage>>;
  /**
   * `name` as the cache holds it once npm has been asked: its latest version loaded first when the cache holds another or
   * none. Fails with `NotAnAbstract` when npm has no package of that name.
   */
  refresh(input: { readonly name: string }): EffectGen<CachedPackage, ReleaseCheckFailed | NotAnAbstract>;
  /**
   * Refreshes, now and then every few minutes, every `jive-abstract-*` npm lists and every one the cache already
   * holds, so a newly published abstract, or a new version's options, reach the cache without anyone asking. One npm no
   * longer has leaves the cache. Never returns.
   */
  watch(): EffectGen<never>;
}
