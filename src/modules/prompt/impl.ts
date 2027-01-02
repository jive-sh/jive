import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { NoTerminalToAsk, type IPrompt } from "./interface";

/**
 * Asks on the terminal through Effect's `Terminal`. Effect's `Terminal` doesn't say whether input is a terminal, so
 * that one fact is read from the process's stdin here, the only place jive reads it.
 */
export class TerminalPromptImpl extends implementing(modules.prompt).uses(e.Terminal.Terminal) implements IPrompt {
  *isInteractive(): EffectGen<boolean> {
    return process.stdin.isTTY === true;
  }

  *ask(question: string): EffectGen<string, NoTerminalToAsk> {
    if (process.stdin.isTTY !== true) return yield* new NoTerminalToAsk();
    yield* this.display(`${question} `);
    return yield* this.readAnswer();
  }

  *askSecret(question: string): EffectGen<string, NoTerminalToAsk> {
    if (process.stdin.isTTY !== true) return yield* new NoTerminalToAsk();
    yield* this.display(`${question} `);
    const terminal = this.getDependency(e.Terminal.Terminal);
    const characters: Array<string> = [];
    yield* e.Effect.scoped(
      e.Effect.gen(function* () {
        const mailbox = yield* terminal.readInput;
        while (true) {
          const next = yield* e.Effect.result(e.Queue.take(mailbox));
          if (e.Result.isFailure(next)) break;
          const event = next.success;
          if (event.key.ctrl && (event.key.name === "c" || event.key.name === "d")) {
            characters.length = 0;
            break;
          }
          if (event.key.name === "return" || event.key.name === "enter") break;
          if (event.key.name === "backspace") {
            characters.pop();
            continue;
          }
          if (e.Option.isSome(event.input) && !event.key.ctrl && !event.key.meta) {
            const printable = event.input.value.replace(/[\r\n]/g, "");
            for (const character of printable) characters.push(character);
          }
        }
      }),
    );
    yield* this.display("\n");
    return characters.join("").trim();
  }

  *choose({ question, options }: { readonly question: string; readonly options: ReadonlyArray<string> }): EffectGen<e.Option.Option<string>, NoTerminalToAsk> {
    if (process.stdin.isTTY !== true) return yield* new NoTerminalToAsk();
    yield* this.display(`${question}\n${options.map((option, index) => `  ${index + 1}. ${option}\n`).join("")}`);
    while (true) {
      yield* this.display(`Choose one, by its number or as written: `);
      const answer = yield* this.readAnswer();
      if (answer === "") return e.Option.none();
      const maybePicked = pickChoice({ options, answer });
      if (e.Option.isSome(maybePicked)) return maybePicked;
      yield* this.display(`${JSON.stringify(answer)} is not one of the ${options.length} options\n`);
    }
  }

  private *display(text: string): EffectGen<void, NoTerminalToAsk> {
    yield* e.pipe(
      this.getDependency(e.Terminal.Terminal).display(text),
      e.Effect.mapError(() => new NoTerminalToAsk()),
    );
  }

  /** The line typed, trimmed; a closed input (Ctrl-D) or Ctrl-C answers with nothing. */
  private *readAnswer(): EffectGen<string> {
    const answer = yield* e.pipe(
      this.getDependency(e.Terminal.Terminal).readLine,
      e.Effect.catchTag("QuitError", () => e.Effect.succeed("")),
    );
    return answer.trim();
  }
}

/** The option `answer` names: the one written as it, or else the one it numbers from 1, so an option "2" is picked as written. */
function pickChoice({ options, answer }: { readonly options: ReadonlyArray<string>; readonly answer: string }): e.Option.Option<string> {
  if (options.includes(answer)) return e.Option.some(answer);
  if (!/^[1-9][0-9]*$/.test(answer)) return e.Option.none();
  return e.Array.get(options, Number(answer) - 1);
}
