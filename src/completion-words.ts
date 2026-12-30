import * as e from "effect";
import { WordReader } from "@/command-words";
import { modules } from "@/modules";
import type { CompletionRequest, CompletionSnapshot } from "@/modules/completion-cache/schema";
import type { CompletionField } from "@/modules/jive-server/completion";

/** Tab must work during a cold start or an upgrade without trying a server, npm or the interactive create path. */
export function completionSnapshot(input: CompletionRequest) {
  return e.Effect.gen(function* () {
    const client = yield* modules.daemonClient;
    const answer = yield* e.Effect.result(e.Effect.gen(() => client.completions(input)));
    const empty: CompletionSnapshot = { index: { format: 1, packages: [] }, organizations: [] };
    return e.Result.isSuccess(answer) ? answer.success : empty;
  });
}

/** Only a finite input can offer values. Free text, numbers and JSON have no candidate list. */
export function fieldValues({ input }: CompletionField): ReadonlyArray<string> {
  if (input._tag === "Boolean") return ["false", "true"];
  return input._tag === "Choice" ? input.options : [];
}

/** Connector schemas originate from org servers. Keep each answer in one shell completion record. */
export const safeWords = (words: ReadonlyArray<string>) => words.filter((word) => /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u.test(word));

interface CompletionWords {
  readonly typed: ReadonlyArray<string>;
  readonly current: string;
}

/** Bash splits at equals signs. Reassemble the assignment, then return just the part Bash will replace. */
export function completeAssignments(input: CompletionWords, offer: (words: CompletionWords) => ReadonlyArray<string>): ReadonlyArray<string> {
  if (!input.typed.includes("=")) return offer(input);
  const words = new WordReader(input.typed);
  const typed: Array<string> = [];
  for (const first of words.remaining()) {
    let word = first;
    while (e.Option.contains(words.peek(), "=")) {
      words.take();
      const maybePart = words.take();
      const prefix = word + "=";
      if (e.Option.isNone(maybePart)) {
        return offer({ typed, current: prefix + input.current })
          .filter((value) => value.startsWith(prefix))
          .map((value) => value.slice(prefix.length));
      }
      word = prefix + maybePart.value;
    }
    typed.push(word);
  }
  return offer({ typed, current: input.current });
}
