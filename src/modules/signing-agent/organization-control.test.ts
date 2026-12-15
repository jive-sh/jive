import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { SIGNING_COMMAND_NAME, SSH_COMMAND_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { relayDecision } from "@/modules/extension-daemon/native-messaging/relay";
import { PROTOCOL_VERSION, RequestEnvelope } from "@/modules/extension-daemon/protocol";
import { invocationSocket, organizationAgentClient } from "./organization-client";
import { agentRefusal, organizationResponse } from "./organization-daemon";
import { matchingProgram, wrapperFor } from "./organization-peer";
import { OpenOrganizationAgent, type OrganizationUse } from "./organization-protocol";
import { sshString } from "./protocol";

const selection = { accountId: "person1", organizationId: "org1", organization: "acme" };
const keyBlob = e.Bytes.concat([sshString(Buffer.from("ssh-ed25519")), sshString(new Uint8Array(32).fill(7))]);
const key = {
  ...selection, _tag: "OrganizationAgentKey", generation: 7,
  publicKey: "ssh-ed25519 " + Buffer.from(keyBlob).toString("base64"),
} as const;

const useFor = (homeDirectory: string) => ({
  ...selection, publicKeyFile: jiveHomePaths(homeDirectory).sshDirectory + "/acme.pub",
  _tag: "SignFile", namespace: "file", digest: "01".repeat(64),
} as const);

test("an installed wrapper needs both its executable and command, and a purpose-matched child", () => {
  const installed = { device: 1n, inode: 2n };
  const command = SIGNING_COMMAND_NAME;
  const peer = { executable: installed, argument0: "/some path/" + command };
  expect(matchingProgram({ installed, command, peer })).toBe(true);
  expect(matchingProgram({ installed, command, peer: { ...peer, argument0: "jive-native-host" } })).toBe(false);
  expect(matchingProgram({ installed, command, peer: { ...peer, executable: { ...installed, inode: 3n } } })).toBe(false);
  expect(matchingProgram({ installed, command, peer: { ...peer, executable: { ...installed, device: 2n } } })).toBe(false);
  const file = useFor("/home/user");
  expect(wrapperFor(file)).toBe(SIGNING_COMMAND_NAME);
  expect(wrapperFor({ ...selection, _tag: "Ssh", user: "dev", host: "host.invalid", port: 22, publicKeyFile: file.publicKeyFile }))
    .toBe(SSH_COMMAND_NAME);
});

test("no browser or unverified peer can read organization keys or issue a scoped socket", async () => {
  const homeDirectory = "/home/user";
  const requests = [
    { _tag: "ReadOrganizationAgentKey", organization: "acme" },
    { _tag: "OpenOrganizationAgent", generation: key.generation, use: useFor(homeDirectory) },
  ] as const;
  let accessed = false;
  const unexpected = function* (): Generator<never, never> {
    accessed = true;
    throw new Error("The peer cannot access a personal session");
  };
  for (const request of requests) {
    const line = JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId: "r1", request });
    expect(relayDecision(line)._tag).toBe("Refuse");
    for (const identity of [
      { isInstalledJive: true }, { isInstalledJive: false, isInstalledSkillSync: true },
      { isInstalledJive: false, isInstalledNativeHost: true }, { isInstalledJive: false },
    ]) {
      const result = await e.Effect.runPromise(organizationResponse({
        homeDirectory, request, peer: { ...identity, caller: { programs: [SIGNING_COMMAND_NAME] } },
        server: { readRegisteredRepositories: unexpected },
        sessions: { readCurrent: unexpected, checkWithServer: unexpected, isCurrent: unexpected, currentOrganizationKey: unexpected },
      }).pipe(e.Effect.provide(BunServices.layer)));
      expect(result).toEqual(agentRefusal);
    }
  }
  expect(accessed).toBe(false);
});

test("direct requests have no repository selectors and cannot smuggle an identity, a socket or a Git namespace", () => {
  const decode = e.Schema.decodeUnknownOption(OpenOrganizationAgent, { onExcessProperty: "error" });
  const file = useFor("/home/user");
  const request = { _tag: "OpenOrganizationAgent", generation: 7, use: file };
  expect(e.Option.isSome(decode(request))).toBe(true);
  for (const addition of [
    { namespace: "git" }, { namespace: "file\0git" }, { digest: "00" }, { connectionId: "forge:work" },
    { isInstalledJive: true }, { socketPath: "/user/agent" }, { sessionToken: "unexpected" },
    { JIVE_SSH_ORG: "other" }, { operation: "push" },
  ]) expect(e.Option.isNone(decode({ ...request, use: { ...file, ...addition } }))).toBe(true);
});

