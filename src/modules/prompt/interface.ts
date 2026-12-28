import * as e from "effect";
import type { EffectGen } from "effective-modules";

/** jive's input is not a terminal (a pipe, a file, a CI job), so there is nobody to answer a question. */
export class NoTerminalToAsk extends e.Data.TaggedError("NoTerminalToAsk") {}

/** Questions jive asks the person running it, on the terminal it runs in. */
export interface IPrompt {
  /** Whether stdin is an interactive terminal that can answer prompts. */
  isInteractive(): EffectGen<boolean>;
  /**
   * Asks `question` and returns the line typed, trimmed. Fails with `NoTerminalToAsk` when jive's input is not a
   * terminal, without asking.
   */
  ask(question: string): EffectGen<string, NoTerminalToAsk>;
  /**
   * Asks `question` without echoing typed characters (for secrets like admin keys) and returns the answer, trimmed.
   * Fails with `NoTerminalToAsk` when jive's input is not a terminal, without asking.
   */
  askSecret(question: string): EffectGen<string, NoTerminalToAsk>;
  /**
   * Asks `question` with `options` listed and numbered, and returns the option picked by its text or its number, asking
   * again after any other answer. None when the person answers with nothing: an empty line, or a closed input. Fails
   * with `NoTerminalToAsk` when jive's input is not a terminal, without asking.
   */
  choose(input: { readonly question: string; readonly options: ReadonlyArray<string> }): EffectGen<e.Option.Option<string>, NoTerminalToAsk>;
}
