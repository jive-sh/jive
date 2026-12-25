import { afterAll, beforeAll, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { platformWithHome } from "@/test-platform";
import { AccountKeyImpl } from "@/modules/account-key/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, SignInClaim, type OpenedSignInRequest, type Session } from "@/modules/jive-server/interface";
import { SessionImpl } from "@/modules/session/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { modules } from "@/modules";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { SigningAgentImpl } from "./impl";
import { serveSigningAgent } from "./socket-server";
import { sshString } from "./protocol";

/**
 * The signing agent end to end, with the real ssh-keygen and ssh-add as its clients: a fake server stands in for
 * `@jive-sh/server` and signs with a key made here, the way the server signs with the account's sealed key. HOME is a
 * scratch directory, so the session file, public key and socket are the test's own.
 */

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jive-agent-")));
const paths = jiveHomePaths(scratch);

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublicKey = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
const encoder = new TextEncoder();
const keyBlob = new Uint8Array([...sshString(encoder.encode("ssh-ed25519")), ...sshString(rawPublicKey)]);
const publicKeyLine = `ssh-ed25519 ${Buffer.from(keyBlob).toString("base64")} tester@jive.sh`;

const orgPair = generateKeyPairSync("ed25519");
const orgRawPublicKey = Buffer.from(orgPair.publicKey.export({ format: "jwk" }).x!, "base64url");
const orgKeyBlob = new Uint8Array([...sshString(encoder.encode("ssh-ed25519")), ...sshString(orgRawPublicKey)]);
const orgPublicKeyLine = `ssh-ed25519 ${Buffer.from(orgKeyBlob).toString("base64")} jive.sh`;

/** What the fake server saw, so tests can say which session signed and how sign-in went. */
const server = {
  liveTokens: new Set<string>(),
  signedWith: [] as Array<string>,
  signedForOrganization: [] as Array<{ readonly organization: string; readonly sessionToken: string }>,
  promptsShown: 0,
  pipelineIdTokens: [] as Array<string>,
  previousSessionTokens: [] as Array<string | undefined>,
  idTokenAudiences: [] as Array<string>,
  /** Whether the server answers at all, or the network fails as it does offline. */
  reachable: true,
  /** How many times `accounts:me` was asked whether a session still holds. */
  accountChecks: 0,
};

const request: OpenedSignInRequest = {
  requestId: "request-1",
  claimSecret: "claim-secret",
  loginUrl: "https://jive.sh/login?request=request-1",
  approvalDevices: 0,
  expiresAt: Date.now() + 60_000,
};

let claims = 0;
const fakeServer = JiveServerImpl.mockLayer({
  *openMachineSignInRequest({ previousSession }: { previousSession: e.Option.Option<Session> }) {
    server.promptsShown += 1;
    server.previousSessionTokens.push(e.Option.getOrUndefined(e.Option.map(previousSession, (session) => session.sessionToken)));
    return request;
  },
  *claimSignInRequest() {
    claims += 1;
    const sessionToken = `jive_session_${claims}`;
    server.liveTokens.add(sessionToken);
    return SignInClaim.Approved({ session: { sessionToken, expiresAt: Date.now() + 3_600_000 } });
  },
  *accountOf(session: Session) {
    server.accountChecks += 1;
    return server.liveTokens.has(session.sessionToken) ? e.Option.some({ username: "tester", sessionExpiresAt: Date.now() + 86_400_000 }) : e.Option.none();
  },
  *signInPipeline(idToken: string) {
    server.pipelineIdTokens.push(idToken);
    server.liveTokens.add("jive_pipeline_session");
    return { sessionToken: "jive_pipeline_session", expiresAt: Date.now() + 3_600_000 };
  },
  *sshPublicKey() { return publicKeyLine; },
  *signWithSshKey(session: Session, data: Uint8Array) {
    if (!server.reachable) return yield* new JiveServerUnreachable({ call: "ssh:sign", url: "https://api.jive.example", transportFailure: "TransportError" });
    if (!server.liveTokens.has(session.sessionToken)) {
      return yield* new JiveServerRefused({ call: "ssh:sign", reason: "The session token opens no live session." });
    }
    server.signedWith.push(session.sessionToken);
    const signature = sign(null, data, privateKey);
    return new Uint8Array([...sshString(encoder.encode("ssh-ed25519")), ...sshString(signature)]);
  },
  *organizationSshPublicKey({ organization }: { readonly organization: string }) {
    return organization === "acme" ? e.Option.some(orgPublicKeyLine) : e.Option.none();
  },
  *signWithOrganizationSshKey({ session, organization, data }: { readonly session: Session; readonly organization: string; readonly data: Uint8Array }) {
    if (!server.reachable) return yield* new JiveServerUnreachable({ call: "keys:signWithSshKey", url: "https://acme.convex.example", transportFailure: "TransportError" });
    if (!server.liveTokens.has(session.sessionToken)) {
      return yield* new JiveServerRefused({ call: "keys:signWithSshKey", reason: "The session token opens no live session." });
    }
    if (organization !== "acme") {
      return yield* new JiveServerRefused({ call: "keys:signWithSshKey", reason: `Unknown organization ${organization}` });
    }
    server.signedForOrganization.push({ organization, sessionToken: session.sessionToken });
    const signature = sign(null, data, orgPair.privateKey);
    return new Uint8Array([...sshString(encoder.encode("ssh-ed25519")), ...sshString(signature)]);
  },
});

const fakeJobIdentity = GitHubActionsIdentityImpl.mockLayer({
  *idToken(audience: string) {
    server.idTokenAudiences.push(audience);
    return "github-id-token";
  },
});


const agentLayer = e.pipe(
  SigningAgentImpl.Layer,
  e.Layer.provideMerge(AccountKeyImpl.Layer),
  e.Layer.provideMerge(MachineSignInImpl.Layer),
  e.Layer.provideMerge(MachineIdentityImpl.Layer),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(fakeJobIdentity),
  e.Layer.provideMerge(fakeServer),
  // Bun reads HOME once at startup, so the scratch home reaches the modules through the platform they ask.
  e.Layer.provideMerge(platformWithHome(scratch)),
  e.Layer.provideMerge(BunServices.layer),
);

let closeAgent: () => Promise<void>;

beforeAll(async () => {
  mkdirSync(path.dirname(paths.accountPublicKeyFile), { recursive: true });
  writeFileSync(paths.accountPublicKeyFile, `${publicKeyLine}\n`);
  const scope = await e.Effect.runPromise(e.Scope.make());
  await e.Effect.runPromise(e.pipe(serveSigningAgent(paths.agentSocket), e.Scope.provide(scope), e.Effect.provide(agentLayer)));
  closeAgent = () => e.Effect.runPromise(e.Scope.close(scope, e.Exit.void));
});

afterAll(async () => {
  await closeAgent();
  rmSync(scratch, { recursive: true, force: true });
});

async function run(command: ReadonlyArray<string>, stdin?: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  // Async: the agent answering ssh-keygen runs on this process's event loop.
  const child = Bun.spawn([...command], {
    cwd: scratch,
    env: { ...process.env, SSH_AUTH_SOCK: paths.agentSocket },
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
}

/** Signs a file the way git signs a commit (`gpg.ssh.program -Y sign -n git -f <user.signingKey>`), then verifies it. */
async function signAndVerify(): Promise<void> {
  const message = path.join(scratch, "commit.txt");
  writeFileSync(message, `tree ${Math.random()}\n`);
  rmSync(`${message}.sig`, { force: true });
  const signed = await run(["ssh-keygen", "-Y", "sign", "-n", "git", "-f", paths.accountPublicKeyFile, message]);
  expect(signed.stderr).not.toContain("agent refused");
  expect(signed.exitCode).toBe(0);
  const allowedSigners = path.join(scratch, "allowed_signers");
  writeFileSync(allowedSigners, `tester@jive.sh ${publicKeyLine}\n`);
  const verified = await run(
    ["ssh-keygen", "-Y", "verify", "-f", allowedSigners, "-I", "tester@jive.sh", "-n", "git", "-s", `${message}.sig`],
    readFileSync(message, "utf8"),
  );
  expect(verified.stdout).toContain('Good "git" signature for tester@jive.sh');
}

test("the socket is the owner's only", () => {
  expect(existsSync(paths.agentSocket)).toBe(true);
  expect(statSync(paths.agentSocket).mode & 0o777).toBe(0o600);
});

test("lists the account's public key and nothing else", async () => {
  const listed = await run(["ssh-add", "-L"]);
  expect(listed.stdout.trim()).toBe(publicKeyLine);
});

/** Signs a file the way git signs a commit, expecting the agent to refuse; returns ssh-keygen's stderr. */
async function signRefused(): Promise<string> {
  const message = path.join(scratch, "refused.txt");
  writeFileSync(message, "refused\n");
  rmSync(`${message}.sig`, { force: true });
  const signed = await run(["ssh-keygen", "-Y", "sign", "-n", "git", "-f", paths.accountPublicKeyFile, message]);
  expect(signed.exitCode).not.toBe(0);
  return signed.stderr;
}

const storeSession = (sessionToken: string) =>
  writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken, expiresAt: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });

test("with no session, a sign request is refused without opening a sign-in or asking the server", async () => {
  expect(await signRefused()).toContain("agent refused operation");
  expect(server.promptsShown).toBe(0);
  expect(server.signedWith).toEqual([]);
  expect(existsSync(paths.sessionFile)).toBe(false);
});

test("a stored session signs without asking the person", async () => {
  server.liveTokens.add("jive_session_1");
  storeSession("jive_session_1");
  await signAndVerify();
  await signAndVerify();
  expect(server.promptsShown).toBe(0);
  expect(server.signedWith).toEqual(["jive_session_1", "jive_session_1"]);
});

test("a session the server has ended (unused for a day, or revoked) is dropped, and the sign request is refused without a sign-in", async () => {
  server.liveTokens.clear();
  expect(await signRefused()).toContain("agent refused operation");
  expect(server.promptsShown).toBe(0);
  expect(JSON.parse(readFileSync(paths.sessionFile, "utf8"))).toMatchObject({ sessionToken: "jive_session_1", endedByServer: true });
});

test("an unreachable server refuses the sign request at once, without asking it again whether the session holds", async () => {
  server.liveTokens.add("jive_session_2");
  storeSession("jive_session_2");
  const checks = server.accountChecks;
  server.reachable = false;
  try {
    expect(await signRefused()).toContain("agent refused operation");
  } finally {
    server.reachable = true;
  }
  expect(server.accountChecks).toBe(checks);
  expect(JSON.parse(readFileSync(paths.sessionFile, "utf8")).endedByServer).toBeUndefined();
});

// The Jive key beyond git and GitHub, as the README's "Using your Jive key for other SSH" shows it: jive writes nothing
// to ~/.ssh, so the person points ssh or ssh-keygen at the agent's socket and the public key themselves.

test("signs anything else with ssh-keygen -Y sign, under a namespace other than git", async () => {
  const document = path.join(scratch, "release.tar");
  writeFileSync(document, "any bytes\n");
  const signed = await run(["ssh-keygen", "-Y", "sign", "-n", "file", "-f", paths.accountPublicKeyFile, document]);
  expect(signed.exitCode).toBe(0);
  const allowedSigners = path.join(scratch, "allowed_signers_file");
  writeFileSync(allowedSigners, `tester@jive.sh ${publicKeyLine}\n`);
  const verified = await run(
    ["ssh-keygen", "-Y", "verify", "-f", allowedSigners, "-I", "tester@jive.sh", "-n", "file", "-s", `${document}.sig`],
    readFileSync(document, "utf8"),
  );
  expect(verified.stdout).toContain('Good "file" signature for tester@jive.sh');
});

test("logs in to an SSH server that is not GitHub, with the key in its authorized_keys", async () => {
  // An sshd on this machine, running as the person running the test, accepting only the account key.
  const sshdDir = path.join(scratch, "sshd");
  mkdirSync(sshdDir);
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = listener;
  listener.stop(true);
  const hostKey = path.join(sshdDir, "host_key");
  expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", hostKey]).exitCode).toBe(0);
  writeFileSync(path.join(sshdDir, "authorized_keys"), `${publicKeyLine}\n`);
  writeFileSync(path.join(sshdDir, "sshd_config"), [
    `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`,
    `AuthorizedKeysFile ${path.join(sshdDir, "authorized_keys")}`, `PidFile ${path.join(sshdDir, "sshd.pid")}`,
    "StrictModes no", "UsePAM no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitUserRC no", "",
  ].join("\n"));
  const sshdLog = path.join(sshdDir, "sshd.log");
  expect(Bun.spawnSync(["/usr/sbin/sshd", "-f", path.join(sshdDir, "sshd_config"), "-E", sshdLog]).exitCode).toBe(0);
  const sshdPidFile = path.join(sshdDir, "sshd.pid");
  // The pid file can exist before sshd has written its pid into it, so wait for the number, not only the file.
  const sshdPidOf = (): number => (existsSync(sshdPidFile) ? Number.parseInt(readFileSync(sshdPidFile, "utf8"), 10) : Number.NaN);
  for (let attempt = 0; attempt < 50 && !Number.isInteger(sshdPidOf()); attempt += 1) await Bun.sleep(100);
  const sshdPid = sshdPidOf();
  try {
    // The README's command, with absolute paths for the scratch home, and no ~/.ssh read on either side.
    const loggedIn = await run([
      "ssh", "-F", "/dev/null",
      "-o", `IdentityAgent=${paths.agentSocket}`, "-o", `IdentityFile=${paths.accountPublicKeyFile}`, "-o", "IdentitiesOnly=yes",
      "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
      "-p", String(port), `${userInfo().username}@127.0.0.1`, "echo signed-in-through-jive",
    ]);
    expect(loggedIn.stderr).not.toContain("Permission denied");
    expect(loggedIn.stdout.trim()).toBe("signed-in-through-jive");
    expect(readFileSync(sshdLog, "utf8")).toContain("Accepted publickey");
    expect(server.signedWith.at(-1)).toBe("jive_session_2");
  } finally {
    process.kill(sshdPid, "SIGTERM");
  }
}, 30_000);

test("refuses to sign for a key it does not hold", async () => {
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
  const otherBlob = new Uint8Array([...sshString(encoder.encode("ssh-ed25519")), ...sshString(Buffer.from(other, "base64url"))]);
  const otherPublicKeyFile = path.join(scratch, "other.pub");
  writeFileSync(otherPublicKeyFile, `ssh-ed25519 ${Buffer.from(otherBlob).toString("base64")} other\n`);
  const message = path.join(scratch, "other.txt");
  writeFileSync(message, "other\n");
  const signed = await run(["ssh-keygen", "-Y", "sign", "-n", "git", "-f", otherPublicKeyFile, message]);
  expect(signed.exitCode).not.toBe(0);
});

test("a CI/CD job signs in by exchanging its ID token for Jive's audience, and the pipeline session is stored", async () => {
  const session = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () { return yield* (yield* modules.session).signInAsPipeline(); }),
    e.Effect.provide(agentLayer),
  ));
  expect(server.idTokenAudiences).toEqual(["https://api.jive.sh"]);
  expect(server.pipelineIdTokens).toEqual(["github-id-token"]);
  expect(session.sessionToken).toBe("jive_pipeline_session");
  expect(JSON.parse(readFileSync(paths.sessionFile, "utf8")).sessionToken).toBe("jive_pipeline_session");
  expect(server.promptsShown).toBe(0);
});

