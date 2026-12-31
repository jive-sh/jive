import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { currentEnvironment } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { PID_FILE_WAIT, stopProcess, waitForPidFile } from "@/test-pid-file";
import { platformWithHome } from "@/test-platform";
import { makeSshKey } from "@/test-ssh-key";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { CompletionCacheImpl } from "@/modules/completion-cache/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import { ConvexLiveQueryImpl } from "@/modules/live-query/convex";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { JiveServerUnreachable, type OpenedSignInRequest, type Session } from "@/modules/jive-server/interface";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { SignInFailed } from "@/modules/session/interface";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { SigningAgentImpl } from "@/modules/signing-agent/impl";
import { serveSigningAgent } from "@/modules/signing-agent/socket-server";

/**
 * `jive org acme ssh` and `jive-ssh-sign` as git runs them: processes started from their entrypoints, with stock ssh and
 * ssh-keygen behind them. jive-daemon's two sockets run in this process, the API socket answering `GetSession` and the
 * signing agent, both on a fake Jive server that signs with a key made here and can be made unreachable. ssh logs in
 * to an sshd on this machine that accepts only that key. Every process gets HOME in the scratch directory, so the
 * session file, organization public key and sockets are the test's own; `jive org acme ssh` itself passes `-F none`
 * so ssh reads no ~/.ssh/config or /etc/ssh/ssh_config.
 */

// Each test starts programs, which takes long on a busy machine.
setDefaultTimeout(30_000);

// Short: the sockets' paths must stay under macOS's 104-byte limit.
const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "js-")));
const home = path.join(scratch, "h");
/** A home with an organization key whose daemon never started. */
const homeWithoutDaemon = path.join(scratch, "n");
const sshdDir = path.join(scratch, "sshd");
const paths = jiveHomePaths(home);
const user = userInfo().username;
const SERVER_URL = "https://api.jive.example";

const organizationKey = await makeSshKey("tester@jive.sh");
const { publicKeyLine } = organizationKey;
const organizationKeyFile = (directory: string) => path.join(jiveHomePaths(directory).organizationPublicKeyDirectory, "acme.pub");

/** What the fake server was asked, and whether it can be reached. */
const server = { reachable: true, signatures: 0 };
const unreachable = (call: string) => new JiveServerUnreachable({ call, url: SERVER_URL, transportFailure: "TransportError" });
const fakeServer = JiveServerImpl.mockLayer({
  *accountOf(session: Session) {
    if (!server.reachable) return yield* unreachable("accounts:me");
    return session.sessionToken === "jive_session" ? e.Option.some({ username: "tester", sessionExpiresAt: Date.now() + 86_400_000 }) : e.Option.none();
  },
  *organizationSshPublicKey({ organization }) {
    return organization === "acme" ? e.Option.some(publicKeyLine) : e.Option.none();
  },
  *signWithOrganizationSshKey({ organization, data }) {
    expect(organization).toBe("acme");
    if (!server.reachable) return yield* unreachable("keys:signWithSshKey");
    server.signatures += 1;
    return yield* organizationKey.sign(data);
  },
});
/** A sign-in would show the person a page; no case here may start one. */
let signInsShown = 0;
let maybePendingSignIn = e.Option.none<OpenedSignInRequest>();
const countingSignIn = MachineSignInImpl.mockLayer({
  *waiting() {
    return maybePendingSignIn;
  },
  *startOrJoin() {
    signInsShown += 1;
    return yield* new SignInFailed({ reason: "no case here signs in" });
  },
});

