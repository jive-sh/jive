import * as e from "effect";
import { OpenOrganizationAgent } from "./organization-protocol";
import { sessionBindPrefix, signData, validAuthentication, verifiedSession } from "./organization-wire";
import { parseRequest, sshString } from "./protocol";

const validUser = e.Schema.is(OpenOrganizationAgent.fields.use.members[2].fields.user);

// Extract only the variable fields needed for selection. The existing wire checks compare the
// entire message byte for byte, including flags, lengths, application, method and trailing bytes.
function fieldAt(input: { readonly bytes: Uint8Array; readonly offset: number }) {
  const { bytes, offset } = input;
  if (offset + 4 > bytes.length) return e.Option.none<Uint8Array>();
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset);
  if (length > bytes.length - offset - 4) return e.Option.none<Uint8Array>();
  return e.Option.some(bytes.slice(offset + 4, offset + 4 + length));
}

export function directBinding(message: Uint8Array) {
  return e.Option.flatMap(fieldAt({ bytes: message, offset: sessionBindPrefix.length }), hostKey =>
    e.Option.map(verifiedSession({ message, hostKey }), sessionId => ({ hostKey, sessionId })));
}

export function directAuthentication(input: {
  readonly message: Uint8Array;
  readonly sessionId: Uint8Array;
  readonly hostKey: Uint8Array;
}) {
  const { message, sessionId, hostKey } = input;
  const request = parseRequest(message);
  if (request._tag !== "SignRequest") return e.Option.none();
  const { keyBlob } = request;
  const maybeData = signData({ message, keyBlob });
  if (e.Option.isNone(maybeData)) return e.Option.none();
  const data = maybeData.value;
  const maybeName = fieldAt({ bytes: data, offset: sshString(sessionId).length + 1 });
  if (e.Option.isNone(maybeName)) return e.Option.none();
  const user = new TextDecoder().decode(maybeName.value);
  if (!validUser(user) || user.toLowerCase() === "git" ||
      !validAuthentication({ data, hostKey, sessionId, user, keyBlob })) return e.Option.none();
  return e.Option.some({ user, keyBlob, data });
}
