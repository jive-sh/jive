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
    yield* fs.writeFileString(path.join(home, "sshd_config"), [
      "Port " + port, "ListenAddress 127.0.0.1", 'HostKey "' + hostFile + '"', 'AuthorizedKeysFile "' + authorized + '"',
      "PidFile none", "StrictModes no", "UsePAM no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
      "PermitUserRC no", "DisableForwarding yes", "AuthenticationMethods publickey", "",
    ].join("\n"));
    yield* startTestSshd({ sshdDir: home, port });

    const signed: string[] = [];
    const expiresAt = Date.now() + 300_000;
    const owner = { expiresAt, *confirm() {} };
    const accountId = "fixture-owner";
    const keys = [acme.key, studio.key];
    const directory = e.Layer.succeed(modules.organizationKeyDirectory, { *publicKeys() { return keys; } });
    const organizationSsh: OrganizationSsh = {
      *currentMember({ organization, organizationId }) { return { accountId, organizationId, organization, owner }; },
      *host({ target, organizationId }) {
        const key = keys.find(entry => entry.organizationId === organizationId);
        if (!key || target.host !== "127.0.0.1" || target.port !== port) return yield* unavailable();
        return { target, organizationId, accountId, publicKey: key.publicKey + " jive.sh", hostKey, expiresAt };
      },
      *sign({ request }) {
        const selected = [acme, studio].find(entry => entry.key.publicKey + " jive.sh" === request.publicKey);
        if (!selected || request.use.operation !== "ssh") return yield* unavailable();
        signed.push(selected.key.organization);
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
          signed.push("legacy");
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
    yield* e.Effect.gen(function* () {
      const sessions = yield* modules.session;
      yield* sessions.adopt({ sessionToken: "legacy-fixture", expiresAt });
      yield* e.Effect.provide(serveSharedSigningAgent(paths.agentSocket), directory);
      const legacy = { file: paths.accountPublicKeyFile };
      const selected = { file: path.join(paths.sshDirectory, "studio.pub") };
      expect((yield* login(legacy)).exitCode).toBe(0);
      expect(signed).toEqual(["legacy"]);

      yield* e.Effect.provide(e.Effect.gen(() => sessions.adopt({ sessionToken: "organization-fixture", expiresAt })), directory);
      // Both organization keys and the old account key are authorized by sshd. The daemon must
      // honor the exact blob requested by this client, even with a conflicting wrapper default.
      expect((yield* login(selected)).exitCode).toBe(0);
      expect(signed).toEqual(["legacy", "studio"]);
      expect((yield* login(legacy)).exitCode).not.toBe(0);
      for (const options of [["-A"], ["-o", "ForwardAgent=yes"], ["-o", "SendEnv=GIT_PROTOCOL"]]) {
        expect((yield* login({ ...selected, options })).exitCode).not.toBe(0);
      }
      expect((yield* login({ ...selected, command: "git-upload-pack 'org/repo.git'" })).exitCode).not.toBe(0);
      expect(signed).toEqual(["legacy", "studio"]);
      const unbound = yield* os.spawnProcess({ ...io, env, command: "/usr/bin/ssh-add", args: ["-L"] });
      expect(unbound.exitCode).not.toBe(0);
      expect(unbound.stdout).not.toContain("ssh-ed25519");
      keys.length = 0;
      expect((yield* login(selected)).exitCode).not.toBe(0);
      expect(yield* fs.exists(selected.file)).toBe(false);
      expect((yield* login(legacy)).exitCode).not.toBe(0);
      // Loss of the receipt is different from a legacy login, even after all keys have retired.
      const database = new Database(paths.sessionFile + ".sqlite", { create: false, readwrite: true });
      try {
        database.run("DELETE FROM organization_key_cache WHERE id = 1");
      } finally {
        database.close(true);
      }
      expect((yield* login(legacy)).exitCode).not.toBe(0);
      expect(signed).toEqual(["legacy", "studio"]);
    }).pipe(e.Effect.provide(layer));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer), e.Effect.provide(e.Logger.layer([])))), 60_000);
