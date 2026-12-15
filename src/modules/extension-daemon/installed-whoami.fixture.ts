import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { strict as assert } from "node:assert";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { OrganizationKeyDirectoryLayer } from "@/modules/jive-server/organization-ssh";
import { DaemonLayer } from "@/modules/runtime";
import type { OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { sshString } from "@/modules/signing-agent/protocol";
import { WhoamiNetwork } from "./installed-whoami.network";
import type { IExtensionDaemon } from "./interface";
import { RequestEnvelope } from "./protocol";
import { serveExtensionDaemon } from "./socket-server";

const home = homedir();
if (process.env["CI"] !== "true" || home !== process.cwd() || path.dirname(process.execPath) !== path.join(home, "bin") ||
    path.dirname(home) !== realpathSync(path.resolve(import.meta.dir, "../../../node_modules")) || !path.basename(home).startsWith("jw-")) {
  throw new Error("Expected the private whoami installation and home");
}
const network = new WhoamiNetwork();
const decodeRequest = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope));
const requests: RequestEnvelope["request"][] = [];
const publicKey = (fill: number) => "ssh-ed25519 " + Buffer.from([
  ...sshString(Buffer.from("ssh-ed25519")), ...sshString(new Uint8Array(32).fill(fill)),
]).toString("base64");
const studio = { organization: "studio", organizationId: "org-1", publicKey: publicKey(1) };
const dance = { organization: "dance", organizationId: "org-2", publicKey: publicKey(2) };
const rotated = { ...studio, publicKey: publicKey(3) };
const renamed = { ...rotated, organization: "academy" };

await e.Effect.runPromise(e.pipe(
  e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const sessions = yield* modules.session;
    const paths = jiveHomePaths(home);
    yield* fs.makeDirectory(paths.jiveHome, { mode: 0o700 });
    // Serve only the API socket. No machine check-in, hardware sign-in or npm watcher.
    yield* serveExtensionDaemon(paths.daemonSocket);
    const whoami = function* ({ legacy = false, stdout, stderr = "", exitCode = 0 }: {
      readonly legacy?: boolean; readonly stdout: string; readonly stderr?: string; readonly exitCode?: number;
    }) {
      network.calls.length = 0;
      const result = yield* os.spawnProcess({
        command: path.join(home, "bin", TOOL_NAME), args: legacy ? ["whoami"] : ["user", "whoami"],
        cwd: home, env: { HOME: home, TMPDIR: home, CI: "true", PATH: path.join(home, "bin") }, timeoutMs: 15_000,
      });
      assert.deepEqual(result, { exitCode, stdout, stderr });
      assert.deepEqual(requests.splice(0), [legacy ? { _tag: "WhoAmI" } : { _tag: "WhoAmI", includeOrganizations: true }]);
      assert.deepEqual(network.violations, []);
      if (exitCode === 3) assert.deepEqual(network.calls, []);
      else if (legacy || network.fault === "offline") assert.deepEqual(network.calls, ["sessions:renew"]);
      else {
        assert.equal(network.calls[0], "sessions:renew");
        assert(network.calls.includes("organizations:list"));
      }
    };
    const signedOut = { exitCode: 3, stdout: "", stderr: "ERROR: You are not logged in\nERROR: Fix: Run `jive login`\n" };
    yield* whoami(signedOut);
    yield* whoami({ ...signedOut, legacy: true });

    network.keys = [studio, dance];
    const login = yield* (yield* sessions.beginSignIn()).adopt(network.login);
    const unmanaged = path.join(paths.sshDirectory, "unmanaged.pub");
    const unrelated = publicKey(4) + " unrelated\n";
    yield* fs.writeFileString(unmanaged, unrelated, { flag: "wx", mode: 0o600 });
    const expectPublished = function* (keys: readonly OrganizationPublicKey[]) {
      const { session, maybeKeys } = yield* sessions.signingLogin();
      assert.equal(session.generation, login.generation);
      assert.deepEqual(new Set(e.Option.getOrThrow(maybeKeys)), new Set(keys));
      assert.deepEqual((yield* fs.readDirectory(paths.sshDirectory)).sort(),
        [...keys.map(key => key.organization + ".pub"), "unmanaged.pub"].sort());
      for (const key of keys) {
        assert.equal(yield* fs.readFileString(path.join(paths.sshDirectory, key.organization + ".pub")), key.publicKey + "\n");
      }
      assert.equal(yield* fs.readFileString(unmanaged), unrelated);
    };
    yield* expectPublished([studio, dance]);

    network.keys = [rotated, dance];
    yield* whoami({ legacy: true, stdout: "tester\n" });
    yield* expectPublished([studio, dance]);
    yield* whoami({ stdout: "tester\n\nOrganizations\n  dance\n  studio\n" });
    yield* expectPublished([rotated, dance]);
    network.keys = [renamed, dance];
    yield* whoami({ stdout: "tester\n\nOrganizations\n  academy\n  dance\n" });
    yield* expectPublished([renamed, dance]);

    // A repeated display name must appear once even when the SSH directory rejects an ambiguous roster.
    network.otherNames = ["studio", "ballet", "studio"];
    yield* whoami({ stdout: "tester\n\nOrganizations\n  academy\n  ballet\n  dance\n  studio\n" });
    network.otherNames = [];
    network.fault = "directory";
    yield* whoami({ stdout: "tester\n\nOrganizations unavailable\n" });
    yield* expectPublished([renamed, dance]);
    network.fault = "offline";
    const offline = "tester (not confirmed: can't reach Jive's server)\n";
    yield* whoami({ stdout: offline + "\nOrganizations unavailable\n" });
    yield* whoami({ legacy: true, stdout: offline });
    yield* expectPublished([renamed, dance]);

    network.fault = "none";
    network.keys = [];
    yield* whoami({ stdout: "tester\n\nNo organizations\n" });
    yield* expectPublished([]);
  }),
  e.Effect.updateService(modules.extensionDaemon, (daemon): IExtensionDaemon => ({
    *answerLine(input) {
      const { requestId, request } = decodeRequest(input.line);
      assert(input.isInstalledJive);
      assert.equal(request._tag, "WhoAmI");
      requests.push(request);
      const answer = yield* daemon.answerLine(input);
      assert.equal(answer.requestId, requestId);
      return answer;
    },
  })),
  e.Effect.scoped,
  e.Effect.provide(OrganizationKeyDirectoryLayer),
  e.Effect.provide(DaemonLayer),
  e.Effect.provide(OSPlatformImpl.Layer),
  e.Effect.provide(BunServices.layer),
  e.Effect.provideService(FetchHttpClient.Fetch, network.fetch),
  e.Effect.provideService(e.References.MinimumLogLevel, "None"),
));