test("the stored session is a CI/CD job's only when the job signed in, never when a person's was stored", async () => {
  const currentPipeline = () => e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () { return yield* (yield* modules.session).currentPipeline(); }),
    e.Effect.provide(agentLayer),
  ));
  expect(e.Option.map(await currentPipeline(), ({ sessionToken }) => sessionToken)).toEqual(e.Option.some("jive_pipeline_session"));
  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () { return yield* (yield* modules.session).adopt({ sessionToken: "jive_persons_session", expiresAt: Date.now() + 1000 }); }),
    e.Effect.provide(agentLayer),
  ));
  expect(await currentPipeline()).toEqual(e.Option.none());
});

// Each use extends a session on the server, so a saved end in the past proves nothing: only the server's refusal ends it.

test("a stored session past its saved end still signs, without asking the person, while the server honours it", async () => {
  server.liveTokens.add("jive_session_used_daily");
  writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_session_used_daily", expiresAt: Date.now() - 1000 })}\n`);
  const prompts = server.promptsShown;
  await signAndVerify();
  expect(server.promptsShown).toBe(prompts);
  expect(server.signedWith.at(-1)).toBe("jive_session_used_daily");
});

test("a sign-in after the server ended the stored session names that session, so the server can ask the account's phones", async () => {
  writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_ended_session", expiresAt: Date.now() - 1000 })}\n`);
  expect(await signRefused()).toContain("agent refused operation");
  server.previousSessionTokens.length = 0;
  const session = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const machineSignIn = yield* modules.machineSignIn;
      yield* machineSignIn.startOrJoin({ executableNames: ["jive"] });
      return yield* machineSignIn.awaitEnd();
    }),
    e.Effect.provide(agentLayer),
  ));
  expect(server.previousSessionTokens).toEqual(["jive_ended_session"]);
  expect(JSON.parse(readFileSync(paths.sessionFile, "utf8")).sessionToken).toBe(session.sessionToken);
  await signAndVerify();
  expect(server.signedWith.at(-1)).toBe(session.sessionToken);
});

