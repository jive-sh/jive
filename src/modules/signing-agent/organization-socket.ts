import * as e from "effect";
import { lstatSync, rmdirSync, unlinkSync, type BigIntStats } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { OrganizationAgent } from "./organization-agent";
import { authorizeInvocation, denied, type AgentDependencies } from "./organization-authority";
import type { OrganizationAgentOwner } from "./organization-peer";
import type { OpenOrganizationAgent } from "./organization-protocol";
import { frame, takeMessages } from "./protocol";

interface Connection {
  readonly answer: ReturnType<OrganizationAgent["connection"]>;
  readonly abort: AbortController;
  received: Uint8Array;
  pending: Promise<void>;
  remaining: number;
}

/** Never recursively remove a directory that could now contain someone else's files. */
function releaseOwned(input: { readonly file: string; readonly created: BigIntStats }) {
  try {
    const current = lstatSync(input.file, { bigint: true });
    if (current.dev !== input.created.dev || current.ino !== input.created.ino) return;
    if (current.isDirectory() && input.created.isDirectory()) rmdirSync(input.file);
    if (current.isSocket() && input.created.isSocket()) unlinkSync(input.file);
  } catch {
    // The listener may have unlinked its socket already. Leave any non-empty or replaced directory alone.
  }
}

/** The control connection owns this listener. Never remove an existing path to make room for it. */
export function* openAgentSocket(input: AgentDependencies & {
  readonly owner: Pick<OrganizationAgentOwner, "accepts">;
  readonly request: typeof OpenOrganizationAgent.Type;
}) {
  const { owner, request, homeDirectory } = input;
  const signer = yield* authorizeInvocation({ ...input, use: request.use, generation: request.generation });
  const agent = new OrganizationAgent({ use: request.use, signer });
  const fs = yield* e.FileSystem.FileSystem;
  const context = yield* e.Effect.context<e.FileSystem.FileSystem>();
  const run = e.Effect.runPromiseWith(context);
  const { jiveHome } = jiveHomePaths(homeDirectory);
  const { file: directory } = yield* e.Effect.acquireRelease(
    e.Effect.gen(function* () {
      const file = yield* fs.makeTempDirectory({ directory: jiveHome, prefix: "a-" });
      return { file, created: lstatSync(file, { bigint: true }) };
    }),
    entry => e.Effect.sync(() => releaseOwned(entry)),
  );
  const socketPath = path.join(directory, "s");
  if (!signer.current() || Buffer.byteLength(socketPath) >= (process.platform === "darwin" ? 104 : 108)) return yield* denied();
  const directoryInfo = yield* fs.lstat(directory);
  if (directoryInfo.type !== "Directory" || (directoryInfo.mode & 0o777) !== 0o700) return yield* denied();
  const listen = () => Bun.listen<Connection>({
    unix: socketPath,
    socket: {
      open(socket) {
        if (!signer.current() || !owner.accepts(Reflect.get(socket, "fd"))) {
          socket.terminate();
          return;
        }
        socket.data = {
          answer: agent.connection(), abort: new AbortController(), received: new Uint8Array(),
          pending: Promise.resolve(), remaining: 16 * 1024,
        };
      },
      data(socket, chunk) {
        const connection = socket.data;
        if (!connection || chunk.length > connection.remaining) {
          socket.terminate();
          return;
        }
        // Bound the entire connection, including incomplete frames and work queued behind a grant check.
        connection.remaining -= chunk.length;
        const { messages, rest } = takeMessages(e.Bytes.concat([connection.received, chunk]));
        connection.received = rest;
        const { signal } = connection.abort;
        for (const message of messages) {
          connection.pending = connection.pending.then(async () => {
            if (signal.aborted || !owner.accepts(Reflect.get(socket, "fd"))) return socket.terminate();
            const response = frame(await run(connection.answer(message), { signal }));
            if (signal.aborted) return;
            // A partial frame is unusable. Never replay the sign request on another connection.
            if (!owner.accepts(Reflect.get(socket, "fd")) || socket.write(response) !== response.length) socket.terminate();
          }).catch(() => {
            if (!signal.aborted) socket.terminate();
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
  yield* e.Effect.acquireRelease(
    e.Effect.try({
      try: () => {
        const listener = listen();
        try {
          const created = lstatSync(socketPath, { bigint: true });
          if (!created.isSocket() || created.nlink !== 1n) throw new Error("Invalid SSH socket");
          return { listener, created };
        } catch (error) {
          listener.stop(true);
          throw error;
        }
      },
      catch: () => "Cannot open the organization SSH agent." as const,
    }),
    ({ listener, created }) => e.Effect.sync(() => {
      listener.stop(true);
      releaseOwned({ file: socketPath, created });
    }),
  );
  yield* fs.chmod(socketPath, 0o600);
  if (!signer.current()) return yield* denied();
  return { _tag: "OrganizationAgentOpened" as const, socketPath };
}
