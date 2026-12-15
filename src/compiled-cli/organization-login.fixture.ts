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
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import type { IExtensionDaemon } from "@/modules/extension-daemon/interface";
import { RequestEnvelope } from "@/modules/extension-daemon/protocol";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { OrganizationKeyDirectoryLayer } from "@/modules/jive-server/organization-ssh";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { identity, LoginNetwork } from "./organization-login.network";

const home = homedir();
assert(process.env["CI"] === "true" && home === process.cwd() && path.dirname(process.execPath) === home &&
  path.dirname(home) === realpathSync(path.resolve(import.meta.dir, "../../node_modules")) && path.basename(home).startsWith("jv2-"),
  "Expected the private login installation and home");

// Serve only the API socket, without machine check-in, a signing agent or an npm watcher.
const daemon = e.pipe(
  ExtensionDaemonImpl.Layer,
  e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
  e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.Layer),
  e.Layer.provideMerge(MachineSignInImpl.Layer),
  e.Layer.provideMerge(identity),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(JiveServerImpl.Layer),
  e.Layer.provideMerge(FetchHttpClient.layer),
  e.Layer.provideMerge(OSPlatformImpl.Layer),
  e.Layer.provideMerge(BunServices.layer),
);
const network = new LoginNetwork();
const decodeRequest = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope));
const requests: RequestEnvelope["request"][] = [];

await e.Effect.runPromise(e.pipe(
  e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const paths = jiveHomePaths(home);
    yield* fs.makeDirectory(paths.jiveHome, { mode: 0o700 });
    yield* serveExtensionDaemon(paths.daemonSocket);

    const run = function* (args: readonly string[]) {
      network.calls.length = 0;
      const result = yield* os.spawnProcess({
        command: path.join(home, TOOL_NAME), args, cwd: home,
        env: { HOME: home, TMPDIR: home, CI: "true", PATH: home }, timeoutMs: 15_000,
      });
      const output = result.stdout + result.stderr;
      assert(!output.includes(network.login.sessionToken) && !/fixture-claim-|fixture-signature-|membershipCheck|eyJ[\w-]+\./.test(output),
        "The CLI exposed private sign-in data");
      assert.deepEqual(network.violations, []);
      assert.equal(yield* fs.exists(paths.accountPublicKeyFile), false);
      return result;
    };
    const login = function* (args: readonly string[]) {
      const result = yield* run(args);
      const exchange = requests.splice(0);
      assert.equal(exchange.length, 2);
      assert.deepEqual(exchange[0], { _tag: "StartSignIn", bindAttempt: true, requireOrganizationKeys: true });
      assert(exchange[1]?._tag === "AwaitSignIn" && exchange[1].attemptId);
      assert.deepEqual(network.calls.slice(0, 2), ["open", "signInRequests:claim"]);
      assert(result.stdout.startsWith("Sign in to Jive with your passkey at " + network.loginUrl + "\n"));
      return result;
    };
    const signedOut = function* () {
      assert.equal(yield* fs.exists(paths.sessionFile), false);
      assert.deepEqual(yield* fs.readDirectory(paths.sshDirectory), []);
      assert.deepEqual(yield* run(["user", "whoami"]), {
        exitCode: 3, stdout: "", stderr: "ERROR: You are not logged in\nERROR: Fix: Run `jive login`\n",
      });
      assert.deepEqual(requests.splice(0), [{ _tag: "WhoAmI", includeOrganizations: true }]);
      assert.deepEqual(network.calls, []);
    };

    const signedIn = yield* login(["user", "login"]);
    assert.equal(signedIn.exitCode, 0, signedIn.stderr);
    assert.equal(signedIn.stderr, "");
    assert(signedIn.stdout.includes("Signed in to Jive as tester; the session ends "));
    assert.equal(network.calls.filter(call => call === "ssh:publicKey").length, network.keys.length);
    // Check publication before whoami has any opportunity to refresh the files.
    assert.equal(yield* fs.exists(paths.sessionFile), true);
    assert.deepEqual((yield* fs.readDirectory(paths.sshDirectory)).sort(), ["dance.pub", "studio.pub"]);
    for (const key of network.keys) {
      const file = path.join(paths.sshDirectory, key.organization + ".pub");
      assert.equal((yield* fs.lstat(file)).type, "File");
      assert.equal(yield* fs.readFileString(file), key.publicKey + "\n");
    }

    assert.deepEqual(yield* run(["user", "whoami"]), {
      exitCode: 0, stdout: "tester\n\nOrganizations\n  dance\n  studio\n", stderr: "",
    });
    assert.deepEqual(requests.splice(0), [{ _tag: "WhoAmI", includeOrganizations: true }]);
    assert.equal(network.calls[0], "sessions:renew");
    assert(network.calls.includes("organizations:list"));

    assert.deepEqual(yield* run(["user", "logout"]), {
      exitCode: 0, stdout: "Signed out of Jive on this machine\n", stderr: "",
    });
    assert.deepEqual(requests.splice(0), [{ _tag: "SignOutAndConfirm" }]);
    assert.deepEqual(network.calls, []);
    yield* signedOut();

    network.fault = "directory";
    const failed = yield* login(["login"]);
    assert.equal(failed.exitCode, 1);
    assert(!failed.stdout.includes("Signed in to Jive"));
    assert(failed.stderr.includes("Sign-in did not finish: Could not confirm the organization SSH public keys for this sign-in."));
    assert.deepEqual(network.calls.slice(2), ["accounts:me", "organizations:list"]);
    yield* signedOut();
  }),
  e.Effect.updateService(modules.extensionDaemon, (service): IExtensionDaemon => ({
    *answerLine(input) {
      assert(input.isInstalledJive);
      const { requestId, request } = decodeRequest(input.line);
      requests.push(request);
      const answer = yield* service.answerLine(input);
      assert.equal(answer.requestId, requestId);
      return answer;
    },
  })),
  e.Effect.scoped,
  e.Effect.provide(OrganizationKeyDirectoryLayer),
  e.Effect.provide(daemon),
  e.Effect.provideService(FetchHttpClient.Fetch, network.fetchLogin),
  e.Effect.provideService(e.References.MinimumLogLevel, "None"),
));