test("the client accepts just a private invocation socket under this Jive home", () => {
  const homeDirectory = "/home/user";
  const { jiveHome, agentSocket, daemonSocket } = jiveHomePaths(homeDirectory);
  expect(invocationSocket({ homeDirectory, socketPath: jiveHome + "/a-random/s" })).toBe(true);
  for (const socketPath of [
    agentSocket, daemonSocket, jiveHome + "/a-random/../a-other/s", jiveHome + "/a-random//s",
    jiveHome + "/a-random/s/.", "/other/.jive/a-random/s", "a-test/s",
  ]) expect(invocationSocket({ homeDirectory, socketPath })).toBe(false);
});

const decodeLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(RequestEnvelope), { onExcessProperty: "error" });

test("the client projects the exact selected use, holds the control connection and refuses stale or substituted answers", async () => {
  await e.Effect.runPromise(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const homeDirectory = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".jc-" });
    const { jiveHome, daemonSocket, agentSocket } = jiveHomePaths(homeDirectory);
    const directory = jiveHome + "/a-fixture";
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.chmod(jiveHome, 0o700);
    yield* fs.chmod(directory, 0o700);
    const socketPath = directory + "/s";
    const use: OrganizationUse = useFor(homeDirectory);
    const request = { _tag: "OpenOrganizationAgent" as const, generation: key.generation, use };
    const seen = new Array<typeof RequestEnvelope.Type>();
    const closed = yield* e.Deferred.make<void>();
    let stale = false;
    let suppliedPath = socketPath;
    yield* e.Effect.acquireRelease(
      e.Effect.sync(() => Bun.listen({ unix: socketPath, socket: { data(socket) { socket.terminate(); } } })),
      listener => e.Effect.sync(() => listener.stop(true)),
    );
    yield* fs.chmod(socketPath, 0o600);
    yield* e.Effect.acquireRelease(
      e.Effect.sync(() => Bun.listen<{ line: string; id: string }>({
        unix: daemonSocket,
        socket: {
          open(socket) { socket.data = { line: "", id: "" }; },
          data(socket, chunk) {
            socket.data.line += Buffer.from(chunk).toString();
            if (!socket.data.line.endsWith("\n")) return;
            const envelope = decodeLine(socket.data.line);
            if (e.Option.isNone(envelope)) return socket.terminate();
            const { requestId, request } = envelope.value;
            socket.data.id = requestId;
            seen.push(envelope.value);
            const response = request._tag === "ReadOrganizationAgentKey" ? key :
              { _tag: "OrganizationAgentOpened", socketPath: suppliedPath };
            socket.write(JSON.stringify({ requestId: stale ? "stale" : requestId, response }) + "\n");
          },
          close(socket) {
            if (socket.data.id === seen[1]?.requestId) e.Deferred.doneUnsafe(closed, e.Effect.void);
          },
        },
      })),
      listener => e.Effect.sync(() => listener.stop(true)),
    );
    yield* fs.chmod(daemonSocket, 0o600);
    const client = organizationAgentClient(homeDirectory);
    expect(yield* client.currentKey("acme")).toEqual(key);
    yield* e.Effect.scoped(e.Effect.gen(function* () {
      const response = yield* client.open(request);
      expect(response).toEqual({ _tag: "OrganizationAgentOpened", socketPath });
      expect(seen[1]?.request).toEqual(request);
      expect(seen[0]?.requestId).not.toBe(seen[1]?.requestId);
      expect(yield* e.Deferred.isDone(closed)).toBe(false);
    }));
    yield* e.Effect.timeout(e.Deferred.await(closed), "3 seconds");
    stale = true;
    expect(yield* e.Effect.result(e.Effect.gen(() => client.currentKey("acme")))).toEqual(e.Result.fail("Refused"));
    stale = false;
    suppliedPath = agentSocket;
    expect(yield* e.Effect.result(e.Effect.gen(() => client.open(request)))).toEqual(e.Result.fail("Refused"));
    const other = jiveHome + "/a-other";
    yield* fs.makeDirectory(other, { mode: 0o700 });
    suppliedPath = other + "/s";
    yield* fs.symlink(socketPath, suppliedPath);
    expect(yield* e.Effect.result(e.Effect.gen(() => client.open(request)))).toEqual(e.Result.fail("Refused"));
  }).pipe(e.Effect.scoped, e.Effect.provide(BunServices.layer)));
});
