import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import * as path from "node:path";
import { TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { serveExtensionDaemon } from "@/modules/extension-daemon/socket-server";
import { DaemonLayer } from "@/modules/runtime";
import { binding, firstPage, lastPage, ObjectStoreFixture, spec } from "./installed-operators.object-store";

// Run only the API socket. The unmodified peer check looks for jive beside this private Bun executable.
const home = homedir();
if (process.env["CI"] !== "true" || home !== process.cwd() || path.dirname(process.execPath) !== home) {
  throw new Error("Expected the private installed CLI fixture");
}
const bucketScenario = process.argv[2] === "object-store";
const fixture = new ObjectStoreFixture();
if (bucketScenario) fixture.role = "member";
const org = ["org", "acme"];
const connector = [...org, "connector"];
const resource = [...org, "resource"];
const site = [...resource, "git-host.site"];
const task = [...org, "workflow", "release", "task"];
const namedList = [...org, "workflow", "list"];

await e.Effect.runPromise(e.pipe(
  e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const sessions = yield* modules.session;
    const installed = path.join(home, TOOL_NAME);
    const run = function* ({ args, command = installed, exitCode = 0 }: {
      readonly args: readonly string[]; readonly command?: string; readonly exitCode?: number | "unsupported";
    }) {
      const result = yield* os.spawnProcess({
        command, args, cwd: home, env: { HOME: home, TMPDIR: home, CI: "true", PATH: home }, timeoutMs: 15_000,
      });
      const output = result.stdout + result.stderr;
      assert(!output.includes(fixture.session.sessionToken) && !/membershipCheck|private diagnostic|eyJ[\w-]+\./.test(output),
        "The CLI exposed private session or server data");
      if (bucketScenario) {
        assert(!/private-download|X-Amz-Signature|fixture-private-signature/.test(output), "The CLI exposed a signed URL");
        assert(!output.includes(binding.instance) && !/store:(first|second)/.test(output), "The CLI exposed the binding");
        if (exitCode !== 0) assert(!output.includes("releases/") && !output.includes(firstPage.cursor), "The CLI exposed bucket data");
      }
      if (exitCode === "unsupported") {
        assert(result.exitCode === 1 || result.exitCode === 2, args.join(" "));
        assert.match(result.stderr, /unavailable|does not (support|declare)/);
      } else assert.equal(result.exitCode, exitCode, args.join(" "));
      if (exitCode === 0) assert.equal(result.stderr, "");
      else assert.equal(result.stdout, "");
      return output;
    };
    const complete = function* (words: readonly string[]) {
      const output = yield* run({ args: ["--compgen", ...words, ""] });
      return output.split("\n").filter(Boolean).map(line => line.split("\t")[0]);
    };
    // Exercise focused help before the first sign-in, with no daemon socket.
    const bucket = [...resource, "object-store.build-artifacts"];
    if (bucketScenario) {
      assert.match(yield* run({ args: [...bucket, "-h"] }), /Choices:\n  listObjects\n$/);
      const listing = yield* run({ args: [...bucket, "listObjects", "--help"] });
      assert.match(listing, /--input <json>/);
      assert.match(listing, /prefix \(required string\)/);
      assert.match(listing, /cursor \(optional string\)/);
    } else {
      const choices = yield* run({ args: [...site, "--help"] });
      assert.match(choices, /Choices:\n  get\n$/);
      assert.doesNotMatch(choices, /provision/);
      const denied = yield* run({ args: [...site, "provision", "--help"] });
      assert.match(denied, /does not support that operation/);
      assert.doesNotMatch(denied, /--input <json>/);
      assert.match(yield* run({ args: [...site, "get", "-h"] }), /No input is required/);
    }
    assert.deepEqual(fixture.history, []);
    yield* sessions.adopt(fixture.session);
    yield* serveExtensionDaemon(jiveHomePaths(home).daemonSocket);

    if (bucketScenario) {
      const list = [...bucket, "listObjects", "--input"];
      const input = { prefix: "releases/" };
      const args = [...list, JSON.stringify(input)];
      const operation = (input: e.Schema.JsonObject) => ({
        path: "namedResources:call", request: { _tag: "Operation", binding, operation: "listObjects", input },
      });
      const dispatched = () => fixture.commands.filter(call =>
        call.path !== "namedResources:index" || !e.Equal.equals(call.request, { _tag: "Index" }));

      assert.deepEqual(yield* complete(resource), ["object-store.build-artifacts"]);
      assert.deepEqual(yield* complete(bucket), ["listObjects"]);
      assert.deepEqual(dispatched(), []);
      const probe = { path: "namedResources:call", request: { _tag: "Support", operation: "Operation" } };
      const calls = () => fixture.calls.filter(call => call.path === "namedResources:call");
      assert.deepEqual(calls(), [probe]);
      const page = yield* run({ args });
      assert.equal(page, JSON.stringify(firstPage) + "\n");
      assert.deepEqual(calls(), [probe, probe, operation(input)]);
      const { cursor } = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Struct({ cursor: e.Schema.String })))(page);
      const next = yield* run({ args: [...list, JSON.stringify({ ...input, cursor })] });
      assert.equal(next, JSON.stringify(lastPage) + "\n");
      const pages = [operation(input), operation({ ...input, cursor: firstPage.cursor })];
      assert.deepEqual(calls(), [probe, probe, pages[0], probe, pages[1]]);
      assert.deepEqual(dispatched(), pages);

      for (const invalid of [{ prefix: 5 }, { ...input, cursor: 5 }, { ...input, connection: "store:first" }]) {
        assert.match(yield* run({ args: [...list, JSON.stringify(invalid)], exitCode: 2 }), /input/i);
      }
      for (const { name, value } of [
        { name: "create", value: { spec } }, { name: "remove", value: {} },
        { name: "getObject", value: { key: "releases/one.zip" } }, { name: "provision", value: {} },
      ]) {
        yield* run({ args: [...bucket, name, "--input", JSON.stringify(value)], exitCode: "unsupported" });
      }
      fixture.registered = false;
      assert.deepEqual(yield* complete(resource), []);
      assert.deepEqual(yield* complete(bucket), []);
      assert.match(yield* run({ args, exitCode: 1 }), /could not confirm/);
      fixture.registered = true;
      fixture.live = false;
      assert.deepEqual(yield* complete(bucket), []);
      assert.match(yield* run({ args, exitCode: 1 }), /could not confirm/);
      fixture.live = true;
      fixture.fault = "unsupported Operation";
      assert.deepEqual(yield* complete(bucket), []);
      assert.match(yield* run({ args, exitCode: 1 }), /does not support/);
      assert.deepEqual(dispatched(), pages);

      fixture.fault = "grant lost";
      assert.match(yield* run({ args, exitCode: 1 }), /could not confirm/);
      assert.deepEqual(dispatched(), [...pages, operation(input)]);
      fixture.fault = "";
      fixture.malformed = true;
      assert.match(yield* run({ args, exitCode: 1 }), /could not confirm/);
      assert.deepEqual(dispatched(), [...pages, operation(input), operation(input)]);
      assert.deepEqual(fixture.violations, []);
      return;
    }

    const help = yield* run({ args: [...org, "--help"] });
    for (const name of ["connector", "resource", "workflow"]) assert(help.includes("  " + name));
    assert.match(yield* run({ args: [...connector, "install", "--help"] }), /choose the resource types/);
    assert.match(yield* run({ args: [...connector, "uninstall", "--help"] }), /installed mount name/);
    assert.match(yield* run({ args: [...site, "get", "--help"] }), /--input <value>/);
    const workflowHelp = yield* run({ args: [...namedList, "get", "--help"] });
    assert.match(workflowHelp, /Usage: jive org acme workflow list get \[flags\]/);
    assert.match(workflowHelp, /show the registered workflow graph and version/);
    assert.match(yield* run({ args: [...namedList, "task", "-h"] }), /Usage: jive org acme workflow list task <choice>/);
    assert.match(yield* run({ args: [...namedList, "task", "task-1", "notes", "-h"] }),
      /Usage: jive org acme workflow list task task-1 notes \[flags\]/);
    assert.equal(yield* run({ args: ["--compgen", ...namedList, "get", "--h"] }), "--help\tShow this help\n");
    assert.equal(yield* run({ args: ["--compgen", ...namedList, "task", "task-1", "-"] }), "--help\n-h\n");
    assert.deepEqual(yield* complete([...namedList, "task", "task-1"]), ["get", "notes"]);
    yield* run({ args: [...namedList, "task", "create", "--fields", "{}"], exitCode: 2 });
    yield* run({ args: [...namedList, "task", "task-1", "move-to", "review"], exitCode: 2 });
    assert.equal(fixture.history.length, 0);
    assert.equal(fixture.calls.length, 0);
    for (const prefix of [[], ["user"]]) {
      const login = yield* run({ args: [...prefix, "login", "--help"] });
      assert.match(login, /account's public key/);
      assert.match(login, /--cicd/);
    }
    assert.match(yield* run({ args: ["init", "--help"] }), /Account Profile/);
    assert.match(yield* run({ args: ["load", "team", "--help"] }), /jive load team <repo>/);
    assert.deepEqual(yield* complete(["pkg"]), ["create", "on", "unload"]);
    assert.match(yield* run({ args: ["pkg", "load", "--help"], exitCode: 2 }), /Unknown command 'load'/);

    // Identical bytes and the right name in a different installation give no authority.
    const other = path.join(home, "other", TOOL_NAME);
    yield* fs.makeDirectory(path.dirname(other));
    yield* fs.copyFile(installed, other);
    yield* fs.chmod(other, 0o755);
    assert.equal(yield* run({ command: other, args: ["--compgen", ...connector, "install", ""] }), "");
    assert.deepEqual(fixture.history, []);

    assert.deepEqual(yield* complete(["org"]), ["acme"]);
    assert.match(yield* run({ args: [...connector, "--help"] }), /Choices:\n  install\n  list\n  uninstall\n/);
    assert.deepEqual(yield* complete(connector), ["install", "list", "uninstall"]);
    assert.deepEqual(yield* complete([...connector, "install"]), ["github"]);
    assert.deepEqual(yield* complete([...connector, "uninstall"]), ["forge"]);
    assert.match(yield* run({ args: [...resource, "--help"] }), /Choices:\n  git-host\.site\n/);
    assert.deepEqual(yield* complete(resource), ["git-host.site"]);
    assert.deepEqual(yield* complete(site), ["get"]);
    assert.deepEqual(yield* complete(task), ["list", "task-1"]);
    assert.deepEqual(yield* complete([...task, "task-1"]), ["get", "notes"]);
    yield* run({ args: [...task, "create", "--fields", "{}"], exitCode: 2 });
    yield* run({ args: [...task, "task-1", "move-to", "review"], exitCode: 2 });
    assert.equal(fixture.calls.some(call => call.path === "workflows:writeTask"), false);
    assert.deepEqual(fixture.commands.map(call => call.path), [
      "dependencies:connectorIndex", "dependencies:connectorIndex",
      "namedResources:index", "namedResources:index", "namedResources:index",
    ]);

    // A supported index is not an approval. A missing terminal cannot select defaults.
    const install = [...connector, "install", "github"];
    const uninstall = [...connector, "uninstall", "forge"];
    const get = [...site, "get"];
    assert.match(yield* run({ args: install, exitCode: 1 }), /requires a terminal/);
    fixture.fault = "unsupported Uninstall";
    assert.deepEqual(yield* complete(connector), ["install", "list"]);
    assert.deepEqual(yield* complete([...connector, "uninstall"]), []);
    assert.match(yield* run({ args: uninstall, exitCode: 1 }), /does not support/);
    fixture.fault = "unsupported dependencies:changeConnector";
    assert.deepEqual(yield* complete([...connector, "install"]), []);
    assert.match(yield* run({ args: install, exitCode: 1 }), /does not support/);
    fixture.fault = "unsupported GetRepository";
    assert.deepEqual(yield* complete(site), []);
    assert.match(yield* run({ args: get, exitCode: 1 }), /does not support/);
    fixture.fault = "wrong version";
    assert.deepEqual(yield* complete(resource), []);
    assert.match(yield* run({ args: get, exitCode: 1 }), /does not support/);
    assert.equal(fixture.commands.some(call => call.path === "namedResources:call"), false);
    assert.equal(fixture.commands.some(call => call.path === "dependencies:changeConnector"), false);

    fixture.fault = "";
    assert.equal(yield* run({ args: uninstall }), "");
    fixture.role = "member";
    assert.deepEqual(yield* complete(connector), ["list"]);
    assert.match(yield* run({ args: uninstall, exitCode: 1 }), /could not confirm/);
    assert.deepEqual(fixture.commands.filter(call => call.path === "dependencies:changeConnector"), [{
      path: "dependencies:changeConnector", request: { _tag: "Uninstall", name: "acme", revision: "revision-1", mount: "forge" },
    }]);
    assert.equal(yield* run({ args: get }),
      '{"id":"team/web","organization":"Team","name":"Web","immutableId":"42","ownerImmutableId":"17"}\n');
    fixture.live = false;
    assert.match(yield* run({ args: get, exitCode: 1 }), /could not confirm/);
    assert.equal(fixture.commands.filter(call => call.path === "namedResources:call").length, 2);

    yield* sessions.forget();
    fixture.live = true;
    fixture.role = "owner";
    const before = fixture.history.length;
    assert.deepEqual(yield* complete(resource), []);
    assert.match(yield* run({ args: get, exitCode: 1 }), /could not confirm/);
    assert.match(yield* run({ args: install, exitCode: 1 }), /could not confirm/);
    assert.equal(fixture.history.length, before);
    assert.deepEqual(fixture.violations, []);
  }),
  e.Effect.scoped,
  e.Effect.provide(DaemonLayer),
  e.Effect.provide(OSPlatformImpl.Layer),
  e.Effect.provide(BunServices.layer),
  e.Effect.provideService(FetchHttpClient.Fetch, bucketScenario ? fixture.fetchBucket : fixture.fetch),
  e.Effect.provideService(e.References.MinimumLogLevel, "None"),
));
