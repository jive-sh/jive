import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { NoTerminalToAsk, type IPrompt } from "./interface";

/**
 * Asks on the terminal through Effect's `Terminal`. Effect's `Terminal` doesn't say whether input is a terminal, so
 * that one fact is read from the process's stdin here, the only place jive reads it.
 */
export class TerminalPromptImpl extends implementing(modules.prompt).uses(e.Terminal.Terminal) implements IPrompt {
  *ask(question: string): EffectGen<string, NoTerminalToAsk> {
    if (process.stdin.isTTY !== true) return yield* new NoTerminalToAsk();
    yield* this.display(`${question} `);
    return yield* this.readAnswer();
  }

  *choose({ question, options }: { readonly question: string; readonly options: ReadonlyArray<string> }): EffectGen<e.Option.Option<string>, NoTerminalToAsk> {
    if (process.stdin.isTTY !== true) return yield* new NoTerminalToAsk();
    yield* this.display(`${question}\n${options.map((option, index) => `  ${index + 1}. ${option}\n`).join("")}`);
    while (true) {
      yield* this.display(`Choose one, by its number or as written: `);
      const answer = yield* this.readAnswer();
      if (answer === "") return e.Option.none();
      const maybePicked = pickOption({ options, answer });
      if (e.Option.isSome(maybePicked)) return maybePicked;
      yield* this.display(`${JSON.stringify(answer)} is not one of the ${options.length} options\n`);
    }
  }

  private *display(text: string): EffectGen<void, NoTerminalToAsk> {
    yield* e.pipe(this.getDependency(e.Terminal.Terminal).display(text), e.Effect.mapError(() => new NoTerminalToAsk()));
  }

  /** The line typed, trimmed; a closed input (Ctrl-D) or Ctrl-C answers with nothing. */
  private *readAnswer(): EffectGen<string> {
    const answer = yield* e.pipe(this.getDependency(e.Terminal.Terminal).readLine, e.Effect.catchTag("QuitError", () => e.Effect.succeed("")));
    return answer.trim();
  }
}

/** The option `answer` names: the one written as it, or else the one it numbers from 1, so an option "2" is picked as written. */
function pickOption({ options, answer }: { readonly options: ReadonlyArray<string>; readonly answer: string }): e.Option.Option<string> {
  if (options.includes(answer)) return e.Option.some(answer);
  if (!/^[1-9][0-9]*$/.test(answer)) return e.Option.none();
  const numbered = options[Number(answer) - 1];
  return numbered === undefined ? e.Option.none() : e.Option.some(numbered);
}
