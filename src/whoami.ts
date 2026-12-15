import * as e from "effect";

export function userWhoamiOutput({ handle, maybeOrganizations }: {
  readonly handle: string;
  readonly maybeOrganizations: e.Option.Option<ReadonlyArray<string>>;
}): string {
  if (e.Option.isNone(maybeOrganizations)) return `${handle}\n\nOrganizations unavailable`;
  const names = maybeOrganizations.value;
  if (names.length === 0) return `${handle}\n\nNo organizations`;
  return [handle, "", "Organizations", ...names.map((name) => `  ${name}`)].join("\n");
}
