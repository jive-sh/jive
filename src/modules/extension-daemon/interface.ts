import type { EffectGen } from "effective-modules";
import type { SignInCaller } from "@/modules/jive-server/interface";
import type { ResponseEnvelope } from "./protocol";

export type CheckInstalledPeer = (command: "jive" | "skill-sync") => boolean;

/**
 * What `jive-daemon` answers the Jive browser extension (`./protocol`): this machine's Jive session, which
 * is the one `jive login` writes, signing in and out, and posting the npm credential the extension collects; and
 * `jive create`, the packages it can use and their create options, from the create cache (`modules/create-cache`). The
 * session token is handed only to the npm credential poster; no response carries it, and nothing logs a request's
 * contents.
 */
export interface IExtensionDaemon {
  /**
   * Answers one line from the socket. `caller` is the program on the other end, read from the socket's peer process
   * (`modules/caller-chain`). Only a privileged request checks the installed command, after decoding the protocol.
   */
  answerLine(input: { readonly line: string; readonly caller: SignInCaller; readonly isInstalled: CheckInstalledPeer }): EffectGen<ResponseEnvelope>;
}
