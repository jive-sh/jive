import * as e from "effect";
import { chmodSync, rmSync } from "node:fs";
import { modules, type Module } from "@/modules";
import { frame, takeMessages } from "./protocol";

type OpenConnection = (peer: { readonly fd: unknown; readonly signal: AbortSignal }) =>
  (message: Uint8Array) => Promise<Uint8Array>;

interface Connection {
  readonly answer: ReturnType<OpenConnection>;
  readonly abort: AbortController;
  received: Uint8Array;
  answered: Promise<void>;
}

/**
 * Serves the signing agent on a unix socket until the scope closes, then removes the socket. Each connection's
 * messages are answered in the order they arrived, as the SSH agent protocol requires. The socket is the owner's
 * only, so only this user's processes can ask it to sign.
 */
export const serveSigningAgent = (socketPath: string, open?: OpenConnection): e.Effect.Effect<void, string, Module.signingAgent | e.Scope.Scope> =>
  e.Effect.gen(function* () {
    const agent = yield* modules.signingAgent;
    const context = yield* e.Effect.context<never>();
    const answer = (message: Uint8Array) => e.Effect.runPromiseWith(context)(e.Effect.gen(() => agent.answer(message)));
    // The kernel's limit on a unix socket path, terminator included (`sun_path`): 104 bytes on macOS, 108 on Linux.
    const limit = process.platform === "darwin" ? 104 : 108;
    if (Buffer.byteLength(socketPath) >= limit) {
      return yield* e.Effect.fail(`cannot listen on ${socketPath}: a unix socket path must be under ${limit} bytes on this system`);
    }

    yield* e.Effect.acquireRelease(
      e.Effect.try({
        try: () => {
          rmSync(socketPath, { force: true });
          const listener = Bun.listen<Connection>({
            unix: socketPath,
            socket: {
              open(socket) {
                const abort = new AbortController();
                const respond = open ? open({ fd: Reflect.get(socket, "fd"), signal: abort.signal }) : answer;
                socket.data = { answer: respond, abort, received: new Uint8Array(0), answered: Promise.resolve() };
              },
              data(socket, chunk) {
                const received = new Uint8Array(socket.data.received.length + chunk.length);
                received.set(socket.data.received);
                received.set(chunk, socket.data.received.length);
                const { messages, rest } = takeMessages(received);
                socket.data.received = rest;
                for (const message of messages) {
                  const connection = socket.data;
                  connection.answered = connection.answered.then(async () => {
                    if (connection.abort.signal.aborted) return;
                    const response = frame(await connection.answer(message));
                    if (!connection.abort.signal.aborted && socket.write(response) !== response.length) socket.terminate();
                  }).catch(() => {
                    if (!connection.abort.signal.aborted) socket.terminate();
                  });
                }
              },
              close(socket) { socket.data?.abort.abort(); },
              error(socket) {
                socket.data?.abort.abort();
                socket.terminate();
              },
            },
          });
          try {
            chmodSync(socketPath, 0o600);
            return listener;
          } catch (error) {
            listener.stop(true);
            throw error;
          }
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
