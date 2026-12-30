import * as e from "effect";
import { WordReader, readFlagWord } from "@/command-words";
import { fieldValues } from "@/completion-words";
import type { CompletionField } from "@/modules/jive-server/completion";
import type { CreatablePackage, CreatablePackageVersion } from "@/modules/create-cache/schema";
import { ABSTRACT_NAME_PREFIX, REPOSITORY_INPUT } from "./new-package";

/**
 * The words of `jive create <kind words…> [--<input> <value>…]` as the create cache's packages allow them: the kinds
 * there are, what Tab offers next, and the line that lists one package and its inputs. Pure; the caller reads the cache.
 */

/** The kind words an abstract's name stands for: `jive-abstract-agentic-workflow` is `agentic workflow`. */
export function kindWordsOf(abstractName: string): ReadonlyArray<string> {
  return abstractName.slice(ABSTRACT_NAME_PREFIX.length).split("-");
}

/** Where the words typed so far have got: naming the kind, or giving the inputs of a kind that names a package. */
export type CreatePosition =
  | { readonly _tag: "Kind"; readonly kindWords: ReadonlyArray<string> }
  | { readonly _tag: "Inputs"; readonly kindWords: ReadonlyArray<string>; readonly flagWords: ReadonlyArray<string> };

/** Reads the words before the one being typed: the kind is every word before the first `--` flag. */
export function createPosition(input: { readonly typed: ReadonlyArray<string>; readonly current: string }): CreatePosition {
  const firstFlag = input.typed.findIndex((word) => word.startsWith("--"));
  if (firstFlag !== -1) return { _tag: "Inputs", kindWords: input.typed.slice(0, firstFlag), flagWords: input.typed.slice(firstFlag) };
  return input.current.startsWith("-") ? { _tag: "Inputs", kindWords: input.typed, flagWords: [] } : { _tag: "Kind", kindWords: input.typed };
}

/** The words that can follow `kindWords` in a kind: the next word of every package whose kind starts with them, once each. */
export function nextKindWords(input: {
  readonly packages: ReadonlyArray<CreatablePackageVersion>;
  readonly kindWords: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const next = input.packages
    .map(({ name }) => kindWordsOf(name))
    .filter((words) => input.kindWords.every((word, index) => e.Option.contains(e.Array.get(words, index), word)))
    .flatMap((words) => e.Option.toArray(e.Array.get(words, input.kindWords.length)));
  return [...new Set(next)].sort();
}

/**
 * What Tab offers among `cached`'s inputs after `flagWords`: a choice's options right after its `--<input>`, otherwise
 * the inputs not given yet. Nothing where a free-text value is being typed.
 */
export function inputCandidates(input: {
  readonly cached: { readonly inputs: ReadonlyArray<CompletionField> };
  readonly flagWords: ReadonlyArray<string>;
  readonly current: string;
}): ReadonlyArray<string> {
  const given = new Set<string>();
  const words = new WordReader(input.flagWords);
  for (const word of words.remaining()) {
    if (!word.startsWith("--")) continue;
    const { name, maybeInlineValue } = readFlagWord(word);
    given.add(name);
    if (e.Option.isSome(maybeInlineValue)) continue;
    // The last word is a flag, so what is being typed is its value.
    if (e.Option.isNone(words.take())) {
      return e.Option.match(
        e.Array.findFirst(input.cached.inputs, (cached) => cached.name === name),
        {
          onNone: () => [],
          onSome: fieldValues,
        },
      );
    }
  }
  if (input.current.startsWith("--")) {
    const flag = readFlagWord(input.current);
    if (e.Option.isSome(flag.maybeInlineValue)) {
      const maybeAsked = e.Array.findFirst(input.cached.inputs, (field) => field.name === flag.name);
      return e.Option.match(maybeAsked, { onNone: () => [], onSome: (field) => fieldValues(field).map((value) => `--${field.name}=${value}`) });
    }
  }
  return [...input.cached.inputs.map(({ name }) => name), REPOSITORY_INPUT].filter((name) => !given.has(name)).map((name) => `--${name}`);
}

/** The line that lists a package and its inputs: the words that create it, each input, and a choice's options. */
export function listingLine(cached: CreatablePackage): string {
  const inputs = [
    ...cached.inputs.map(({ name, input }) => `--${name} <${input._tag === "Choice" ? input.options.join("|") : "text"}>`),
    `--${REPOSITORY_INPUT} <owner>/<name>`,
  ];
  const published = e.Option.match(cached.otherPublisher, { onNone: () => "", onSome: (publisher) => `, published by npm account ${publisher}, not Jive's` });
  return `${kindWordsOf(cached.name).join(" ")} (${cached.name} ${cached.version}${published}): ${inputs.join(" ")}`;
}
