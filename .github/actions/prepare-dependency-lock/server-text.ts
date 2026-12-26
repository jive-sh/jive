import * as e from "effect";

/**
 * Two texts the organization's server also makes, and compares with the ones sent to it letter for letter:
 * `withDependency` and `canonicalJson` of jive-abstract-organization (app/dependencies). Both change together, the server
 * first.
 */

/** `text`, a package.json that says `manifest`, with `name` pinned at `version` in its dependencies, in name order and with the same indentation. */
export function withDependency(input: {
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly text: string;
  readonly name: string;
  readonly version: string;
}): string {
  const { dependencies: maybeDependencies } = e.Schema.decodeUnknownSync(
    e.Schema.Struct({ dependencies: e.Schema.OptionFromOptionalNullOr(e.Schema.Record(e.Schema.String, e.Schema.String)) }),
  )(input.manifest);
  const current = e.Option.getOrElse(maybeDependencies, () => ({}));
  if (e.Record.has(current, input.name)) throw new Error(`${input.name} is already a dependency`);
  const dependencies = inKeyOrder({ ...current, [input.name]: input.version });
  const indentation = e.pipe(
    e.Option.fromNullOr(/^\{\r?\n([ \t]+)"/.exec(input.text)),
    e.Option.match({ onNone: () => "  ", onSome: ([, spaces = ""]) => spaces }),
  );
  return `${JSON.stringify({ ...input.manifest, dependencies }, (_key, part: unknown) => part, indentation)}\n`;
}

/** `value` as JSON with every object's keys in order, so that two readings of one value are the same text; empty for no value. */
export const canonicalJson = (value: unknown): string =>
  e.Option.getOrElse(
    e.Option.fromUndefinedOr(JSON.stringify(value, (_key, part: unknown) => (e.Predicate.isObject(part) ? inKeyOrder(part) : part))),
    () => "",
  );

const inKeyOrder = (object: Readonly<Record<PropertyKey, unknown>>) =>
  Object.fromEntries(Object.entries(object).sort(([left], [right]) => (left < right ? -1 : 1)));
