import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";

/**
 * `jive-ssh` and `jive-ssh-sign` with `JIVE_SSH_ORGANIZATION`, from their entrypoints: which key they name, what they ask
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
  writeFileSync(path.join(programs, program), '#!/bin/sh\necho "$SSH_AUTH_SOCK"\nfor argument in "$@"; do echo "$argument"; done\nexit 7\n', { mode: 0o755 });

const SIGNED_IN = '{"_tag":"SignedIn","username":"ada","expiresAt":"2100-01-01T00:00:00.000Z","confirmedByServer":true}';
const orgKeyFile = path.join(paths.organizationPublicKeyDirectory, "acme.pub");
const ORGANIZATION_KEY = `{"_tag":"OrganizationSshPublicKey","organization":"acme","publicKey":"ssh-ed25519 AAAA jive.sh","publicKeyFile":"${orgKeyFile}"}`;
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

async function run(entrypoint: "jive-ssh" | "jive-ssh-sign", environment: Readonly<Record<string, string>>, ...args: ReadonlyArray<string>) {
  const inherited = currentEnvironment();
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "entrypoints", `${entrypoint}.ts`), ...args], {
    env: {
      ...inherited,
      PATH: [programs, ...e.Option.toArray(e.Record.get(inherited, "PATH"))].join(path.delimiter),
      HOME: home,
      SSH_AUTH_SOCK: "another-agent",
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
  "-o",
  `IdentityAgent=${paths.agentSocket}`,
  "-o",
  `IdentityFile=${keyFile}`,
  "-o",
  "IdentitiesOnly=yes",
  ...args,
];

for (const environment of [{}, { JIVE_SSH_ORGANIZATION: "" }, { JIVE_SSH_ORGANIZATION: "  " }]) {
  test(`with ${JSON.stringify(environment)}, both use the account's key and ask about no organization`, async () => {
    expect(await run("jive-ssh", environment, "host")).toEqual({
      exitCode: 7,
      stdout: ssh(paths.accountPublicKeyFile, "host"),
      stderr: "",
      asked: [SESSION_ASKED],
    });
    daemon.asked = [];
    expect(await run("jive-ssh-sign", environment, "-Y", "sign", "f")).toEqual({
      exitCode: 7,
      stdout: [paths.agentSocket, "-Y", "sign", "f"],
      stderr: "",
      asked: [SESSION_ASKED],
    });
  });
}

test("with an organization named, both have its key fetched first, and ssh is given its file", async () => {
  const environment = { JIVE_SSH_ORGANIZATION: " acme " };
  expect(await run("jive-ssh", environment, "host")).toEqual({ exitCode: 7, stdout: ssh(orgKeyFile, "host"), stderr: "", asked: [SESSION_ASKED, KEY_ASKED] });
  daemon.asked = [];
  expect(await run("jive-ssh-sign", environment, "-Y", "sign", "f")).toEqual({
    exitCode: 7,
    stdout: [paths.agentSocket, "-Y", "sign", "f"],
    stderr: "",
    asked: [SESSION_ASKED, KEY_ASKED],
  });
});

test("-G names the organization's key file and asks nobody", async () => {
  expect(await run("jive-ssh", { JIVE_SSH_ORGANIZATION: "acme" }, "-G", "host")).toEqual({
    exitCode: 7,
    stdout: ssh(orgKeyFile, "-G", "host"),
    stderr: "",
    asked: [],
  });
});

test("-i is refused naming the organization's key", async () => {
  const { exitCode, stdout, stderr } = await run("jive-ssh", { JIVE_SSH_ORGANIZATION: "acme" }, "-i", "key", "host");
  expect({ exitCode, stdout }).toEqual({ exitCode: 255, stdout: [""] });
  expect(stderr).toStartWith(
    "jive-ssh: -i is not accepted. jive-ssh always logs in with organization acme's Jive SSH key, ~/.jive/ssh/orgs/acme.pub, signed in as ada. To log in with another key, use plain ssh -i key.",
  );
});

test.each(["../account", "Acme", "-acme", "a b"])("a name no organization can have is refused: %j", async (name) => {
  const message = `JIVE_SSH_ORGANIZATION (${name}) is not a valid organization name\n`;
  expect(await run("jive-ssh", { JIVE_SSH_ORGANIZATION: name }, "host")).toEqual(refused(`jive-ssh: ${message}`));
  expect(await run("jive-ssh-sign", { JIVE_SSH_ORGANIZATION: name }, "-Y", "sign", "f")).toEqual(refused(`jive-ssh-sign: ${message}`, SESSION_ASKED));
});

test("an organization whose key the daemon won't fetch is refused with why", async () => {
  const environment = { JIVE_SSH_ORGANIZATION: "acme" };
  daemon.organizationKey = '{"_tag":"Refused","reason":"organization acme has no SSH key initialized yet"}';
  expect(await run("jive-ssh", environment, "host")).toEqual(refused("jive-ssh: organization acme has no SSH key initialized yet\n", SESSION_ASKED, KEY_ASKED));
  Object.assign(daemon, { asked: [], organizationKey: SIGNED_IN });
  expect(await run("jive-ssh-sign", environment, "-Y", "sign", "f")).toEqual(
    refused(
      "jive-ssh-sign: jive's daemon did not answer (it answered GetOrganizationSshPublicKey with SignedIn); run `jive daemons` to find its log\n",
      SESSION_ASKED,
      KEY_ASKED,
    ),
  );
});

test("while a sign-in waits for the person, both refuse", async () => {
  daemon.session = '{"_tag":"SigningIn","loginUrl":"https://jive.sh/login?request=r1","expiresAt":"2100-01-01T00:00:00.000Z"}';
  expect(await run("jive-ssh", {}, "host")).toEqual(refused("jive-ssh: not signed in to Jive; run `jive login`\n", SESSION_ASKED));
  daemon.asked = [];
  expect(await run("jive-ssh-sign", {}, "-Y", "sign", "f")).toEqual(refused("jive-ssh-sign: not signed in to Jive; run `jive login`\n", SESSION_ASKED));
});

test("signed out, both refuse, and jive-ssh-sign still verifies", async () => {
  daemon.session = '{"_tag":"SignedOut"}';
  const notSignedIn = "not signed in to Jive; run `jive login`\n";
  expect(await run("jive-ssh", {}, "host")).toEqual(refused(`jive-ssh: ${notSignedIn}`, SESSION_ASKED));
  daemon.asked = [];
  // ssh-keygen takes the last -Y it is given.
  expect(await run("jive-ssh-sign", {}, "-Y", "verify", "-Y", "sign", "f")).toEqual(refused(`jive-ssh-sign: ${notSignedIn}`, SESSION_ASKED));
  daemon.asked = [];
  expect(await run("jive-ssh-sign", {}, "-Y", "sign", "-Y", "verify", "f")).toEqual({
    exitCode: 7,
    stdout: [paths.agentSocket, "-Y", "sign", "-Y", "verify", "f"],
    stderr: "",
    asked: [],
  });
});
