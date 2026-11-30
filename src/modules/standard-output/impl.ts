import * as e from "effect";
import { fstatSync } from "node:fs";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import type { IStandardOutput } from "./interface";

const STDOUT = 1;

export class StandardOutputImpl extends implementing(modules.standardOutput) implements IStandardOutput {
  *isPipe(): EffectGen<boolean> {
    // A closed descriptor can't be read, so it is no pipe. A socket isn't one either: it may be a service's log.
    return yield* e.pipe(
      e.Effect.try({ try: () => fstatSync(STDOUT).isFIFO(), catch: () => "not readable" as const }),
      e.Effect.orElseSucceed(() => false),
    );
  }
}