const daemonLayer = e.pipe(
  SigningAgentImpl.Layer,
  e.Layer.provideMerge(ExtensionDaemonImpl.Layer),
  e.Layer.provideMerge(ConvexLiveQueryImpl.mockLayer({})),
  e.Layer.provideMerge(MachineIdentityImpl.Layer),
  e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer()),
  e.Layer.provideMerge(CompletionCacheImpl.mockLayer()),
  e.Layer.provideMerge(OrganizationKeyImpl.Layer),
  e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.Layer),
  e.Layer.provideMerge(countingSignIn),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(fakeServer),
  // Bun reads HOME once at startup, so the scratch home reaches the daemon through the platform it asks.
  e.Layer.provideMerge(platformWithHome(home)),
  e.Layer.provideMerge(BunServices.layer),
);

const signIn = () =>
  writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "jive_session", expiresAt: Date.now() + 3_600_000, username: "tester" })}\n`, {
    mode: 0o600,
  });

let closeDaemon: () => Promise<void> = async () => {};
let maybeSshdPid = e.Option.none<number>();
let port = 0;

beforeAll(async () => {
  for (const directory of [home, homeWithoutDaemon]) {
    const keyFile = organizationKeyFile(directory);
    mkdirSync(path.dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, `${publicKeyLine}\n`);
  }
  signIn();

  mkdirSync(sshdDir);
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  port = listener.port;
  listener.stop(true);
  const hostKey = path.join(sshdDir, "host_key");
  expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", hostKey]).exitCode).toBe(0);
  writeFileSync(path.join(sshdDir, "authorized_keys"), `${publicKeyLine}\n`);
  writeFileSync(
    path.join(sshdDir, "sshd_config"),
    [
      `Port ${port}`,
      "ListenAddress 127.0.0.1",
      `HostKey ${hostKey}`,
      `AuthorizedKeysFile ${path.join(sshdDir, "authorized_keys")}`,
      `PidFile ${path.join(sshdDir, "sshd.pid")}`,
      "StrictModes no",
      "UsePAM no",
      "PasswordAuthentication no",
      "KbdInteractiveAuthentication no",
      "PermitUserRC no",
      "",
    ].join("\n"),
  );
  expect(Bun.spawnSync(["/usr/sbin/sshd", "-f", path.join(sshdDir, "sshd_config"), "-E", path.join(sshdDir, "sshd.log")]).exitCode).toBe(0);
  maybeSshdPid = e.Option.some(await waitForPidFile({ ...PID_FILE_WAIT, pidFile: path.join(sshdDir, "sshd.pid") }));

  const scope = await e.Effect.runPromise(e.Scope.make());
  await e.Effect.runPromise(
    e.pipe(
      e.Effect.all([serveSigningAgent(paths.agentSocket), serveExtensionDaemon(paths.daemonSocket)]),
      e.Scope.provide(scope),
      e.Effect.provide(daemonLayer),
    ),
  );
  closeDaemon = () => e.Effect.runPromise(e.Scope.close(scope, e.Exit.void));
});

afterAll(async () => {
  try {
    await closeDaemon();
  } finally {
    if (e.Option.isSome(maybeSshdPid)) stopProcess(maybeSshdPid.value);
    rmSync(scratch, { recursive: true, force: true });
  }
});

const SIGNED_IN_HOME = { homeDirectory: home, stdin: "" };
/** Runs `jive org acme ssh` or `jive-ssh-sign` from source, as git would, with HOME at `homeDirectory`. */
async function runWrapper(
  command: "jive" | "jive-ssh-sign",
  args: ReadonlyArray<string>,
  {
    homeDirectory,
    stdin,
  }: {
    readonly homeDirectory: string;
    readonly stdin: string;
  } = SIGNED_IN_HOME,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  // Async: the daemon answering the child runs on this process's event loop. SSH_AUTH_SOCK names a socket nothing
  // serves, so a child that missed jive's agent fails rather than reaching a real one.
  const prefix = command === "jive" ? ["org", "acme", "ssh"] : [];
  const child = Bun.spawn(["bun", path.join(import.meta.dir, "entrypoints", `${command}.ts`), ...prefix, ...args], {
    cwd: scratch,
    env: { ...currentEnvironment(), HOME: homeDirectory, JIVE_SSH_ORGANIZATION: "other", SSH_AUTH_SOCK: path.join(scratch, "no-agent.sock") },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
}

/** ssh's words for the sshd here: the new host key accepted, nothing of ssh's own on stderr (`jive org acme ssh` passes `-F none`). */
const toLocalSshd = (...command: ReadonlyArray<string>) => [
  "-n",
  "-q",
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  `${user}@127.0.0.1`,
  "-p",
  String(port),
  ...command,
];

const fileToSign = () => {
  const file = path.join(scratch, `commit-${Math.random()}.txt`);
  writeFileSync(file, `tree ${Math.random()}\n`);
  return file;
};

const allowedSigners = () => {
  const file = path.join(scratch, "allowed_signers");
  writeFileSync(file, `tester@jive.sh ${publicKeyLine}\n`);
  return file;
};

describe("signed in, with the server reachable", () => {
  test("jive org acme ssh logs in with the organization key, passes git's -o SendEnv and ssh's exit code on, and says nothing itself", async () => {
    const ran = path.join(scratch, "ran-over-ssh.txt");
    const signatures = server.signatures;
    // `-i` in the remote command is the command's, not ssh's.
    const command = `ls -i /dev/null > /dev/null && printf through-jive > ${ran}`;
    const loggedIn = await runWrapper("jive", ["-o", "SendEnv=GIT_PROTOCOL", ...toLocalSshd(command)]);
    expect(loggedIn).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(readFileSync(ran, "utf8")).toBe("through-jive");
    expect(server.signatures).toBe(signatures + 1);
    expect(readFileSync(path.join(sshdDir, "sshd.log"), "utf8")).toContain("Accepted publickey");
    expect((await runWrapper("jive", toLocalSshd("exit 7"))).exitCode).toBe(7);
  }, 30_000);

  test("jive-ssh-sign signs git's -Y sign through the agent, and passes -Y verify to ssh-keygen, which accepts the signature", async () => {
    const file = fileToSign();
    const signed = await runWrapper("jive-ssh-sign", ["-Y", "sign", "-n", "git", "-f", organizationKeyFile(home), file]);
    expect(signed.exitCode).toBe(0);
    expect(signed.stderr).not.toContain("jive-ssh-sign:");
    const verified = await runWrapper("jive-ssh-sign", ["-Y", "verify", "-f", allowedSigners(), "-I", "tester@jive.sh", "-n", "git", "-s", `${file}.sig`], {
      ...SIGNED_IN_HOME,
      stdin: readFileSync(file, "utf8"),
    });
    expect(verified.stdout).toContain('Good "git" signature for tester@jive.sh');
    expect(verified.exitCode).toBe(0);
  });

  test("jive-ssh-sign passes everything but -Y sign to ssh-keygen unchanged, without asking the daemon: git's checks, -l, even making a key", async () => {
    const file = fileToSign();
    expect((await runWrapper("jive-ssh-sign", ["-Y", "sign", "-n", "git", "-f", organizationKeyFile(home), file])).exitCode).toBe(0);
    // The home whose daemon never started: none of these asks it.
    const withoutDaemon = { homeDirectory: homeWithoutDaemon, stdin: "" };
    const principals = await runWrapper("jive-ssh-sign", ["-Y", "find-principals", "-f", allowedSigners(), "-s", `${file}.sig`], withoutDaemon);
    expect({ exitCode: principals.exitCode, stdout: principals.stdout.trim() }).toEqual({ exitCode: 0, stdout: "tester@jive.sh" });
    const checked = await runWrapper("jive-ssh-sign", ["-Y", "check-novalidate", "-n", "git", "-s", `${file}.sig`], {
      ...withoutDaemon,
      stdin: readFileSync(file, "utf8"),
    });
    expect(checked.exitCode).toBe(0);
    const fingerprint = await runWrapper("jive-ssh-sign", ["-l", "-f", organizationKeyFile(home)], withoutDaemon);
    const plainFingerprint = Bun.spawnSync(["ssh-keygen", "-l", "-f", organizationKeyFile(home)], { stdout: "pipe", stderr: "pipe" });
    expect(fingerprint).toEqual({ exitCode: 0, stdout: plainFingerprint.stdout.toString(), stderr: "" });
    const newKey = path.join(scratch, "new-key");
    expect((await runWrapper("jive-ssh-sign", ["-q", "-t", "ed25519", "-N", "", "-f", newKey], withoutDaemon)).exitCode).toBe(0);
    expect(existsSync(newKey)).toBe(true);
  });

  test("jive org acme ssh warns about agent forwarding and still logs in", async () => {
    const loggedIn = await runWrapper("jive", ["-A", ...toLocalSshd("true")]);
    expect(loggedIn).toEqual({
      exitCode: 0,
      stdout: "",
      stderr:
        "jive org acme ssh: warning: -A forwards jive's agent: while you are connected, the remote host can request signatures with your Jive organization keys\n",
    });
    const forwarded = await runWrapper("jive", [...toLocalSshd(), "-o", "ForwardAgent=yes", "true"]);
    expect(forwarded).toEqual({
      exitCode: 0,
      stdout: "",
      stderr:
        "jive org acme ssh: warning: -o ForwardAgent=yes forwards jive's agent: while you are connected, the remote host can request signatures with your Jive organization keys\n",
    });
  }, 30_000);
});

describe("refusals, each before ssh or ssh-keygen runs", () => {
  test.each([
    { flag: "-o IdentityFile", args: ["-o", "IdentityFile /nowhere/key"] },
    { flag: "-o IdentityFile", args: ["-oIdentityFile=/nowhere/key"] },
    { flag: "-i", args: ["-i", organizationKeyFile(home)] },
    { flag: "-i", args: [`-i${organizationKeyFile(home)}`] },
    { flag: "-F", args: ["-F", "/dev/null"] },
    { flag: "-F", args: ["-F/dev/null"] },
    { flag: "-o IdentityAgent", args: ["-o", "IdentityAgent=/elsewhere.sock"] },
    { flag: "-o IdentitiesOnly", args: ["-oIdentitiesOnly=no"] },
    { flag: "-o CertificateFile", args: ["-o", "CertificateFile=/nowhere/cert.pub"] },
    { flag: "-o PKCS11Provider", args: ["-o", "PKCS11Provider=/usr/lib/pkcs11.so"] },
    { flag: "-o SecurityKeyProvider", args: ["-oSecurityKeyProvider=internal"] },
  ])("jive org acme ssh refuses $args before signing", async ({ flag, args }) => {
    const signatures = server.signatures;
    expect(await runWrapper("jive", [...args, ...toLocalSshd("true")])).toEqual({
      exitCode: 255,
      stdout: "",
      stderr: `jive org acme ssh: Remove ${flag}. Jive selects the SSH identity for your organization\n`,
    });
    expect(server.signatures).toBe(signatures);
  });

  const causes = [
    {
      name: "not signed in",
      arrange: () => rmSync(paths.sessionFile, { force: true }),
      homeDirectory: home,
      message: "not signed in to Jive; run `jive user login`",
    },
    {
      name: "the server unreachable",
      arrange: () => {
        server.reachable = false;
      },
      homeDirectory: home,
      message: `your computer can't reach Jive's server (${SERVER_URL}) to confirm the session for tester; reconnect and run the command again`,
    },
    {
      name: "the daemon not running",
      arrange: () => {},
      homeDirectory: homeWithoutDaemon,
      message: "jive's daemon is not running; run `jive daemons` to see why; `jive upgrade` registers and starts it again, and so does logging in again",
    },
  ];

  test.each(causes)(
    "with $name, jive org acme ssh and jive-ssh-sign say so and exit 255, and nothing signs or opens a sign-in",
    async ({ arrange, homeDirectory, message }) => {
      const signatures = server.signatures;
      arrange();
      try {
        expect(await runWrapper("jive", toLocalSshd("true"), { homeDirectory, stdin: "" })).toEqual({
          exitCode: 255,
          stdout: "",
          stderr: `jive org acme ssh: ${message}\n`,
        });
        const file = fileToSign();
        expect(
          await runWrapper("jive-ssh-sign", ["-Y", "sign", "-n", "git", "-f", organizationKeyFile(homeDirectory), file], {
            homeDirectory,
            stdin: "",
          }),
        ).toEqual({ exitCode: 255, stdout: "", stderr: `jive-ssh-sign: ${message}\n` });
        expect(existsSync(`${file}.sig`)).toBe(false);
      } finally {
        server.reachable = true;
        signIn();
      }
      expect(server.signatures).toBe(signatures);
      expect(signInsShown).toBe(0);
    },
    30_000,
  );

  test("-G prints what plain ssh with jive's options prints, even while the daemon is not running", async () => {
    const withoutDaemon = jiveHomePaths(homeWithoutDaemon);
    const printed = await runWrapper("jive", ["-G", "example.com"], { homeDirectory: homeWithoutDaemon, stdin: "" });
    const plain = Bun.spawnSync(
      [
        "ssh",
        "-F",
        "none",
        "-o",
        `IdentityAgent=${withoutDaemon.agentSocket}`,
        "-o",
        `IdentityFile=${organizationKeyFile(homeWithoutDaemon)}`,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "PKCS11Provider=none",
        "-o",
        "SecurityKeyProvider=none",
        "-G",
        "example.com",
      ],
      { env: { ...currentEnvironment(), HOME: homeWithoutDaemon }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    expect(printed).toEqual({ exitCode: plain.exitCode, stdout: plain.stdout.toString(), stderr: plain.stderr.toString() });
    expect(printed.exitCode).toBe(0);
    expect(printed.stdout + printed.stderr).toContain(`identityagent ${withoutDaemon.agentSocket}\n`);
  });
});

describe("jive whoami asks the same daemon", () => {
  const whoami = async () => {
    const child = Bun.spawn(["bun", path.join(import.meta.dir, "entrypoints", "jive.ts"), "whoami"], {
      cwd: scratch,
      env: { ...currentEnvironment(), HOME: home },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exitCode, stdout, stderr };
  };

  test("the source CLI gets the confirmed account without privileged membership details", async () => {
    expect(await whoami()).toEqual({ exitCode: 0, stdout: "tester\n\nOrganizations unavailable\n", stderr: "" });
  });

  test("offline, prints the saved account, marked unconfirmed", async () => {
    server.reachable = false;
    try {
      expect(await whoami()).toEqual({ exitCode: 0, stdout: "tester (not confirmed: can't reach Jive's server)\n\nOrganizations unavailable\n", stderr: "" });
    } finally {
      server.reachable = true;
    }
  });

  test("exits 3 when signed out and prints the sign-in command", async () => {
    rmSync(paths.sessionFile);
    try {
      expect(await whoami()).toEqual({ exitCode: 3, stdout: "", stderr: "ERROR: You are not logged in\nERROR: Fix: Run `jive user login`\n" });
    } finally {
      signIn();
    }
  });

  test("exits 1 when a sign-in is already in progress", async () => {
    rmSync(paths.sessionFile);
    maybePendingSignIn = e.Option.some({
      requestId: "pending",
      claimSecret: "fixture",
      loginUrl: "https://jive.example/login",
      expiresAt: Date.now() + 60_000,
      approvalDevices: 0,
    });
    try {
      expect(await whoami()).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "ERROR: Jive sign-in is in progress\nERROR: Fix: Finish the sign-in, then run the command again\n",
      });
    } finally {
      maybePendingSignIn = e.Option.none();
      signIn();
    }
  });
});
