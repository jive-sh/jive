import * as e from "effect";
import type { EffectGen } from "effective-modules";

/**
 * One file of a template or rendered package, by path relative to the package root with `/` separators.
 * Text templates carry `string` contents; binary and non-`.ejs` assets carry exact `Uint8Array` bytes.
 * Mirrors the upcoming generic `TemplateFile<string | Uint8Array>` contract tracked in jive-sh/jive-abstract-abstraction#5.
 */
export interface TemplateAsset {
  readonly path: string;
  readonly contents: string | Uint8Array;
}

/**
 * Fetching an abstract's template: the package `jive create` makes a new package from. An abstract publishes its
 * template under `template/` and the replacements that say which inputs the template asks for in its package.json's
 * `jive.abstract` (both written by jive-abstract-abstraction's build).
 */

/** The abstract can't be had now: npm or the workspace's build could not be read, or the build is stale; trying again later can work. */
export class AbstractUnavailable extends e.Data.TaggedError("AbstractUnavailable")<{ readonly reason: string }> {}

/** No abstract `jive create` can use is there: npm has no package or version of that name, or it was not built with a template. */
export class NotAnAbstract extends e.Data.TaggedError("NotAnAbstract")<{ readonly reason: string }> {}

/** Where an abstract's template came from. */
export type AbstractSource = e.Data.TaggedEnum<{
  /** The workspace's build of its checkout, `packages/<name>/dist/base`. */
  Workspace: { readonly directory: string };
  /** A version on npm: the tarball at `tarballUrl`, as downloaded. */
  Registry: { readonly tarballUrl: string; readonly tarball: Uint8Array };
}>;
export const AbstractSource = e.Data.taggedEnum<AbstractSource>();

export interface Abstract {
  readonly name: string;
  /** The version its dependents pin: the checkout's for a workspace build, the published one from npm. */
  readonly version: string;
  /** Each literal of the sample package the template was built from, mapped to the input that replaces it. */
  readonly replacements: { readonly [literal: string]: string };
  /** Paths under `template/`. Only an EJS text template loses its suffix during rendering. */
  readonly templateFiles: ReadonlyArray<TemplateAsset>;
  /**
   * Whether its package.json exports an entrypoint (`exports["."]`), which jive-abstract-library's build writes for a
   * package with a `src/index.ts`: only then can it export create code. An abstract with only a template has none.
   */
  readonly hasEntrypoint: boolean;
  readonly source: AbstractSource;
}

export interface IAbstracts {
  /**
   * The abstract named `name`, template included: the workspace's build of it when the workspace holds a built
   * checkout of it at `packages/<name>` (as workspace links run a checkout's build in place of its release), and
   * otherwise its latest version on npm.
   */
  get(input: { readonly name: string; readonly workspaceRoot: string }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract>;
  /** The workspace's build of the abstract `name`, when the workspace holds a built checkout of it at `packages/<name>`. */
  getWorkspaceBuild(input: {
    readonly name: string;
    readonly workspaceRoot: string;
  }): EffectGen<e.Option.Option<Abstract>, AbstractUnavailable | NotAnAbstract>;
  /** The abstract `name` as npm publishes it: version `maybeVersion`, or the one npm's `latest` tag names when none. */
  getPublished(input: { readonly name: string; readonly maybeVersion: e.Option.Option<string> }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract>;
  /**
   * What npm's document for `name`'s latest version says, or for `maybeVersion`: no tarball is downloaded and nothing
   * of the package runs. Fails with `NotAnAbstract` when npm has no such package or version.
   */
  release(input: { readonly name: string; readonly maybeVersion: e.Option.Option<string> }): EffectGen<AbstractRelease, AbstractUnavailable | NotAnAbstract>;
  /** The npm account that publishes `@jive-sh/jive`, whose code already runs here; none when npm names no account. */
  jivesPublisher(): EffectGen<e.Option.Option<string>, AbstractUnavailable>;
}

/** One version of a package, as npm's document for that version states it: read without downloading the package. */
export interface AbstractRelease {
  readonly name: string;
  readonly version: string;
  /**
   * The npm account that published it. None when npm names no account, as for a version published by a CI's trusted
   * publisher, whose name every package published that way shares.
   */
  readonly maybePublisher: e.Option.Option<string>;
  /** The inputs its template asks for; none when it was not built with jive-abstract-abstraction. */
  readonly maybeReplacements: e.Option.Option<{ readonly [literal: string]: string }>;
}

/** Who published a release, when that isn't the account that publishes jive: "unknown" when npm names none. */
export function otherPublisher(input: { readonly release: AbstractRelease; readonly jives: e.Option.Option<string> }): e.Option.Option<string> {
  const { maybePublisher } = input.release;
  const isJives = e.Option.isSome(maybePublisher) && e.Option.isSome(input.jives) && maybePublisher.value === input.jives.value;
  return isJives ? e.Option.none() : e.Option.some(e.Option.getOrElse(maybePublisher, () => "unknown"));
}
