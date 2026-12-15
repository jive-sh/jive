import * as e from "effect";
import type { DaemonPeer } from "@/modules/extension-daemon/interface";
import type { DaemonResponse } from "@/modules/extension-daemon/protocol";
import type { ISession } from "@/modules/session/interface";
import type { IJiveServer } from "./interface";
import { DeclaredGitAnswer, type DeclaredGitRead } from "./declared-git-protocol";

export const declaredGitRefusal = { _tag: "Refused", reason: "Jive could not confirm Git access for this sign-in." } as const;
const published = e.Schema.is(e.Schema.Struct({ generation: e.Schema.Int }));
const projected = e.Schema.decodeUnknownOption(DeclaredGitAnswer, { onExcessProperty: "error" });

/** Neither the relay nor an SSH wrapper can read setup data. Discard stale successes and diagnostics alike. */
export const declaredGitResponse = (input: {
  readonly peer: DaemonPeer;
  readonly read: DeclaredGitRead;
  readonly sessions: ISession;
  readonly server: IJiveServer;
}): e.Effect.Effect<DaemonResponse> => e.pipe(
  e.Effect.gen(function* () {
    const { peer, read, sessions, server } = input;
    if (!peer.isInstalledJive || peer.isInstalledNativeHost || peer.isInstalledSkillSync || peer.organizationAgentOwner) {
      return declaredGitRefusal;
    }
    const current = yield* sessions.readCurrent();
    if (e.Option.isNone(current) || !published(current.value)) return declaredGitRefusal;
    const session = current.value;
    const isCurrent = () => sessions.isCurrent(session);
    if (!(yield* isCurrent())) return declaredGitRefusal;
    const result = projected(yield* server.readDeclaredGit({ read, session, isCurrent }));
    if (e.Option.isNone(result) || JSON.stringify(result.value).includes(session.sessionToken) ||
        !(yield* isCurrent())) return declaredGitRefusal;
    return { _tag: "DeclaredGitAnswer" as const, answer: result.value };
  }),
  e.Effect.catchCause(() => e.Effect.succeed(declaredGitRefusal)),
);
