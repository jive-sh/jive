import type * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { OpenedSignInRequest, SignInCaller } from "@/modules/jive-server/interface";
import type { PublishedSession, SignInAttempt, SignInFailed } from "@/modules/session/interface";

/**
 * \`jive-daemon\`'s sign-in, the only one on the machine: one request at a time, opened with the machine's key
 * (\`modules/machine-identity\`) and naming every program that asked while it waits, so the person sees one prompt.
 * The daemon claims the session with the machine's signature and stores it in the shared session file. The claim
 * secret stays in this process; a restart drops a waiting sign-in.
 */
export interface IMachineSignIn {
  /**
   * Opens a request for \`caller\`, or, while one waits, adds \`caller\` to it; answers with the request once it is open.
   * Claiming runs in the background until the request is approved, expires or is cancelled.
   */
  startOrJoin(caller: SignInCaller): EffectGen<SignInAttempt, SignInFailed>;
  /** The request still waiting for the person, if one is and it hasn't expired. */
  waiting(): EffectGen<e.Option.Option<OpenedSignInRequest>>;
  /** Only legacy protocol v1 callers may omit the attempt ID. A replaced attempt cannot join its successor. */
  awaitEnd(attemptId?: string): EffectGen<PublishedSession, SignInFailed>;
  /** Cancels any pending claim and removes the personal session before another sign-in can start. */
  signOut(): EffectGen<void, string>;
}
