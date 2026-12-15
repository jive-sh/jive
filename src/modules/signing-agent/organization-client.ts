import * as e from "effect";
import { createConnection } from "node:net";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { PROTOCOL_VERSION } from "@/modules/extension-daemon/protocol";
import type { OrganizationAgent } from "@/modules/ssh-wrappers/organization-agent";
import { OpenOrganizationAgent, OrganizationAgentKey, OrganizationAgentOpened, ReadOrganizationAgentKey } from "./organization-protocol";

const encode = e.Schema.encodeSync(e.Schema.fromJsonString(e.Schema.Struct({
  protocolVersion: e.Schema.Number, requestId: e.Schema.NonEmptyString,
  request: e.Schema.Union([ReadOrganizationAgentKey, OpenOrganizationAgent]),
})));
const decode = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Struct({
  requestId: e.Schema.NonEmptyString,
  response: e.Schema.Union([OrganizationAgentKey, OrganizationAgentOpened]),
})), { onExcessProperty: "error" });
const refused = () => e.Effect.fail("Refused" as const);

export function invocationSocket(input: { readonly homeDirectory: string; readonly socketPath: string }) {
  const { jiveHome } = jiveHomePaths(input.homeDirectory);
  const directory = path.basename(path.dirname(input.socketPath));
  return path.isAbsolute(input.socketPath) && /^a-[a-zA-Z0-9_-]+$/.test(directory) &&
    path.join(jiveHome, directory, "s") === input.socketPath;
}

/** A fresh client for one wrapper invocation. The second connection stays open until the child exits. */
export function organizationAgentClient(homeDirectory: string): OrganizationAgent {
  const { daemonSocket } = jiveHomePaths(homeDirectory);
  const ask = (request: typeof ReadOrganizationAgentKey.Type | typeof OpenOrganizationAgent.Type) =>
    e.Effect.gen(function* () {
      const requestId = crypto.randomUUID();
      const line = encode({ protocolVersion: PROTOCOL_VERSION, requestId, request });
      const socket = yield* e.Effect.acquireRelease(
        e.Effect.try({ try: () => createConnection(daemonSocket), catch: () => "Refused" as const }),
        connection => e.Effect.sync(() => { connection.destroy(); }),
      );
      const result = yield* e.Effect.timeoutOrElse(
        e.Effect.callback<string, "Refused">((resume) => {
          let received = "";
          socket.setEncoding("utf8");
          socket.once("connect", () => { socket.write(line + "\n"); });
          socket.on("data", (chunk: string) => {
            received += chunk;
            const newline = received.indexOf("\n");
            if (received.length > 8192 || (newline >= 0 && newline !== received.length - 1)) {
              socket.destroy();
              return resume(refused());
            }
            if (newline >= 0) resume(e.Effect.succeed(received.slice(0, newline)));
          });
          socket.on("error", () => resume(refused()));
          socket.once("close", () => resume(refused()));
        }),
        { duration: "30 seconds", orElse: refused },
      );
      const reply = decode(result);
      if (e.Option.isNone(reply) || reply.value.requestId !== requestId || socket.destroyed) return yield* refused();
      return reply.value.response;
    }).pipe(e.Effect.catchCause(refused));

  return {
    *currentKey(organization) {
      const response = yield* e.Effect.scoped(ask({ _tag: "ReadOrganizationAgentKey", organization }));
      if (response._tag !== "OrganizationAgentKey" || response.organization !== organization) return yield* refused();
      return response;
    },
    *open(request) {
      const response = yield* ask(request);
      if (response._tag !== "OrganizationAgentOpened" || !invocationSocket({ homeDirectory, socketPath: response.socketPath })) {
        return yield* refused();
      }
      return response;
    },
  };
}
