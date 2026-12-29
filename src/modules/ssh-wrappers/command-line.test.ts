import { expect, test } from "bun:test";
import * as e from "effect";
import { sshConfigOption, sshKeygenOptions, sshOptions } from "./command-line";

/** What the wrappers take for an option must be what ssh and ssh-keygen take for one: they refuse and warn by it. */

const has = (letter: string, ...values: ReadonlyArray<string>) => ({ letter, maybeValue: e.Array.head(values) });

test.each([
  { args: ["host"], options: [] },
  { args: [], options: [] },
  { args: ["-i", "key", "host"], options: [has("i", "key")] },
  { args: ["-ikey", "host"], options: [has("i", "key")] },
  { args: ["-F", "config", "host"], options: [has("F", "config")] },
  { args: ["-Fconfig", "host"], options: [has("F", "config")] },
  { args: ["-vAi", "key", "host"], options: [has("v"), has("A"), has("i", "key")] },
  { args: ["-o", "SendEnv=X", "git@github.com", "git-upload-pack 'a/b'"], options: [has("o", "SendEnv=X")] },
  { args: ["host", "-i", "key", "ls"], options: [has("i", "key")] },
  { args: ["host", "-F", "config", "ls"], options: [has("F", "config")] },
  { args: ["host", "ls", "-i", "file"], options: [] },
  { args: ["host", "ls", "-F", "file"], options: [] },
  { args: ["--", "host", "-i", "key"], options: [] },
  { args: ["-p", "22", "--", "host", "-i", "key"], options: [has("p", "22")] },
  { args: ["-p", "-i", "host"], options: [has("p", "-i")] },
  { args: ["-G", "host"], options: [has("G")] },
  { args: ["-i"], options: [has("i")] },
])("ssh's options in $args", ({ args, options }) => {
  expect(sshOptions(args)).toEqual(options);
});

test.each([
  { args: ["-Y", "sign", "-n", "git", "-f", "key.pub", "file"], options: [has("Y", "sign"), has("n", "git"), has("f", "key.pub")] },
  { args: ["-Ysign", "file", "-Y", "verify"], options: [has("Y", "sign")] },
  { args: ["-Y", "verify", "-Y", "sign"], options: [has("Y", "verify"), has("Y", "sign")] },
  { args: ["-lf", "key"], options: [has("l"), has("f", "key")] },
])("ssh-keygen's options in $args", ({ args, options }) => {
  expect(sshKeygenOptions(args)).toEqual(options);
});

test.each([
  { value: "IdentityFile=/a b", keyword: "IdentityFile", argument: "/a b" },
  { value: "  IdentityFile  =  /a  ", keyword: "IdentityFile", argument: "/a" },
  { value: "IdentityFile /a", keyword: "IdentityFile", argument: "/a" },
  { value: "IdentityFile\t/a=b", keyword: "IdentityFile", argument: "/a=b" },
  { value: "PKCS11Provider=/usr/lib/pkcs11.so", keyword: "PKCS11Provider", argument: "/usr/lib/pkcs11.so" },
  { value: "PKCS11Provider /usr/lib/pkcs11.so", keyword: "PKCS11Provider", argument: "/usr/lib/pkcs11.so" },
  { value: "SecurityKeyProvider=internal", keyword: "SecurityKeyProvider", argument: "internal" },
  { value: "CertificateFile=/tmp/cert.pub", keyword: "CertificateFile", argument: "/tmp/cert.pub" },
  { value: "ForwardAgent=", keyword: "ForwardAgent", argument: "" },
  { value: "ForwardAgent", keyword: "ForwardAgent", argument: "" },
  { value: " 4 = x ", keyword: "4 = x", argument: "" },
  { value: "", keyword: "", argument: "" },
])("the setting in -o $value", ({ value, keyword, argument }) => {
  expect(sshConfigOption(value)).toEqual({ keyword, argument });
});
