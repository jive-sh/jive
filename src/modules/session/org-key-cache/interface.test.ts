import { expect, test } from "bun:test";
import * as e from "effect";
import * as path from "node:path";
import { jiveHomePaths, organizationPublicKeyFile } from "@/jive-home";
import { canonicalOrganizationPublicKey, validateOrganizationKeys } from "./interface";

// Independent OpenSSH encoding of a 32-byte public key.
const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43);
const acme = { organization: "acme", organizationId: "stable_123", publicKey };
const homeDirectory = path.resolve("fixture-home");

test("the organization name alone selects the flat public filename", () => {
  expect(organizationPublicKeyFile({ homeDirectory, organization: "acme" }))
    .toEqual(e.Option.some(path.join(homeDirectory, ".jive", "ssh", "acme.pub")));
  expect(jiveHomePaths(homeDirectory).accountPublicKeyFile).toBe(path.join(homeDirectory, ".jive", "ssh", "account.pub"));
  expect(e.Option.isNone(organizationPublicKeyFile({ homeDirectory: "relative", organization: "acme" }))).toBe(true);
});

test.each([
  "account", "ACCOUNT", "Account", "Acme", "acme.pub", "acme.", "acme ", "acme\n", "acme\0",
  ".", "..", "../escape", "/absolute", "nested/path", "nested\\path", "C:\\escape", "acme:stream",
  "%2e%2e", "a\u0301cme", "ａｃｍｅ", "aux", "con", "nul", "lpt1", "com9", "-leading", "trailing-", "x".repeat(65),
].map(organization => ({ name: JSON.stringify(organization), organization })))("refuse an ambiguous or unsafe filename for $name", ({ organization }) => {
  expect(e.Option.isNone(organizationPublicKeyFile({ homeDirectory, organization }))).toBe(true);
  expect(e.Option.isNone(validateOrganizationKeys([{ ...acme, organization }]))).toBe(true);
});

test("encode only canonical public material, ignoring comments and unrelated server fields", () => {
  const supplied = { ...acme, publicKey: publicKey + " user comment", unrelated: "not-for-disk" };
  expect(canonicalOrganizationPublicKey(supplied.publicKey)).toEqual(e.Option.some(publicKey));
  expect(validateOrganizationKeys([supplied])).toEqual(e.Option.some([acme]));
  expect(validateOrganizationKeys([])).toEqual(e.Option.some([]));
});

test.each([
  { name: "a private-key header", value: "-----BEGIN OPENSSH PRIVATE KEY-----" },
  { name: "a second key", value: publicKey + "\n" + publicKey },
  { name: "a control character in a comment", value: publicKey + " comment\r" },
  { name: "a different algorithm", value: publicKey.replace("ssh-ed25519", "ssh-rsa") },
  { name: "a forged length in the wire header", value: publicKey.replace("AAAAC3", "AAAAD3") },
  { name: "an arbitrary 51-byte blob", value: "ssh-ed25519 " + "A".repeat(68) },
  { name: "a truncated blob", value: publicKey.slice(0, -1) },
  { name: "a trailing wire field", value: publicKey + "AAAA" },
])("reject $name before saving anything", ({ value }) => {
  expect(e.Option.isNone(canonicalOrganizationPublicKey(value))).toBe(true);
  expect(e.Option.isNone(validateOrganizationKeys([{ ...acme, publicKey: value }]))).toBe(true);
});

test("no duplicate identity, name, shared key, or second spelling can win by directory order", () => {
  const other = { organization: "studio", organizationId: "stable_456", publicKey: publicKey.slice(0, -1) + "B" };
  expect(e.Option.isSome(validateOrganizationKeys([acme, other]))).toBe(true);
  for (const ambiguous of [
    { ...other, organization: "Acme" },
    { ...other, organization: "acme" },
    { ...other, organizationId: "stable_123" },
    { ...other, organizationId: "../acme" },
    { ...other, organizationId: "" },
    { ...other, publicKey: acme.publicKey + " other" },
  ]) {
    expect(e.Option.isNone(validateOrganizationKeys([acme, ambiguous]))).toBe(true);
    expect(e.Option.isNone(validateOrganizationKeys([ambiguous, acme]))).toBe(true);
  }
});
