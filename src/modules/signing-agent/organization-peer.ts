import * as e from "effect";
import * as path from "node:path";
import { installedCommandPath, SIGNING_COMMAND_NAME, SSH_COMMAND_NAME } from "@/constants";
import { getPeerPidFromFd, resolveCallerChainUnix } from "@/modules/caller-chain/peer-process";
import { fileIdentity, peerProgramOfPid, type FileIdentity, type PeerProgram } from "@/modules/caller-chain/peer-program";
import type { OrganizationUse } from "./organization-protocol";

type Wrapper = typeof SIGNING_COMMAND_NAME | typeof SSH_COMMAND_NAME;

export function wrapperFor(use: OrganizationUse): Wrapper {
  return use._tag === "GitSign" || use._tag === "SignFile" ? SIGNING_COMMAND_NAME : SSH_COMMAND_NAME;
}

export function matchingProgram(input: { readonly peer: PeerProgram; readonly installed: FileIdentity; readonly command: string }) {
  const { peer, installed, command } = input;
  return path.basename(peer.argument0) === command &&
    peer.executable.device === installed.device && peer.executable.inode === installed.inode;
}

/** A daemon control connection. A display name, the CLI, and the native host cannot select an agent. */
export class OrganizationAgentOwner {
  private claimed = false;
  private constructor(
    readonly command: Wrapper,
    private readonly pid: number,
    readonly scope: e.Scope.Closeable,
  ) {}

  static connected(input: { readonly fd: unknown; readonly parent: e.Scope.Scope }) {
    if (typeof input.fd !== "number") return e.Option.none<OrganizationAgentOwner>();
    try {
      const pid = getPeerPidFromFd(input.fd);
      const peer = peerProgramOfPid(pid);
      const command = path.basename(peer.argument0);
      if (command === SSH_COMMAND_NAME || command === SIGNING_COMMAND_NAME) {
        const installed = fileIdentity(installedCommandPath(process.execPath, command));
        if (matchingProgram({ peer, installed, command })) {
          return e.Option.some(new OrganizationAgentOwner(command, pid, e.Scope.forkUnsafe(input.parent)));
        }
      }
    } catch {
      // Unidentified processes have no access to organization signing.
    }
    return e.Option.none<OrganizationAgentOwner>();
  }

  claim(use?: OrganizationUse) {
    if (this.claimed || this.scope.state._tag === "Closed" || (use && this.command !== wrapperFor(use))) return false;
    this.claimed = true;
    return true;
  }

  /** A private socket is discoverable by other processes of the same user. Only this wrapper's
   * direct system OpenSSH child can use it. The command line and displayed caller chain confer no rights. */
  accepts(fd: unknown): boolean {
    if (this.scope.state._tag === "Closed" || typeof fd !== "number") return false;
    try {
      const pid = getPeerPidFromFd(fd);
      const child = this.command === SSH_COMMAND_NAME ? "ssh" : "ssh-keygen";
      const chain = resolveCallerChainUnix(fd);
      return chain.at(-1)?.pid === pid && chain.at(-2)?.pid === this.pid &&
        matchingProgram({ peer: peerProgramOfPid(pid), installed: fileIdentity("/usr/bin/" + child), command: child }) &&
        matchingProgram({
          peer: peerProgramOfPid(this.pid), installed: fileIdentity(installedCommandPath(process.execPath, this.command)),
          command: this.command,
        });
    } catch {
      return false;
    }
  }
}
