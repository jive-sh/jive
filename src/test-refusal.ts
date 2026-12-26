import * as e from "effect";
import { BadPreconditionsError } from "@/errors";

/** For tests: the `BadPreconditionsError` a command ended with, so its cause and fix can be read. */
export const badPreconditions = (maybeError: e.Option.Option<unknown>): BadPreconditionsError =>
  e.Option.match(maybeError, {
    onNone: () => {
      throw new Error("the command did not fail");
    },
    onSome: (error) => {
      if (error instanceof BadPreconditionsError) return error;
      throw new Error(`the command failed with something else: ${String(error)}`);
    },
  });
