import type { EffectGen } from "effective-modules";

/** How one check-in ended. */
export type CheckInOutcome = "recorded" | "notSignedIn" | "failed";

/**
 * `jive-daemon` telling the server which computer this machine's session is on, so the account's list of linked devices
 * shows it by name and as in use. It is signed with the machine's key, opens no sign-in, trusts nothing and leaves the
 * session's end where it is.
 */
export interface IMachineCheckIn {
  /** One check-in over the stored session. A failure is logged and changes nothing else. */
  checkIn(): EffectGen<CheckInOutcome>;
  /** Checks in now and then every few minutes. Never returns. */
  watch(): EffectGen<never>;
}
