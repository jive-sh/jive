import * as e from "effect";
import { chmodSync, rmSync } from "node:fs";
import * as path from "node:path";
import { installedCommandPath, NATIVE_HOST_COMMAND_NAME } from "@/constants";
import { modules, type Module } from "@/modules";
import { getPeerPidFromFd, resolveCallerChainUnix } from "@/modules/caller-chain/peer-process";
import { fileIdentity, peerIsInstalledJive, peerIsInstalledSkillSync, peerProgramOfPid } from "@/modules/caller-chain/peer-program";
import { programNamesOf } from "@/modules/caller-chain/program-names";
import type { SignInCaller } from "@/modules/jive-server/interface";
import { OrganizationAgentOwner } from "@/modules/signing-agent/organization-peer";
import type { DaemonPeer } from "./interface";
import { ResponseEnvelope } from "./protocol";
import { SocketReplies } from "./socket-replies";

const encodeResponseLine = e.Schema.encodeSync(e.Schema.fromJsonString(ResponseEnvelope));

/** Legacy SignOut comes through the extension's installed relay, a different command in the same binary. */
function peerIsInstalledNativeHost(fd: unknown): boolean {
  if (typeof fd !== "number") return false;
  try {
    const peer = peerProgramOfPid(getPeerPidFromFd(fd));
    if (path.basename(peer.argument0) !== NATIVE_HOST_COMMAND_NAME) return false;
    const host = fileIdentity(installedCommandPath(process.execPath, NATIVE_HOST_COMMAND_NAME));
    return peer.executable.device === host.device && peer.executable.inode === host.inode;
  } catch {
    return false;
  }
}

/**
 * The program on the socket's other end and its ancestors, by name; a chain the kernel won't give is named as such.
 * Bun's socket carries its file descriptor as `fd`, which its type declarations leave out.
 */
function callerOf(socket: object): SignInCaller {
  const fd: unknown = Reflect.get(socket, "fd");
  if (typeof fd !== "number") return { programs: ["an unidentified program"] };
  try {
    return { programs: programNamesOf(resolveCallerChainUnix(fd).map(({ command }) => command)) };
  } catch {
    return { programs: ["an unidentified program"] };
  }
}

/**
 * Serves the extension daemon on a unix socket until the scope closes, then removes the socket: newline-delimited
 * JSON, one response line per request line, answered in the order each connection sent them. Any process running
 * as the socket owner can connect. The daemon uses the peer identity captured at connection time to restrict
 * sensitive requests to the installed CLI, native host or skill-sync daemon as appropriate.
 */
export const serveExtensionDaemon = (socketPath: string, isInstalledJive: (fd: unknown) => boolean = peerIsInstalledJive): e.Effect.Effect<void, string, Module.extensionDaemon | e.Scope.Scope> =>
  e.Effect.gen(function* () {
    const daemon = yield* modules.extensionDaemon;
    const context = yield* e.Effect.context<never>();
    const run = e.Effect.runPromiseWith(context);
    const parent = yield* e.Effect.scope;
    const closeAgent = (peer: DaemonPeer | undefined) => {
      const owner = peer?.organizationAgentOwner;
      if (owner) void run(e.Scope.close(owner.scope, e.Exit.void)).catch(() => undefined);
    };
    // The kernel's limit on a unix socket path, terminator included (`sun_path`): 104 bytes on macOS, 108 on Linux.
    const limit = process.platform === "darwin" ? 104 : 108;
    if (Buffer.byteLength(socketPath) >= limit) {
      return yield* e.Effect.fail(`cannot listen on ${socketPath}: a unix socket path must be under ${limit} bytes on this system`);
    }

    yield* e.Effect.acquireRelease(
      e.Effect.try({
        try: () => {
          rmSync(socketPath, { force: true });
          const listener = Bun.listen<{ decoder: TextDecoder; received: string; replies: SocketReplies; peer: DaemonPeer }>({
            unix: socketPath,
            socket: {
              open(socket) {
                // Read at connect, while the peer is surely alive, from the kernel's record of who connected.
                const fd: unknown = Reflect.get(socket, "fd");
                const owner = OrganizationAgentOwner.connected({ fd, parent });
                const peer = {
                  caller: callerOf(socket),
                  isInstalledJive: isInstalledJive(fd),
                  isInstalledNativeHost: peerIsInstalledNativeHost(fd),
                  isInstalledSkillSync: peerIsInstalledSkillSync(fd),
                  ...(e.Option.isSome(owner) ? { organizationAgentOwner: owner.value } : {}),
                };
                socket.data = { decoder: new TextDecoder(), received: "", replies: new SocketReplies(socket), peer };
              },
              data(socket, chunk) {
                // Streaming, so a character split across chunks decodes whole.
                socket.data.received += socket.data.decoder.decode(chunk, { stream: true });
                let newline: number;
                while ((newline = socket.data.received.indexOf("\n")) >= 0) {
                  const line = socket.data.received.slice(0, newline).trim();
                  socket.data.received = socket.data.received.slice(newline + 1);
                  if (line === "") continue;
                  const { replies, peer } = socket.data;
                  replies.enqueue((signal) => run(
                    e.Effect.map(e.Effect.gen(() => daemon.answerLine({ line, ...peer })), encodeResponseLine),
                    { signal },
                  ));
                }
              },
              drain(socket) {
                socket.data.replies.drain();
              },
              close(socket) {
                closeAgent(socket.data?.peer);
                socket.data?.replies.close();
              },
              error(socket) {
                closeAgent(socket.data?.peer);
                // Bun also calls error if open threw before assigning the connection state.
                if (socket.data === undefined) socket.terminate();
                else socket.data.replies.error();
              },
            },
          });
          chmodSync(socketPath, 0o600);
          return listener;
        },
        catch: (cause) => `could not listen on ${socketPath}: ${String(cause)}`,
      }),
      (listener) => e.Effect.sync(() => {
        listener.stop(true);
        rmSync(socketPath, { force: true });
      }),
    );
    yield* e.Effect.log(`Listening on ${socketPath}`);
  });
