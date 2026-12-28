import type { EffectGen } from "effective-modules";
import type { SignInCaller } from "@/modules/jive-server/interface";
import type { ResponseEnvelope } from "./protocol";

export type CheckInstalledPeer = (command: "jive" | "skill-sync") => boolean;

/**
 * What `jive-daemon` answers on its local UNIX socket (`./protocol`): this machine's Jive session (shared with
 * `jive user login`, `jive user whoami`, `jive org <organization> ssh`, and `jive-ssh-sign`), signing in and out, organization passkey/SSH
 * requests, provisioning, organization creation, `skill-sync` machine signatures, and the `jive create` cache
 * (`modules/create-cache`). No response carries the session token, and nothing logs a request's contents.
 */
export interface IExtensionDaemon {
  /**
   * Answers one line from the socket. `caller` is the program on the other end, read from the socket's peer process
   * (`modules/caller-chain`). Only a privileged request checks the installed command, after decoding the protocol.
   */
  answerLine(input: { readonly line: string; readonly caller: SignInCaller; readonly isInstalled: CheckInstalledPeer }): EffectGen<ResponseEnvelope>;
}
