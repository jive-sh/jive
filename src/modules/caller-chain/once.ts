import * as e from "effect";

/** `make`, run when first asked for and not again: a system library is loaded only by the program that needs it. */
export function once<A>(make: () => A): () => A {
  let maybeMade = e.Option.none<A>();
  return () => {
    const made = e.Option.getOrElse(maybeMade, make);
    maybeMade = e.Option.some(made);
    return made;
  };
}
