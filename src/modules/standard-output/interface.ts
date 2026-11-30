import type { EffectGen } from "effective-modules";

/** Where this process's standard output goes, which decides whether it may carry a secret. */
export interface IStandardOutput {
  /** Whether it is a pipe to another program, rather than a terminal, a file or anything else that keeps or shows it. */
  isPipe(): EffectGen<boolean>;
}
