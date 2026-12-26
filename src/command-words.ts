import * as e from "effect";

/** Reading the words of a command whose flags jive parses itself, where a flag may take the word after it as its value. */

/** A `--<name>` or `--<name>=<value>` word. */
export interface FlagWord {
  readonly name: string;
  /** What follows its first `=`, which may be empty. */
  readonly maybeInlineValue: e.Option.Option<string>;
}

export const readFlagWord = (word: string): FlagWord => {
  const text = word.slice("--".length);
  const equals = text.indexOf("=");
  return equals === -1
    ? { name: text, maybeInlineValue: e.Option.none() }
    : { name: text.slice(0, equals), maybeInlineValue: e.Option.some(text.slice(equals + 1)) };
};

/** Words taken one at a time, so that whoever reads a flag can take the word after it too. */
export class WordReader {
  private position = 0;
  public constructor(private readonly words: ReadonlyArray<string>) {}

  /** The next word, which stays the next one; none after the last. */
  public peek(): e.Option.Option<string> {
    return e.Array.get(this.words, this.position);
  }

  /** The next word, moving past it; none after the last. */
  public take(): e.Option.Option<string> {
    const maybeWord = this.peek();
    this.position += 1;
    return maybeWord;
  }

  /** Every word left, each taken as it is reached: a loop over them that takes one goes on after it. */
  public *remaining(): Generator<string, void> {
    for (let maybeWord = this.take(); e.Option.isSome(maybeWord); maybeWord = this.take()) yield maybeWord.value;
  }
}
