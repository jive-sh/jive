import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { AbstractCreate } from "jive-abstract-abstraction";
import type { Abstract } from "@/modules/abstracts/interface";

/** The abstract's code can't be imported, or what it exports as create code is not create code; the reason says which. */
export class AbstractCreateCodeUnavailable extends e.Data.TaggedError("AbstractCreateCodeUnavailable")<{ readonly reason: string }> {}

/**
 * Loading the code an abstract supplies for `jive create` (jive-abstract-abstraction's `AbstractCreate`: which inputs
 * are choices and their options, and the post-template hook) by importing the abstract's package entrypoint into
 * jive, from the same place its template came from: the workspace's build of it, whose checkout's `node_modules`
 * holds its dependencies, or the npm tarball jive downloaded, unpacked into a folder of its own with its dependencies
 * installed and no install script run. The code runs in jive's process, with jive's permissions.
 */
export interface IAbstractCreateCode {
  /**
   * The abstract's create code, or none when its entrypoint exports none: then every input is free text and no hook
   * runs. What it unpacked stays on disk until the scope closes, so the hook can run before then.
   */
  load(abstract: Abstract): EffectGen<e.Option.Option<AbstractCreate>, AbstractCreateCodeUnavailable, e.Scope.Scope>;
}
