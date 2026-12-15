import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as e from "effect";
import { OSPlatform } from "jive-abstract-library";
import { generateKeyPairSync, sign } from "node:crypto";
import { userInfo } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AccountKeyImpl } from "@/modules/account-key/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { unavailable } from "@/modules/jive-server/organization-ssh-membership";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { startTestSshd } from "@/test-sshd";
import { serveSharedSigningAgent } from "./direct-agent";
import { SigningAgentImpl } from "./impl";
import type { OrganizationSsh } from "./organization-authority";
import { parsePublicKeyLine, sshString } from "./protocol";

const blob = (raw: Uint8Array) => e.Bytes.concat([sshString(Buffer.from("ssh-ed25519")), sshString(raw)]);
function identity(organization: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const wire = blob(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
  return {
    key: { organization, organizationId: "id-" + organization, publicKey: "ssh-ed25519 " + Buffer.from(wire).toString("base64") },
    signature: (data: Uint8Array) => Uint8Array.from(blob(sign(null, data, privateKey))).buffer,
  };
}

test.skipIf(process.env["CI"] !== "true")("stock OpenSSH selects the exact owner key on the daemon socket across a legacy upgrade", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".dc-" });
    const paths = jiveHomePaths(home);
    const hostFile = path.join(home, "host_key");
    const authorized = path.join(home, "authorized_keys");
    const known = path.join(home, ".ssh", "known_hosts");
    const acme = identity("acme");
    const studio = identity("studio");
    const personal = identity("legacy");
    const account = personal.key.publicKey + " jive.sh";
    const io = { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeoutMs: 10_000 } as const;
    const os = yield* e.Effect.gen(function* () { return yield* OSPlatform; }).pipe(e.Effect.provide(platformWithHome(home)));
    expect((yield* os.spawnProcess({
      ...io, command: "/usr/bin/ssh-keygen", args: ["-q", "-t", "ed25519", "-N", "", "-f", hostFile],
    })).exitCode).toBe(0);
    const line = (yield* fs.readFileString(hostFile + ".pub")).trim();
    const hostKey = parsePublicKeyLine(line).keyBlob;
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    yield* fs.makeDirectory(path.dirname(known), { mode: 0o700 });
    yield* fs.writeFileString(known, "[127.0.0.1]:" + port + " " + line + "\n", { mode: 0o600 });
    yield* fs.makeDirectory(paths.sshDirectory, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(paths.accountPublicKeyFile, account + "\n");
    yield* fs.writeFileString(authorized, [account, acme.key.publicKey, studio.key.publicKey, ""].join("\n"));
    const configFile = path.join(home, "sshd_config");
    const config = [
      "Port " + port, "ListenAddress 127.0.0.1", 'HostKey "' + hostFile + '"', 'AuthorizedKeysFile "' + authorized + '"',
      "PidFile none", "StrictModes no", "UsePAM no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
      "PermitUserRC no", "DisableForwarding yes", "AuthenticationMethods publickey", "",
    ].join("\n");
    yield* fs.writeFileString(configFile, config);
    // Repeated intentional failures can make sshd drop the next connection before the agent is
    // consulted. Older OpenSSH versions don't recognize the exemption directive.
    const settings = yield* os.spawnProcess({ ...io, command: "/usr/sbin/sshd", args: ["-T", "-f", configFile] });
    expect(settings.exitCode).toBe(0);
    if (/^persourcepenalties /im.test(settings.stdout)) {
      yield* fs.writeFileString(configFile, config + "PerSourcePenaltyExemptList 127.0.0.1\n");
    }
    yield* startTestSshd({ sshdDir: home, port });

    const signRequests: string[] = [];
    const expiresAt = Date.now() + 300_000;
    const accountId = "fixture-owner";
    let keys = [acme.key, studio.key];
    const refreshes: string[] = [];
    let outage = false;
    let afterHostCheck = () => {};
    const directory = e.Layer.succeed(modules.organizationKeyDirectory, {
      *publicKeys() { return [...keys]; },
      *refresh({ organization }) {
        if (organization === undefined) return yield* unavailable();
        refreshes.push(organization);
        if (outage) return yield* unavailable();
        const unconfirmed = new Set(keys.map(key => key.organization));
        unconfirmed.delete(organization);
        return { keys: keys.filter(key => key.organization === organization), unconfirmed };
      },
    });
    const organizationSsh: OrganizationSsh = {
      *currentMember({ organization, organizationId }) {
        const key = keys.find(entry => entry.organization === organization && entry.organizationId === organizationId);
        if (!key) return yield* unavailable();
        const owner = {
          expiresAt,
          *confirm() {
            if (outage || !keys.includes(key)) return yield* unavailable();
          },
        };
        return { accountId, organizationId, organization, owner };
      },
      *host({ target, organizationId }) {
        const key = keys.find(entry => entry.organizationId === organizationId);
        if (!key || target.host !== "127.0.0.1" || target.port !== port) return yield* unavailable();
        afterHostCheck();
        return { target, organizationId, accountId, publicKey: key.publicKey + " jive.sh", hostKey, expiresAt };
      },
      *sign({ request }) {
        const selected = [acme, studio].find(entry => entry.key.publicKey + " jive.sh" === request.publicKey);
        if (!selected || request.use.operation !== "ssh") return yield* unavailable();
        signRequests.push(selected.key.organization);
        if (outage || !keys.includes(selected.key)) return yield* unavailable();
        return { signature: selected.signature(new Uint8Array(request.data)) };
      },
    };
    const layer = e.pipe(
      SigningAgentImpl.Layer, e.Layer.provideMerge(AccountKeyImpl.Layer), e.Layer.provideMerge(SessionImpl.Layer),
      e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer), e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
      e.Layer.provideMerge(JiveServerImpl.mockLayer({
        organizationSsh,
        *accountOf() { return e.Option.some({ username: "fixture", sessionExpiresAt: expiresAt }); },
        *sshPublicKey() { return account; },
        *signWithSshKey(_session, data) {
          signRequests.push("legacy");
          return new Uint8Array(personal.signature(data));
        },
      })),
      e.Layer.provideMerge(platformWithHome(home)),
    );
    const env = { HOME: home, SSH_AUTH_SOCK: paths.agentSocket, JIVE_SSH_ORG: "acme" };
    const login = ({ file, options = [], command = "true" }: {
      readonly file: string;
      readonly options?: ReadonlyArray<string>;
      readonly command?: string;
    }) => e.Effect.gen(() => os.spawnProcess({
      ...io, env, command: "/usr/bin/ssh", args: [
        "-F", "/dev/null", "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "GlobalKnownHostsFile=none", "-o", 'UserKnownHostsFile="' + known + '"', "-o", "UpdateHostKeys=no",
        ...options, "-p", String(port), "-i", file, userInfo().username + "@127.0.0.1", command,
      ],
    }));
    const expectRefusal = function* (input: Parameters<typeof login>[0]) {
      const result = yield* login(input);
      expect(result.exitCode).toBe(255);
      expect(result.stderr).toContain("Permission denied (publickey)");
    };
    yield* e.Effect.gen(function* () {
      const sessions = yield* modules.session;
      yield* sessions.adopt({ sessionToken: "legacy-fixture", expiresAt });
      yield* e.Effect.provide(serveSharedSigningAgent(paths.agentSocket), directory);
      const legacy = { file: paths.accountPublicKeyFile };
      const other = { file: path.join(paths.sshDirectory, "acme.pub") };
      const selected = { file: path.join(paths.sshDirectory, "studio.pub") };
      expect((yield* login(legacy)).exitCode).toBe(0);
      expect(signRequests).toEqual(["legacy"]);

      yield* e.Effect.provide(e.Effect.gen(() => sessions.adopt({ sessionToken: "organization-fixture", expiresAt })), directory);
      const { session } = yield* sessions.signingLogin();
      // Both organization keys and the old account key are authorized by sshd. The daemon must
      // honor the exact blob requested by this client, even with a conflicting wrapper default.
      expect((yield* login(selected)).exitCode).toBe(0);
      expect(signRequests).toEqual(["legacy", "studio"]);
      yield* expectRefusal(legacy);
      for (const options of [["-A"], ["-o", "ForwardAgent=yes"], ["-o", "SendEnv=GIT_PROTOCOL"]]) {
        yield* expectRefusal({ ...selected, options });
      }
      yield* expectRefusal({ ...selected, command: "git-upload-pack 'org/repo.git'" });
      expect(signRequests).toEqual(["legacy", "studio"]);
      const unbound = yield* os.spawnProcess({ ...io, env, command: "/usr/bin/ssh-add", args: ["-L"] });
      expect(unbound.exitCode).not.toBe(0);
      expect(unbound.stdout).not.toContain("ssh-ed25519");
      // The same owner confirmation fails on an outage and a removal. Only the latter
      // has a live directory response that can retire a key.
      afterHostCheck = () => {
        refreshes.length = 0;
        outage = true;
      };
      yield* expectRefusal(selected);
      expect(outage).toBeTrue();
      expect(refreshes).toEqual([studio.key.organization]);
      expect(yield* fs.readFileString(selected.file)).toBe(studio.key.publicKey + "\n");
      expect(yield* fs.readFileString(other.file)).toBe(acme.key.publicKey + "\n");
      outage = false;

      afterHostCheck = () => {
        refreshes.length = 0;
        keys = keys.filter(key => key !== acme.key);
      };
      yield* expectRefusal(other);
      afterHostCheck = () => {};
      expect(refreshes).toEqual([acme.key.organization]);
      expect(yield* fs.exists(other.file)).toBe(false);
      expect(yield* fs.readFileString(selected.file)).toBe(studio.key.publicKey + "\n");
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([studio.key]));
      expect(signRequests).toEqual(["legacy", "studio"]);

      refreshes.length = 0;
      keys.length = 0;
      yield* expectRefusal(selected);
      expect(refreshes).toContain(studio.key.organization);
      expect(yield* fs.exists(selected.file)).toBe(false);
      expect((yield* sessions.signingLogin()).maybeKeys).toEqual(e.Option.some([]));
      expect(yield* sessions.isCurrent(session)).toBe(true);
      expect(yield* fs.readFileString(legacy.file)).toBe(account + "\n");
      yield* expectRefusal(legacy);
      // Loss of the receipt is different from a legacy login, even after all keys have retired.
      const database = new Database(paths.sessionFile + ".sqlite", { create: false, readwrite: true });
      try {
        database.run("DELETE FROM organization_key_cache WHERE id = 1");
      } finally {
        database.close(true);
      }
      yield* expectRefusal(legacy);
      expect(signRequests).toEqual(["legacy", "studio"]);
    }).pipe(e.Effect.provide(layer));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer), e.Effect.provide(e.Logger.layer([])))), 60_000);
