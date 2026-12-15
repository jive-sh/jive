import type { EffectGen } from "effective-modules";
import type { SignInCaller } from "@/modules/jive-server/interface";
import type { OrganizationAgentOwner } from "@/modules/signing-agent/organization-peer";
import type { ResponseEnvelope } from "./protocol";

/** Derived from the connected process, never from the request envelope or the displayed caller name. */
export interface DaemonPeer {
  readonly organizationAgentOwner?: OrganizationAgentOwner;
  readonly caller: SignInCaller;
  readonly isInstalledJive: boolean;
  readonly isInstalledSkillSync?: boolean;
  readonly isInstalledNativeHost?: boolean;
}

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
   * (`modules/caller-chain`); a sign-in it starts names it. `isInstalledJive` is whether that program is the `jive`
   * installed beside this daemon, decided from its executable file, and only it is handed a credential. A line that isn't a request of this protocol version is refused.
   */
  answerLine(input: DaemonPeer & { readonly line: string }): EffectGen<ResponseEnvelope>;
}
