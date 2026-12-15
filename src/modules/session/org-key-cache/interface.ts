import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { organizationKeyName } from "@/jive-home";
import type { JiveServerError, Session } from "@/modules/jive-server/interface";
import { sameBytes, sshString } from "@/modules/signing-agent/protocol";
import { SignInFailed } from "../interface";

export const OrganizationPublicKey = e.Schema.Struct({
  organizationId: e.Schema.String.check(e.Schema.isPattern(/^[a-zA-Z0-9_-]+$/)),
  organization: e.Schema.String.check(e.Schema.makeFilter(organizationKeyName)),
  publicKey: e.Schema.String,
});
export type OrganizationPublicKey = typeof OrganizationPublicKey.Type;

/** A missing membership retires its key. A member we could not verify can neither use nor lose it. */
export interface OrganizationKeySnapshot {
  readonly keys: ReadonlyArray<OrganizationPublicKey>;
  readonly unconfirmed: ReadonlySet<string>;
}

/** The daemon takes these facts from the locked login. A cleanup receipt alone has no selected ID. */
export type OrganizationKeyRefresh = { readonly organization?: never } | {
  readonly organization: string;
  readonly maybeSelectedId: e.Option.Option<string>;
  readonly managedNames: ReadonlySet<string>;
};

/**
 * Proposal for the daemon. Provide modules.organizationKeyDirectory to the serving effect.
 * Return a complete live directory for this person, with each key read from its organization
 * and bound to the same immutable ID and current name. Fail a partial read.
 * The adapter keeps credentials and destinations private. These rows confer no repository access.
 */
export interface IOrganizationKeyDirectory {
  publicKeys(session: Session): EffectGen<ReadonlyArray<OrganizationPublicKey>, JiveServerError>;
  /** Proposal for refreshing an existing login. Only the selected organization needs a live key read on use. */
  refresh?(input: OrganizationKeyRefresh & { readonly session: Session }): EffectGen<OrganizationKeySnapshot, JiveServerError>;
}

const algorithm = "ssh-ed25519";
const keyBytes = 32;
const header = new Uint8Array([
  ...sshString(new TextEncoder().encode(algorithm)), ...sshString(new Uint8Array(keyBytes)).slice(0, 4),
]);

/** Strip untrusted comments and require the exact OpenSSH Ed25519 wire format, including both lengths. */
export function canonicalOrganizationPublicKey(line: string): e.Option.Option<string> {
  if (typeof line !== "string") return e.Option.none();
  const encoded = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: [^\p{Cc}\p{Zl}\p{Zp}]*)?$/u.exec(line)?.[1];
  if (encoded === undefined) return e.Option.none();
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length !== header.length + keyBytes || !sameBytes(bytes.subarray(0, header.length), header)) return e.Option.none();
  return e.Option.some(algorithm + " " + encoded);
}

export const keysUnavailable = () => new SignInFailed({ reason: "Could not confirm the organization SSH public keys for this sign-in." });

const decode = e.Schema.decodeUnknownOption(e.Schema.Array(OrganizationPublicKey));

export function validateOrganizationKeys(rows: ReadonlyArray<OrganizationPublicKey>): e.Option.Option<ReadonlyArray<OrganizationPublicKey>> {
  const maybeRows = decode(rows);
  if (e.Option.isNone(maybeRows)) return e.Option.none();
  const ids = new Set<string>();
  const names = new Set<string>();
  const keys = new Set<string>();
  const validated: OrganizationPublicKey[] = [];
  for (const { organizationId, organization, publicKey } of maybeRows.value) {
    const maybeKey = canonicalOrganizationPublicKey(publicKey);
    if (e.Option.isNone(maybeKey) || ids.has(organizationId) || names.has(organization) || keys.has(maybeKey.value)) {
      return e.Option.none();
    }
    ids.add(organizationId);
    names.add(organization);
    keys.add(maybeKey.value);
    validated.push({ organizationId, organization, publicKey: maybeKey.value });
  }
  return e.Option.some(validated);
}
