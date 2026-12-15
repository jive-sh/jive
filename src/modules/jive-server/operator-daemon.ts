import * as e from "effect";
import type { DaemonPeer } from "@/modules/extension-daemon/interface";
import type { DaemonResponse } from "@/modules/extension-daemon/protocol";
import { ResourceIndex } from "@/modules/organizations/resource-directory";
import type { ISession } from "@/modules/session/interface";
import type { IJiveServer } from "./interface";
import { OperatorReply, type OperatorRequest } from "./operator-protocol";

const published = e.Schema.is(e.Schema.Struct({
  generation: e.Schema.Int, sessionToken: e.Schema.NonEmptyString,
  pipeline: e.Schema.optionalKey(e.Schema.Never), endedByServer: e.Schema.optionalKey(e.Schema.Never),
}));
const projected = e.Schema.decodeUnknownOption(OperatorReply, { onExcessProperty: "error" });
const indexOf = e.Schema.decodeUnknownOption(ResourceIndex, { onExcessProperty: "error" });
export const operatorRefusal = {
  _tag: "OperatorReply", answer: { _tag: "Failure", reason: "refused" },
} as const;
const uncertain = { _tag: "OperatorReply", answer: { _tag: "Failure", reason: "unavailable" } } as const;

/** Untrusted peers never get a session lookup. Do not relay or log remote diagnostics or task fields. */
export const operatorResponse = (input: {
  readonly peer: DaemonPeer;
  readonly operation: OperatorRequest;
  readonly sessions: ISession;
  readonly server: IJiveServer;
}): e.Effect.Effect<DaemonResponse> => e.pipe(
  e.Effect.gen(function* () {
    const { peer, operation, sessions, server } = input;
    if (!peer.isInstalledJive || peer.isInstalledNativeHost || peer.isInstalledSkillSync || peer.organizationAgentOwner) {
      return operatorRefusal;
    }
    const current = yield* sessions.readCurrent();
    if (e.Option.isNone(current) || !published(current.value)) return operatorRefusal;
    const session = current.value;
    const isCurrent = () => sessions.isCurrent(session);
    if (!(yield* isCurrent())) return operatorRefusal;
    const result = yield* e.Effect.result(e.Effect.gen(() => server.operate({ session, operation, isCurrent })));
    const reply = projected(e.Result.isFailure(result) ? { _tag: "Failure", reason: result.failure } : result.success);
    if (e.Option.isNone(reply) || JSON.stringify(reply.value).includes(session.sessionToken) ||
        (reply.value._tag === "ResourceIndex" && e.Option.isNone(indexOf(reply.value.value))) ||
        (reply.value._tag !== "Failure" && reply.value._tag !== operation._tag) || !(yield* isCurrent())) return uncertain;
    return { _tag: "OperatorReply" as const, answer: reply.value };
  }),
  // Stop a stalled probe before the installed client's two-minute socket deadline.
  e.Effect.timeout("110 seconds"),
  e.Effect.catchCause(() => e.Effect.succeed(uncertain)),
);
