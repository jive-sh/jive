import * as e from "effect";
import type { ConnectorGroups } from "@/modules/jive-server/organization-repository";

// A mount goes to stdout as a single name. Reject a malformed list before printing any of it.
export const ConnectorMounts = e.Schema.Array(e.Schema.NonEmptyString.check(e.Schema.isPattern(/^[^\s\p{Cc}\p{Cf}]+$/u)));
export type ConnectorMounts = typeof ConnectorMounts.Type;
const decodeMounts = e.Schema.decodeUnknownOption(ConnectorMounts);

/** One installation can appear under several providers. Two mounts can share a system during a migration. */
export function installedConnectorMounts(groups: typeof ConnectorGroups.Type): e.Option.Option<ConnectorMounts> {
  const mounts = new Set<string>();
  for (const { connectors } of groups.categories) {
    for (const { mount } of connectors) mounts.add(mount);
  }
  return decodeMounts([...mounts].sort());
}
