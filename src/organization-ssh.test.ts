import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";

/**
 * `jive org <organization> ssh` and `jive-ssh-sign`, from their entrypoints: which key they name, what they ask
 * the daemon, and when they refuse before anything signs. ssh and ssh-keygen are scripts that print what they were given, and the daemon
 * is a socket that answers each request with a line of the test's.
 */

// Each test starts programs, which takes long on a busy machine.
setDefaultTimeout(30_000);

// Short: the daemon's socket path must stay under macOS's 104-byte limit.
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jo-")));
const paths = jiveHomePaths(home);
const programs = path.join(home, "bin");
for (const directory of [path.dirname(paths.daemonSocket), programs]) mkdirSync(directory, { recursive: true });
for (const program of ["ssh", "ssh-keygen"])
  writeFileSync(
    path.join(programs, program),
    '#!/bin/sh\nprintf \'%s\\n\' "$SSH_AUTH_SOCK"\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done\nexit 7\n',
    { mode: 0o755 },
  );

const SIGNED_IN = '{"_tag":"SignedIn","username":"ada","expiresAt":"2100-01-01T00:00:00.000Z","confirmedByServer":true}';
const orgKeyFile = path.join(paths.organizationPublicKeyDirectory, "acme.pub");
const keyResponse = (organization: string, publicKeyFile: string) =>
  JSON.stringify({ _tag: "OrganizationSshPublicKey", organization, publicKey: "ssh-ed25519 AAAA jive.sh", publicKeyFile });
const ORGANIZATION_KEY = keyResponse("acme", orgKeyFile);
const daemon = { session: SIGNED_IN, organizationKey: ORGANIZATION_KEY, asked: e.Array.empty<string>() };
const decodeRequest = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Struct({ request: e.Schema.Record(e.Schema.String, e.Schema.Unknown) })));
const listener = Bun.listen({
  unix: paths.daemonSocket,
  socket: {
    data(socket, chunk) {
      const { request } = decodeRequest(chunk.toString());
      daemon.asked.push(JSON.stringify(request));
      socket.write(`{"requestId":"1","response":${request["_tag"] === "GetSession" ? daemon.session : daemon.organizationKey}}\n`);
    },
  },
});
afterAll(() => {
  listener.stop(true);
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  Object.assign(daemon, { session: SIGNED_IN, organizationKey: ORGANIZATION_KEY, asked: [] });
});

const SESSION_ASKED = '{"_tag":"GetSession"}';
const KEY_ASKED = '{"_tag":"GetOrganizationSshPublicKey","organization":"acme"}';

async function run(entrypoint: "jive" | "jive-ssh-sign", environment: Readonly<Record<string, string>>, ...args: ReadonlyArray<string>) {
  const inherited = currentEnvironment();
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "entrypoints", `${entrypoint}.ts`), ...args], {
    env: {
      ...inherited,
      PATH: [programs, ...e.Option.toArray(e.Record.get(inherited, "PATH"))].join(path.delimiter),
      HOME: home,
      SSH_AUTH_SOCK: "another-agent",
      JIVE_SSH_ORGANIZATION: "",
      ...environment,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout: stdout.trimEnd().split("\n"), stderr, asked: daemon.asked };
}
const refused = (stderr: string, ...asked: ReadonlyArray<string>) => ({ exitCode: 255, stdout: [""], stderr, asked: [...asked] });
/** What ssh is given, its own agent left as it was: jive's options, then the caller's. */
const ssh = (keyFile: string, ...args: ReadonlyArray<string>) => [
  "another-agent",
  "-F",
  "none",
  "-o",
  `IdentityAgent=${paths.agentSocket}`,
  "-o",
  `IdentityFile=${keyFile}`,
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "PKCS11Provider=none",
  "-o",
  "SecurityKeyProvider=none",
  ...args,
];

const acmeSsh = ["org", "acme", "ssh"];

