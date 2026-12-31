import * as e from "effect";
import { chmodSync, rmSync } from "node:fs";
import { modules, type Module } from "@/modules";
import { getPeerPidFromFd } from "@/modules/caller-chain/peer-process";
import { peerIdentity, peerIsInstalledJive, peerIsInstalledSkillSync } from "@/modules/caller-chain/peer-program";
import { executableNamesOf } from "@/modules/caller-chain/program-names";
import type { CheckInstalledPeer, IExtensionDaemon } from "./interface";
import { ResponseEnvelope } from "./protocol";

const encodeResponseLine = e.Schema.encodeSync(e.Schema.fromJsonString(ResponseEnvelope));

type Peer = Omit<Parameters<IExtensionDaemon["answerLine"]>[0], "line">;
export type VerifyCommand = (fd: number, command: Parameters<CheckInstalledPeer>[0]) => boolean;

/** Whether the program on the other end of the socket is the installed one of that name. */
export const verifyCommand: VerifyCommand = (fd, command) => (command === "jive" ? peerIsInstalledJive(fd) : peerIsInstalledSkillSync(fd));

/** Only privileged requests may read argv[0]. Recheck the original peer on both sides of that lookup. */
export function connectionCheck(readIdentity: () => string, verify: CheckInstalledPeer): CheckInstalledPeer {
  const identity = e.Option.liftThrowable(readIdentity);
  const maybeOriginal = identity();
  return (command) => {
    const unchanged = () => e.Option.isSome(maybeOriginal) && e.Option.contains(identity(), maybeOriginal.value);
    return unchanged() && verify(command) && unchanged();
  };
}

function peerOf(socket: object, verify: VerifyCommand): Peer {
  // Bun exposes the socket descriptor at runtime only.
  const fd: unknown = Reflect.get(socket, "fd");
  if (typeof fd !== "number") return { caller: { executableNames: [] }, isInstalled: () => false };
  const isInstalled = connectionCheck(
    () => peerIdentity(fd),
    (command) => verify(fd, command),
  );
  const names = e.Option.liftThrowable(() => executableNamesOf(getPeerPidFromFd(fd)));
  return { caller: { executableNames: e.Option.getOrElse(names(), () => []) }, isInstalled };
}

/**
 * Serves `jive-daemon`'s API on a unix socket until the scope closes, then removes the socket: newline-delimited
 * JSON, one response line per request line, answered in the order each connection sent them. The socket is owner-only.
 * Any process of that user can connect. Only the verified command can receive a credential.
 */
export const serveExtensionDaemon = (
  socketPath: string,
  verify: VerifyCommand = verifyCommand,
): e.Effect.Effect<void, string, Module.extensionDaemon | e.Scope.Scope> =>
  e.Effect.gen(function* () {
    const daemon = yield* modules.extensionDaemon;
    const context = yield* e.Effect.context<never>();
    // A request still being answered when its connection closes is interrupted: a held wait ends with its caller.
    const answer = (input: Parameters<IExtensionDaemon["answerLine"]>[0], signal: AbortSignal) =>
      e.Effect.runPromiseWith(context)(
        e.Effect.map(
          e.Effect.gen(() => daemon.answerLine(input)),
          encodeResponseLine,
        ),
        { signal },
      );
    // The kernel's limit on a unix socket path, terminator included (`sun_path`): 104 bytes on macOS, 108 on Linux.
    const limit = process.platform === "darwin" ? 104 : 108;
    if (Buffer.byteLength(socketPath) >= limit) {
      return yield* e.Effect.fail(`cannot listen on ${socketPath}: a unix socket path must be under ${limit} bytes on this system`);
    }

    yield* e.Effect.acquireRelease(
      e.Effect.try({
        try: () => {
          rmSync(socketPath, { force: true });
          const listener = Bun.listen<{ decoder: TextDecoder; received: string; answered: Promise<void>; peer: Peer; closed: AbortController }>({
            unix: socketPath,
            socket: {
              open(socket) {
                socket.data = {
                  decoder: new TextDecoder(),
                  received: "",
                  answered: Promise.resolve(),
                  peer: peerOf(socket, verify),
                  closed: new AbortController(),
                };
              },
              close(socket) {
                socket.data.closed.abort();
              },
              data(socket, chunk) {
                // Streaming, so a character split across chunks decodes whole.
                socket.data.received += socket.data.decoder.decode(chunk, { stream: true });
                let newline: number;
                while ((newline = socket.data.received.indexOf("\n")) >= 0) {
                  const line = socket.data.received.slice(0, newline).trim();
                  socket.data.received = socket.data.received.slice(newline + 1);
                  if (line === "") continue;
                  const { closed } = socket.data;
                  socket.data.answered = socket.data.answered.then(async () => {
                    if (closed.signal.aborted) return;
                    const maybeAnswered = await answer({ line, ...socket.data.peer }, closed.signal).then(
                      (response) => e.Option.some(response),
                      // Only an interrupted request fails here: its connection closed, so nobody waits for its answer.
                      () => e.Option.none<string>(),
                    );
                    if (e.Option.isSome(maybeAnswered) && !closed.signal.aborted) socket.write(`${maybeAnswered.value}\n`);
                  });
                }
              },
            },
          });
          chmodSync(socketPath, 0o600);
          return listener;
        },
        catch: (cause) => `could not listen on ${socketPath}: ${String(cause)}`,
      }),
      (listener) =>
        e.Effect.sync(() => {
          listener.stop(true);
          rmSync(socketPath, { force: true });
        }),
    );
    yield* e.Effect.log(`Listening on ${socketPath}`);
  });
