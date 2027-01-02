import * as e from "effect";
import { createHash } from "node:crypto";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { jiveServerFailure } from "@/modules/jive-server/interface";
import type { CheckInOutcome, IMachineCheckIn } from "./interface";

/**
 * Shorter than the time the server counts a device as active for after its last check-in (15 minutes,
 * `@jive-sh/server`'s `convex/model/linkedDevices.ts`), so a computer in use is never shown as inactive between two.
 */
export const CHECK_IN_INTERVAL = e.Duration.minutes(10);

/**
 * What the machine key signs, as `@jive-sh/server`'s `convex/model/machineKeys.ts` checks it. It names the session by
 * its hash, so a copied signature names no other session's computer.
 */
export const checkInMessage = (input: {
  readonly publicKey: string;
  readonly signedAt: number;
  readonly sessionToken: string;
  readonly keyStorage: string;
  readonly osName: string;
}): string => {
  const sessionTokenHash = createHash("sha256").update(input.sessionToken).digest("hex");
  return `jive-device-check-in\n${input.publicKey}\n${input.signedAt}\n${sessionTokenHash}\n${input.keyStorage}\n${input.osName}`;
};

export class MachineCheckInImpl
  extends implementing(modules.machineCheckIn).uses(modules.session, modules.jiveServer, modules.machineIdentity)
  implements IMachineCheckIn
{
  /** How the last one ended, so the log says a state once instead of every few minutes. */
  private readonly last = e.Ref.makeUnsafe("");

  *checkIn(): EffectGen<CheckInOutcome> {
    const { session, jiveServer, machineIdentity } = this.dependencies;
    const maybeSession = yield* session.currentUser();
    if (e.Option.isNone(maybeSession)) {
      yield* this.say("Not signed in to Jive, so this computer is not among an account's linked devices");
      return "notSignedIn";
    }
    const { sessionToken } = maybeSession.value;
    const outcome = yield* e.Effect.result(
      e.Effect.gen(function* () {
        const machine = yield* machineIdentity.describe();
        const signedAt = Date.now();
        const signature = yield* machineIdentity.sign(checkInMessage({ ...machine, signedAt, sessionToken }));
        yield* jiveServer.checkInMachine({ session: maybeSession.value, machine, signedAt, signature });
        return machine.osName;
      }),
    );
    if (e.Result.isFailure(outcome)) {
      const failure = outcome.failure;
      yield* this.say(
        `This computer could not be named among the account's linked devices: ${failure._tag === "MachineKeyUnavailable" ? failure.detail : jiveServerFailure(failure)}`,
      );
      return "failed";
    }
    yield* this.say(`This computer is among the account's linked devices as ${outcome.success}`);
    return "recorded";
  }

  *watch(): EffectGen<never> {
    while (true) {
      // A defect costs this check-in only: the daemon's sockets must outlive it.
      yield* e.pipe(
        e.Effect.gen(() => this.checkIn()),
        e.Effect.catchCause((cause) => e.Effect.logError(`The check-in stopped: ${e.Cause.pretty(cause)}`)),
      );
      yield* e.Effect.sleep(CHECK_IN_INTERVAL);
    }
  }

  private *say(state: string): EffectGen<void> {
    if ((yield* e.Ref.getAndSet(this.last, state)) !== state) yield* e.Effect.log(state);
  }
}
