import * as e from "effect";
import type { DaemonPeer } from "@/modules/extension-daemon/interface";
import type { IJiveServer } from "@/modules/jive-server/interface";
import { readAgentKey, type AgentDependencies, type OrganizationSsh } from "./organization-authority";
import type { OrganizationAgentOwner } from "./organization-peer";
import type { OpenOrganizationAgent, ReadOrganizationAgentKey } from "./organization-protocol";
import { openAgentSocket } from "./organization-socket";

type Request = typeof ReadOrganizationAgentKey.Type | typeof OpenOrganizationAgent.Type;

export const agentRefusal = { _tag: "Refused", reason: "Cannot confirm this organization SSH operation." } as const;

/** The native-messaging allowlist and installed-peer check are independent. Never log a failed provider call. */
export const organizationResponse = (input: {
  readonly request: Request;
  readonly peer: DaemonPeer & { readonly organizationAgentOwner?: OrganizationAgentOwner };
  readonly server: IJiveServer & { readonly organizationSsh?: OrganizationSsh };
  readonly sessions: AgentDependencies["sessions"];
  readonly homeDirectory: string;
}) => e.Effect.gen(function* () {
  const { request, peer, server, sessions, homeDirectory } = input;
  const owner = peer.organizationAgentOwner;
  if (!owner || peer.isInstalledNativeHost || peer.isInstalledJive || peer.isInstalledSkillSync ||
      !owner.claim(request._tag === "OpenOrganizationAgent" ? request.use : undefined)) return agentRefusal;
  const ssh = server.organizationSsh;
  if (!ssh) return agentRefusal;
  const dependencies = { sessions, server, ssh, homeDirectory, active: () => owner.scope.state._tag !== "Closed" };
  if (request._tag === "ReadOrganizationAgentKey") {
    return yield* readAgentKey({ ...dependencies, organization: request.organization });
  }
  return yield* e.Scope.provide(e.Effect.gen(() => openAgentSocket({ ...dependencies, owner, request })), owner.scope);
}).pipe(e.Effect.catchCause(() => e.Effect.succeed(agentRefusal)));