test("organization SSH keys coexist with the personal account key and route signatures to the org server", async () => {
  const cached = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.accountKey).ensureOrganization("acme");
    }),
    e.Effect.provide(agentLayer),
  ));
  expect(cached.publicKey).toBe(orgPublicKeyLine);
  expect(cached.publicKeyFile).toBe(path.join(paths.organizationPublicKeyDirectory, "acme.pub"));

  // Both personal and org keys are listed, personal first.
  const listed = await run(["ssh-add", "-L"]);
  expect(listed.stdout.trim().split("\n")).toEqual([publicKeyLine, orgPublicKeyLine]);

  // Signing with the org public key routes to keys:signWithSshKey on the org server and verifies.
  const message = path.join(scratch, "org-commit.txt");
  writeFileSync(message, "org signed payload\n");
  rmSync(`${message}.sig`, { force: true });
  const orgSigned = await run(["ssh-keygen", "-Y", "sign", "-n", "git", "-f", cached.publicKeyFile, message]);
  expect(orgSigned.exitCode).toBe(0);
  const allowedSigners = path.join(scratch, "org_allowed_signers");
  writeFileSync(allowedSigners, `acme@jive.sh ${orgPublicKeyLine}\n`);
  const verified = await run(
    ["ssh-keygen", "-Y", "verify", "-f", allowedSigners, "-I", "acme@jive.sh", "-n", "git", "-s", `${message}.sig`],
    readFileSync(message, "utf8"),
  );
  expect(verified.stdout).toContain('Good "git" signature for acme@jive.sh');
  expect(server.signedForOrganization.at(-1)?.organization).toBe("acme");

  // Personal account key signing still works unchanged alongside the cached org key.
  const personalCountBefore = server.signedWith.length;
  await signAndVerify();
  expect(server.signedWith.length).toBe(personalCountBefore + 1);
});
