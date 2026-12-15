import * as e from "effect";
import { createPublicKey, verify } from "node:crypto";
import type { OrganizationUse } from "./organization-protocol";
import { parsePublicKeyLine, parseRequest, sameBytes, sshString } from "./protocol";

const text = (value: string) => new TextEncoder().encode(value);
const field = (value: string) => sshString(text(value));
const algorithm = field("ssh-ed25519");
const blob = (raw: Uint8Array) => e.Bytes.concat([algorithm, sshString(raw)]);

export function organizationIdentity(line: string) {
  const identity = parsePublicKeyLine(line);
  const key = identity.keyBlob;
  if (key.length !== algorithm.length + 4 + 32 || !sameBytes(key, blob(key.subarray(-32))) ||
      line !== "ssh-ed25519 " + Buffer.from(key).toString("base64") + " jive.sh") return e.Option.none();
  return e.Option.some(identity);
}

export function validSignature(signature: Uint8Array): boolean {
  return signature.length === algorithm.length + 4 + 64 && sameBytes(signature, blob(signature.subarray(-64)));
}

export function signData(input: { readonly message: Uint8Array; readonly keyBlob: Uint8Array }) {
  const request = parseRequest(input.message);
  // The legacy parser tolerates a trailing payload. A scoped operation must consume the entire frame.
  if (request._tag !== "SignRequest" || request.flags !== 0 || !sameBytes(request.keyBlob, input.keyBlob) ||
      input.message.length !== 1 + 4 + request.keyBlob.length + 4 + request.data.length + 4) return e.Option.none();
  return e.Option.some(request.data);
}

export function signedFile(use: Extract<OrganizationUse, { _tag: "GitSign" }> | Omit<Extract<OrganizationUse, { _tag: "SignFile" }>, "publicKeyFile">) {
  const namespace = use._tag === "GitSign" ? "git" : use.namespace;
  const digest = Buffer.from(use.digest, "hex");
  return e.Bytes.concat([
    text("SSHSIG"), field(namespace), field(""), field(digest.length === 32 ? "sha256" : "sha512"), sshString(digest),
  ]);
}

export const sessionBindPrefix = e.Bytes.concat([Uint8Array.of(27), field("session-bind@openssh.com")]);

// OpenSSH PROTOCOL.agent, session-bind@openssh.com. The authority supplies the trusted destination
// key. A host key supplied by the peer alone, a forwarded connection or a second binding cannot qualify.
export function verifiedSession(input: { readonly message: Uint8Array; readonly hostKey: Uint8Array }) {
  const { message, hostKey } = input;
  const prefix = e.Bytes.concat([sessionBindPrefix, sshString(hostKey)]);
  if (hostKey.length !== algorithm.length + 4 + 32 || !sameBytes(hostKey, blob(hostKey.subarray(-32))) ||
      message.length < prefix.length + 4) return e.Option.none();
  const size = new DataView(message.buffer, message.byteOffset, message.byteLength).getUint32(prefix.length);
  if (![32, 48, 64].includes(size)) return e.Option.none();
  const start = prefix.length + 4;
  const sessionId = message.slice(start, start + size);
  const signature = message.subarray(-65, -1);
  if (!sameBytes(message, e.Bytes.concat([prefix, sshString(sessionId), sshString(blob(signature)), Uint8Array.of(0)]))) {
    return e.Option.none();
  }
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(hostKey.subarray(-32)).toString("base64url") }, format: "jwk",
    });
    return verify(null, sessionId, key, signature) ? e.Option.some(sessionId) : e.Option.none();
  } catch {
    return e.Option.none();
  }
}

interface Authentication {
  readonly sessionId: Uint8Array;
  readonly user: string;
  readonly keyBlob: Uint8Array;
}

/** OpenSSH's host-bound method adds the initial server host key to the RFC 4252 preimage. */
export function authentication(input: Authentication & { readonly hostKey?: Uint8Array }) {
  return e.Bytes.concat([
    sshString(input.sessionId), Uint8Array.of(50), field(input.user), field("ssh-connection"),
    field(input.hostKey ? "publickey-hostbound-v00@openssh.com" : "publickey"),
    Uint8Array.of(1), algorithm, sshString(input.keyBlob),
    ...(input.hostKey ? [sshString(input.hostKey)] : []),
  ]);
}

/** Both methods require a verified session. Never take the destination key from the signing request. */
export function validAuthentication(input: Authentication & { readonly data: Uint8Array; readonly hostKey: Uint8Array }) {
  const { data, hostKey, ...session } = input;
  return sameBytes(data, authentication(session)) || sameBytes(data, authentication({ ...session, hostKey }));
}