test.each([
  { flag: "-i", args: ["host", "-i", orgKeyFile, "true"] },
  { flag: "-F", args: ["-F", "/dev/null", "host"] },
  { flag: "-F", args: ["host", "-F", "/tmp/ssh_config", "true"] },
  { flag: "-F", args: ["-G", "-F/dev/null", "host"] },
  { flag: "-o IdentityFile", args: ["-o", `identityfile=${orgKeyFile}`, "host"] },
  { flag: "-o IdentityAgent", args: ["host", "-o", `  iDentityAgent = ${paths.agentSocket}`, "true"] },
  { flag: "-o IdentitiesOnly", args: ["-o", "IDENTITIESONLY yes", "host"] },
  { flag: "-o IdentityAgent", args: ["-G", "-oIdentityAgent=none", "host"] },
  { flag: "-o IdentitiesOnly", args: ["-G", "host", "-oidentitiesonly=no"] },
  { flag: "-o CertificateFile", args: ["-o", "CertificateFile=/tmp/cert.pub", "host"] },
  { flag: "-o CertificateFile", args: ["host", "-o", "certificatefile /tmp/cert.pub", "true"] },
  { flag: "-o PKCS11Provider", args: ["-o", "PKCS11Provider=/usr/lib/pkcs11.so", "host"] },
  { flag: "-o PKCS11Provider", args: ["-G", "-opkcs11provider=internal", "host"] },
  { flag: "-o SecurityKeyProvider", args: ["-o", "SecurityKeyProvider=internal", "host"] },
  { flag: "-o SecurityKeyProvider", args: ["host", "-o", "  securityKeyProvider = /tmp/sk.so", "true"] },
])("jive org acme ssh refuses $args before contacting the daemon or running ssh", async ({ flag, args }) => {
  const message = `jive org acme ssh: Remove ${flag}. Jive selects the SSH identity for your organization\n`;
  expect(await run("jive", {}, ...acmeSsh, ...args)).toEqual(refused(message));
});

test("jive org acme ssh passes identity options and CLI flags in the remote command through unchanged", async () => {
  const args = [
    "host",
    "ssh",
    "-i",
    "key",
    "-F",
    "other-config",
    "-o",
    "IdentityFile=other",
    "-oIdentityAgent=none",
    "-oIdentitiesOnly=no",
    "-oCertificateFile=cert",
    "-oPKCS11Provider=foo",
    "-oSecurityKeyProvider=bar",
    "second-host",
    "--help",
  ];
  expect(await run("jive", {}, ...acmeSsh, ...args)).toEqual({
    exitCode: 7,
    stdout: ssh(orgKeyFile, ...args),
    stderr: "",
    asked: [SESSION_ASKED, KEY_ASKED],
  });
});

test("Git selects a different organization by passing its managed signing key", async () => {
  const keyFile = path.join(paths.organizationPublicKeyDirectory, "design-studio.pub");
  daemon.organizationKey = keyResponse("design-studio", keyFile);
  const args = ["-Y", "sign", "-n", "git", "-f", keyFile, "commit"];
  expect(await run("jive-ssh-sign", {}, ...args)).toEqual({
    exitCode: 7,
    stdout: [paths.agentSocket, ...args],
    stderr: "",
    asked: [SESSION_ASKED, '{"_tag":"GetOrganizationSshPublicKey","organization":"design-studio"}'],
  });
});

test.each([
  { args: [] },
  { args: ["commit", "-f", orgKeyFile] },
  { args: ["-f", path.join(path.dirname(paths.organizationPublicKeyDirectory), "account.pub")] },
  { args: ["-f", `${paths.organizationPublicKeyDirectory}/../acme.pub`] },
  { args: ["-f", path.join(paths.organizationPublicKeyDirectory, "Acme.pub")] },
  { args: ["-f", "acme.pub"] },
  { args: ["-f", orgKeyFile, "-f", orgKeyFile] },
  { args: ["-f"] },
])("a missing, unmanaged or ambiguous signing key is refused even with an organization in the environment: $args", async ({ args }) => {
  expect(await run("jive-ssh-sign", { JIVE_SSH_ORGANIZATION: "acme" }, "-Y", "sign", ...args)).toEqual(
    refused("jive-ssh-sign: Use one -f with the public key at ~/.jive/ssh/orgs/<organization>.pub\n"),
  );
});

test("an unexpected key file from the daemon cannot redirect signing", async () => {
  daemon.organizationKey = keyResponse("acme", "/tmp/other.pub");
  expect(await run("jive-ssh-sign", {}, "-Y", "sign", "-f", orgKeyFile)).toEqual(
    refused("jive-ssh-sign: The daemon returned an unexpected SSH key for acme. Run `jive daemons` to check its log\n", SESSION_ASKED, KEY_ASKED),
  );
});

