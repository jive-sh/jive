import type * as e from "effect";
import type { EffectGen } from "effective-modules";
import { BadPreconditionsError } from "@/errors";
import { sameGitAuthorMember } from "@/modules/jive-server/git-author";
import type { Session } from "@/modules/jive-server/interface";
import type { ISession } from "@/modules/session/interface";

export function* requireGitMember(
  sessions: Pick<ISession, "currentUser">,
  session: Session,
): EffectGen<e.Option.Option<Session>, BadPreconditionsError> {
  const maybeCurrent = yield* sessions.currentUser();
  if (!sameGitAuthorMember({ session, maybeCurrent })) {
    return yield* new BadPreconditionsError({
      cause: "Jive could not confirm the original personal sign-in during Git setup",
      fix: "Run `jive user login` outside CI and retry",
    });
  }
  return maybeCurrent;
}
