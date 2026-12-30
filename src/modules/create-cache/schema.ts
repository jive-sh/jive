import * as e from "effect";

/**
 * What the create cache holds about each package `jive create` can make packages from, in the form `jive-daemon`
 * answers it on its socket and keeps it on disk. It imports nothing but `effect`.
 */

/** One input `jive create` asks for: free text, or one of the options its create code computed when the version loaded. */
export const CachedCreateInput = e.Schema.Struct({
  name: e.Schema.NonEmptyString,
  input: e.Schema.Union([e.Schema.TaggedStruct("FreeText", {}), e.Schema.TaggedStruct("Choice", { options: e.Schema.Array(e.Schema.String) })]),
});
export type CachedCreateInput = typeof CachedCreateInput.Type;

/** An abstract's version `jive create` can use, with the inputs it asks for in the order it asks. */
export const CreatablePackage = e.Schema.Struct({
  name: e.Schema.NonEmptyString,
  version: e.Schema.NonEmptyString,
  inputs: e.Schema.Array(CachedCreateInput),
  /** Whether the version exports create code, whose post-template hook `jive create` then runs. */
  hasCreateCode: e.Schema.Boolean,
  /**
   * The npm account that published the version, when it isn't the one that publishes jive ("unknown" when npm names
   * none). Nothing of such a version was downloaded: `inputs` are its template's as npm's document states them, all
   * free text, and `jive create` downloads the package and runs its code and template itself, when someone creates from it.
   */
  otherPublisher: e.Schema.OptionFromOptionalKey(e.Schema.NonEmptyString),
});
export type CreatablePackage = typeof CreatablePackage.Type;

/** A package's name and the version the cache holds. */
export const CreatablePackageVersion = e.Schema.Struct({
  name: e.Schema.NonEmptyString,
  version: e.Schema.NonEmptyString,
  /** For browsing only. A pre-index daemon only supplies the name and version. */
  preview: e.Schema.optionalKey(e.Schema.Array(CachedCreateInput)),
});
export type CreatablePackageVersion = typeof CreatablePackageVersion.Type;
