import { Array, Option } from "effect";

export interface HelpListing {
  readonly name: string;
  readonly maybeDescription: Option.Option<string>;
}

const COMMAND_LINE = /^ {2}(\S+)(?:\s{2,}(\S.*?))?\s*$/;

/**
 * The "Commands:" section of a jive help page: one "  name   description" line per command, up to the first line
 * that is not one. None when the output is not a help page.
 */
export const parseHelp = (output: string): Option.Option<ReadonlyArray<HelpListing>> => {
  const lines = output.split("\n");
  if (!output.startsWith("Usage: ")) return Option.none();
  const start = lines.indexOf("Commands:");
  if (start === -1) return Option.some([]);
  const maybeListings = lines.slice(start + 1).map((line): Option.Option<HelpListing> =>
    Option.map(
      Option.fromNullOr(COMMAND_LINE.exec(line)),
      // A command with no description has no second group.
      ([, name = "", ...descriptions]) => ({ name, maybeDescription: Option.flatMap(Array.head(descriptions), Option.fromUndefinedOr) }),
    ),
  );
  return Option.some(Array.getSomes(Array.takeWhile(maybeListings, Option.isSome)));
};
