import { expect, test } from "bun:test";
import * as e from "effect";
import { generateKeyPairSync, sign } from "node:crypto";
import { destinationForKey } from "./direct-destination";
import { directAuthentication, directBinding } from "./direct-wire";
import { authentication, signedFile } from "./organization-wire";
import { AgentMessageType, sshString } from "./protocol";

const field = (value: string) => sshString(Buffer.from(value));
const blob = (raw: Uint8Array) => e.Bytes.concat([field("ssh-ed25519"), sshString(raw)]);
const host = generateKeyPairSync("ed25519");
const hostKey = blob(Buffer.from(host.publicKey.export({ format: "jwk" }).x!, "base64url"));
const keyBlob = blob(crypto.getRandomValues(new Uint8Array(32)));
const sessionId = crypto.getRandomValues(new Uint8Array(32));
const binding = e.Bytes.concat([
  Uint8Array.of(27), field("session-bind@openssh.com"), sshString(hostKey),
  sshString(sessionId), sshString(blob(sign(null, sessionId, host.privateKey))), Uint8Array.of(0),
]);
const request = (data: Uint8Array) => e.Bytes.concat([
  Uint8Array.of(AgentMessageType.SignRequest), sshString(keyBlob), sshString(data), new Uint8Array(4),
]);
const auth = { sessionId, user: "dev", keyBlob };
const pin = "ssh-ed25519 " + Buffer.from(hostKey).toString("base64");
const destination = (contents: string) => destinationForKey({ contents, hostKey });

test("only the host key from a verified, non-forwarded session can complete host-bound authentication", () => {
  const verified = e.Option.getOrThrow(directBinding(binding));
  expect(verified).toEqual({ hostKey, sessionId });
  const plain = authentication(auth);
  const bound = authentication({ ...auth, hostKey });
  for (const data of [plain, bound]) {
    expect(directAuthentication({ ...verified, message: request(data) })).toEqual(e.Option.some({ user: auth.user, keyBlob, data }));
  }
  const file = { _tag: "SignFile", organization: "acme", organizationId: "one", accountId: "owner", digest: "ee".repeat(64) } as const;
  for (const data of [
    authentication({ ...auth, hostKey: keyBlob }), bound.slice(0, -1), e.Bytes.concat([plain, sshString(hostKey)]),
    authentication({ ...auth, sessionId: new Uint8Array(32) }), authentication({ ...auth, keyBlob: hostKey }),
    authentication({ ...auth, user: "git" }), authentication({ ...auth, user: "Git", hostKey }),
    authentication({ ...auth, user: "dev\0git" }), signedFile({ ...file, namespace: "git" }),
    signedFile({ ...file, namespace: "file" }), Buffer.from("git-upload-pack 'org/repo.git'"),
  ]) {
    expect(e.Option.isNone(directAuthentication({ ...verified, message: request(data) }))).toBe(true);
  }
  const flags = request(bound);
  flags[flags.length - 1] = 1;
  for (const message of [flags, request(plain).slice(0, -1), e.Bytes.concat([request(bound), Uint8Array.of(0)])]) {
    expect(e.Option.isNone(directAuthentication({ ...verified, message }))).toBe(true);
  }
});

test("a forged, truncated, forwarded or extended session binding is unusable", () => {
  const forwarded = binding.slice();
  forwarded[forwarded.length - 1] = 1;
  const forged = binding.slice();
  forged[forged.length - 2] = forged[forged.length - 2]! ^ 1;
  for (const message of [forwarded, forged, binding.slice(0, -1), binding.slice(0, 9), e.Bytes.concat([binding, Uint8Array.of(0)])]) {
    expect(e.Option.isNone(directBinding(message))).toBe(true);
  }
});

test("one literal known_hosts pin identifies its destination, including a nondefault port", () => {
  expect(destination("# comment\nHOST.invalid " + pin + " owner\n")).toEqual(e.Option.some({ host: "host.invalid", port: 22 }));
  expect(destination("[host.invalid]:2222 " + pin)).toEqual(e.Option.some({ host: "host.invalid", port: 2222 }));
  expect(destination("[::1]:2022 " + pin)).toEqual(e.Option.some({ host: "[::1]", port: 2022 }));
});

test("an alias cannot conceal a Git endpoint, revoked, hashed or ambiguous key", () => {
  const literal = "host.invalid " + pin + "\n";
  for (const name of [
    "github.com", "SSH.GitHub.com.", "[ssh.github.com]:443", "alias.github.com", "host.invalid,github.com",
    "|1|abc|def", "*.invalid", "!other", "@revoked host.invalid", "@cert-authority host.invalid",
    "[host.invalid]:22", "[host.invalid]:0", "[host.invalid]:65536", "[host.invalid]:028", "a/b", "-option",
  ]) {
    const entry = name + " " + pin;
    expect(e.Option.isNone(destination(entry))).toBe(true);
    expect(e.Option.isNone(destination(literal + entry))).toBe(true);
  }
  for (const contents of ["", literal + literal, literal + "other.invalid " + pin,
    literal + "[host.invalid]:2222 " + pin, "host.invalid ssh-ed25519 " + Buffer.from(keyBlob).toString("base64")]) {
    expect(e.Option.isNone(destination(contents))).toBe(true);
  }
});
