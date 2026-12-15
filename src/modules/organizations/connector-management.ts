import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { MemberOrganizationName } from "./repository";

// The organization's lock preparation accepts a lowercase package name of at most 214 characters.
const prefix = "jive-connector-";
const ShortName = e.Schema.NonEmptyString.check(
  e.Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  e.Schema.isMaxLength(214 - prefix.length),
  e.Schema.makeFilter((word) => !word.startsWith(prefix)),
);
const Mount = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[A-Za-z_$][\w$]*$/));
const ResourceWord = e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/));
const Resource = e.Schema.Struct({ provider: ResourceWord, resourceType: ResourceWord });
type Resource = typeof Resource.Type;

const Installable = e.Schema.Struct({
  connector: ShortName,
  offers: e.Schema.Array(Resource).check(e.Schema.isNonEmpty(), e.Schema.isUnique()),
});
const scope = {
  name: MemberOrganizationName.check(e.Schema.isTrimmed()),
  revision: e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[^\s\p{Cc}\p{Cf}]+$/u)),
};
export const ConnectorIndex = e.Schema.Union([
  e.Schema.TaggedStruct("Install", {
    ...scope,
    available: e.Schema.Array(Installable).check(e.Schema.makeFilter((entries) =>
      new Set(entries.map(({ connector }) => connector)).size === entries.length)),
  }),
  e.Schema.TaggedStruct("Uninstall", { ...scope, mounts: e.Schema.Array(Mount).check(e.Schema.isUnique()) }),
]);
export type ConnectorIndex = typeof ConnectorIndex.Type;
export type ConnectorQuery = Pick<ConnectorIndex, "name" | "_tag">;
type Target = Pick<ConnectorIndex, "name" | "revision">;

export type ConnectorChange = e.Data.TaggedEnum<{
  Install: Target & { readonly package: string; readonly requested: ReadonlyArray<Resource> };
  Uninstall: Target & { readonly mount: string };
}>;

/**
 * Proposal only. The installed peer and organization must resolve the current person for every call.
 * The index contains only public names and a non-secret revision, never credentials or enabled defaults.
 */
export interface IConnectorManagement {
  /** Discovery only. Execution must always recheck the exact mounted action and current authorization. */
  supports?(input: { readonly name: string; readonly command: ConnectorQuery["_tag"] }): EffectGen<boolean>;
  index(query: ConnectorQuery): EffectGen<ConnectorIndex, "refused" | "unavailable" | "unsupported">;
  /**
   * Check the same person, organization, exact package and offers or mounted instance against the revision.
   * Recheck current authority, existing grants, repository and owner IDs and branch head at each write.
   * Never grant access, replace a connection or infer how to remove bound resources or stored data.
   * Acknowledgement means the organization accepted the request, not that a deployment finished.
   */
  change(request: ConnectorChange): EffectGen<"accepted", "refused" | "unavailable" | "unsupported">;
}

const decode = e.Schema.decodeUnknownOption(ConnectorIndex, { onExcessProperty: "error" });
export const validOrganization = e.Schema.is(scope.name);
export const validConnector = { Install: e.Schema.is(ShortName), Uninstall: e.Schema.is(Mount) };
export const packageForConnector = (connector: string) => prefix + connector;

export function matchingIndex({ query, reply }: { readonly query: ConnectorQuery; readonly reply: unknown }) {
  return e.Option.filter(decode(reply), (index) => index.name === query.name && index._tag === query._tag);
}

/** The connector expects distinct provider/type pairs in offer order. An empty answer cancels. */
export function selectedResources({ offers, answer }: {
  readonly offers: ReadonlyArray<Resource>;
  readonly answer: string;
}): e.Option.Option<ReadonlyArray<Resource>> {
  const selected = new Set<number>();
  for (const word of answer.trim().split(/\s+/)) {
    const index = Number(word) - 1;
    if (!/^[1-9][0-9]*$/.test(word) || index >= offers.length || selected.has(index)) return e.Option.none();
    selected.add(index);
  }
  return e.Option.some(offers.filter((_, index) => selected.has(index)));
}