test.each([{ value: "other" }, { value: "../invalid" }])("SSH and signing both ignore JIVE_SSH_ORGANIZATION=$value", async ({ value }) => {
  const environment = { JIVE_SSH_ORGANIZATION: value };
  expect(await run("jive", environment, ...acmeSsh, "host")).toEqual({
    exitCode: 7,
    stdout: ssh(orgKeyFile, "host"),
    stderr: "",
    asked: [SESSION_ASKED, KEY_ASKED],
  });
  daemon.asked = [];
  const args = ["-Y", "sign", `-f${orgKeyFile}`, "commit"];
  expect(await run("jive-ssh-sign", environment, ...args)).toEqual({
    exitCode: 7,
    stdout: [paths.agentSocket, ...args],
    stderr: "",
    asked: [SESSION_ASKED, KEY_ASKED],
  });
});

test("Git's -G probe names the requested organization's key file without contacting the daemon", async () => {
  expect(await run("jive", { JIVE_SSH_ORGANIZATION: "acme" }, "org", "studio", "ssh", "-G", "host")).toEqual({
    exitCode: 7,
    stdout: ssh(path.join(paths.organizationPublicKeyDirectory, "studio.pub"), "-G", "host"),
    stderr: "",
    asked: [],
  });
});

test("the CLI rejects a flag in place of an organization before reaching ssh", async () => {
  const result = await run("jive", { JIVE_SSH_ORGANIZATION: "acme" }, "org", "-acme", "ssh", "host");
  expect(result.exitCode).toBe(2);
  expect(result.asked).toEqual([]);
  expect(result.stdout).toEqual([""]);
});

const invalidNames = [{ name: "../account" }, { name: "Acme" }, { name: "a b" }, { name: "" }];
test.each(invalidNames)("SSH refuses an invalid organization: $name", async ({ name }) => {
  expect(await run("jive", { JIVE_SSH_ORGANIZATION: "acme" }, "org", name, "ssh", "host")).toEqual(
    refused(`jive org ${name} ssh: Invalid organization name. Use lowercase letters, numbers and hyphens\n`),
  );
});

test("an organization whose key the daemon won't fetch is refused with why", async () => {
  daemon.organizationKey = '{"_tag":"Refused","reason":"organization acme has no SSH key initialized yet"}';
  const message = "jive org acme ssh: organization acme has no SSH key initialized yet\n";
  expect(await run("jive", {}, ...acmeSsh, "host")).toEqual(refused(message, SESSION_ASKED, KEY_ASKED));
  Object.assign(daemon, { asked: [], organizationKey: SIGNED_IN });
  expect(await run("jive-ssh-sign", {}, "-Y", "sign", "-f", orgKeyFile, "commit")).toEqual(
    refused(
      "jive-ssh-sign: jive's daemon did not answer (it answered GetOrganizationSshPublicKey with SignedIn); run `jive daemons` to find its log\n",
      SESSION_ASKED,
      KEY_ASKED,
    ),
  );
});

test("while a sign-in waits for the person, both refuse", async () => {
  daemon.session = '{"_tag":"SigningIn","loginUrl":"https://jive.sh/login?request=r1","expiresAt":"2100-01-01T00:00:00.000Z"}';
  expect(await run("jive", {}, ...acmeSsh, "host")).toEqual(refused("jive org acme ssh: not signed in to Jive; run `jive user login`\n", SESSION_ASKED));
  daemon.asked = [];
  expect(await run("jive-ssh-sign", {}, "-Y", "sign", "-f", orgKeyFile, "commit")).toEqual(
    refused("jive-ssh-sign: not signed in to Jive; run `jive user login`\n", SESSION_ASKED),
  );
});

test("signed out, both refuse, and jive-ssh-sign still verifies", async () => {
  daemon.session = '{"_tag":"SignedOut"}';
  const notSignedIn = "not signed in to Jive; run `jive user login`\n";
  expect(await run("jive", {}, ...acmeSsh, "host")).toEqual(refused(`jive org acme ssh: ${notSignedIn}`, SESSION_ASKED));
  daemon.asked = [];
  // ssh-keygen takes the last -Y it is given.
  const signing = await run("jive-ssh-sign", {}, "-Y", "verify", "-Y", "sign", "-f", orgKeyFile, "commit");
  expect(signing).toEqual(refused(`jive-ssh-sign: ${notSignedIn}`, SESSION_ASKED));
  daemon.asked = [];
  expect(await run("jive-ssh-sign", {}, "-Y", "sign", "-Y", "verify", "f")).toEqual({
    exitCode: 7,
    stdout: [paths.agentSocket, "-Y", "sign", "-Y", "verify", "f"],
    stderr: "",
    asked: [],
  });
});
