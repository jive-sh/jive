import * as e from "effect";
import { inspect } from "node:util";

/**
 * Git reads the SSH protocol or a signature on stdout. Keep all Jive diagnostics on stderr
 * and name the command that produced them.
 */
export const wrapperLogger = (programName: string) =>
  e.Logger.layer([
    e.Logger.make(({ logLevel, message }) => {
      const text = (Array.isArray(message) ? message : [message])
        .map((part) => (typeof part === "string" ? part : inspect(part, { depth: Infinity, colors: false })))
        .join(" ");
      process.stderr.write(`${programName}: ${logLevel === "Warn" ? "warning: " : ""}${text}\n`);
    }),
  ]);
