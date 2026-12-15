import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { generateKeyPairSync, sign } from "node:crypto";
import { homedir } from "node:os";
import * as path from "node:path";
import { SSH_COMMAND_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { pinnedHostKey } from "@/modules/jive-server/organization-ssh-host";
import { unavailable } from "@/modules/jive-server/organization-ssh-membership";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { SessionImpl } from "@/modules/session/impl";
import { authentication, verifiedSession } from "./organization-wire";
import { sameBytes, sshString } from "./protocol";

// The daemon checks the wrapper beside its own executable. Run in a private copy of Bun beside
// the CI build, with no installed daemons, network client, personal session or legacy key.
const home = homedir();
const port = Number(process.argv[2]);
if (process.env["CI"] !== "true" || home !== process.cwd() || path.dirname(process.execPath) !== home ||
    !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Expected the private SSH fixture");
const paths = jiveHomePaths(home);
// The private runtime starts without USER or LOGNAME. Bun can report "unknown" there,
// which macOS resolves to a separate account that the unprivileged test server cannot enter.
const user = process.argv[3];
if (!user || user === "unknown" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(user)) throw new Error("Expected the CI runner account");
const member = { organization: "acme", organizationId: "org-1", accountId: "owner-1" };
const session = { sessionToken: "fixture", generation: 1, expiresAt: Date.now() + 60_000 };
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const blob = (bytes: Uint8Array) => e.Bytes.concat([sshString(Buffer.from("ssh-ed25519")), sshString(bytes)]);
const keyBlob = blob(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
const line = "ssh-ed25519 " + Buffer.from(keyBlob).toString("base64");
let signatures = 0;

const layer = e.pipe(
  ExtensionDaemonImpl.Layer,
  e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer()),
  e.Layer.provideMerge(MachineIdentityImpl.mockLayer()),
  e.Layer.provideMerge(MachineSignInImpl.mockLayer()),
  e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.Layer),
  e.Layer.provideMerge(SessionImpl.mockLayer({
    *readCurrent() { return e.Option.some(session); },
    *isCurrent(original) { return original === session; },
    *checkWithServer() { return e.Option.some({ username: user, session }); },
    *currentOrganizationKey({ organization, generation }) {
      return organization === member.organization && generation === session.generation
        ? e.Option.some({ organization, organizationId: member.organizationId, publicKey: line }) : e.Option.none();
    },
  })),
  e.Layer.provideMerge(JiveServerImpl.mockLayer({
    organizationSsh: {
      *currentMember() { return member; },
      *host({ target }) {
        if (target.host !== "127.0.0.1" || target.port !== port || target.user !== user) return yield* unavailable();
        return { ...member, target, publicKey: line + " jive.sh", expiresAt: session.expiresAt, hostKey: yield* pinnedHostKey(target) };
      },
      *sign({ request, sessionBinding, expected }) {
        if (request.use.operation !== "ssh" || request.use.user !== user || !expected.hostKey ||
            e.Option.isNone(sessionBinding)) return yield* unavailable();
        const hostKey = expected.hostKey;
        const sessionId = yield* e.Effect.fromOption(verifiedSession({ message: sessionBinding.value, hostKey }), unavailable);
        const data = new Uint8Array(request.data);
        if (!sameBytes(data, authentication({ sessionId, user, keyBlob, hostKey }))) return yield* unavailable();
        signatures++;
        return { signature: Uint8Array.from(blob(sign(null, data, privateKey))).buffer };
      },
    },
  })),
  e.Layer.provideMerge(OSPlatformImpl.Layer),
  e.Layer.provideMerge(BunServices.layer),
);

await e.Effect.runPromise(e.pipe(
  e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    yield* fs.makeDirectory(paths.sshDirectory, { recursive: true, mode: 0o700 });
    const file = path.join(paths.sshDirectory, member.organization + ".pub");
    yield* fs.writeFileString(file, line + "\n", { mode: 0o600 });
    yield* fs.writeFileString(path.join(home, "authorized_keys"), line + "\n", { flag: "wx", mode: 0o600 });
    yield* serveExtensionDaemon(paths.daemonSocket);
    const clientEvents = new RegExp([
      /Connection established|Offering public key|Server accepts key|publickey-hostbound-v00@openssh.com|Authenticated to/,
      /(?:send|receive) packet: type (?:5[0-3]|8\d|9\d)\b|Entering interactive session|Sending command|exec request (?:accepted|failed)/,
      /send eof|rcvd eof|rcvd close|exit-status|Exit status -?\d+|Received disconnect|Connection (?:closed|reset by peer)/,
      /Permission denied|Operation not permitted|Broken pipe|Host key verification failed|agent refused operation|Cannot confirm this SSH identity/,
    ].map(pattern => pattern.source).join("|"), "gi");
    const login = function* (input: { readonly name: string; readonly organization: string; readonly args: string[] }) {
      const before: number = signatures;
      const started = performance.now();
      const result = yield* os.spawnProcess({
        command: path.join(home, SSH_COMMAND_NAME),
        args: [...input.args, "-v", "-v", "-v", "-p", String(port), user + "@127.0.0.1",
          "true && printf through-organization"],
        env: { HOME: home, SSH_AUTH_SOCK: paths.agentSocket, JIVE_SSH_ORG: input.organization },
        stdin: "ignore", stdout: "pipe", stderr: "pipe", timeoutMs: 20_000,
      });
      const signed = signatures - before;
      const events = result.stderr.match(clientEvents) ?? [];
      yield* fs.writeFileString(path.join(home, "client.events"),
        `${input.name} exited ${result.exitCode} in ${Math.round(performance.now() - started)}ms after ${signed} signatures. ` +
        `Expected output: ${result.stdout === "through-organization"}. Empty output: ${result.stdout === ""}. ` +
        `ssh events: ${events.join(", ")}\n`, { flag: "a", mode: 0o600 });
      return { ...result, signed };
    };
    const direct = { name: "JIVE_SSH_ORG", organization: member.organization, args: [] };
    const explicit = { name: "-i overriding JIVE_SSH_ORG", organization: "other", args: ["-i", file] };
    for (const selection of [direct, explicit]) {
      const result = yield* login(selection);
      if (result.exitCode !== 0 || result.stdout !== "through-organization" || result.signed !== 1) {
        return yield* e.Effect.fail("Expected one host-bound login with the selected organization.");
      }
    }
    // A previous successful connection must not allow reuse of the old pin.
    const knownHosts = path.join(home, ".ssh", "known_hosts");
    yield* fs.writeFileString(knownHosts, `[127.0.0.1]:${port} ${line}\n`);
    const refused = yield* login({ ...direct, name: "changed pin" });
    if (refused.exitCode !== 255 || refused.stdout || refused.signed !== 0 || !refused.stderr.includes("Host key verification failed")) {
      return yield* e.Effect.fail("The wrong server key must prevent signing.");
    }
  }),
  e.Effect.scoped,
  e.Effect.provide(layer),
  e.Effect.provideService(e.References.MinimumLogLevel, "None"),
));
