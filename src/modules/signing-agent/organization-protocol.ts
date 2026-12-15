import * as e from "effect";
import { MemberOrganizationName } from "../organizations/repository";
import { RepositoryRead } from "../organizations/repository-read";

// Proposal for the installed wrappers only. The socket peer supplies the executable identity.
// Paths are compared with the cache's own selection, never opened on a client's instructions.
const selection = {
  organization: MemberOrganizationName,
  organizationId: e.Schema.NonEmptyString,
  accountId: e.Schema.NonEmptyString,
  publicKeyFile: e.Schema.NonEmptyString,
};
const observed = RepositoryRead.members[1].fields.candidate.fields;
const git = {
  ...selection,
  connectionId: observed.connectionId,
  immutableId: observed.immutableId,
  ownerImmutableId: observed.ownerImmutableId,
  url: e.Schema.NonEmptyString,
  gitIdentity: e.Schema.Struct({ name: e.Schema.NonEmptyString, email: e.Schema.NonEmptyString }),
};

// The wrapper hashes the exact input it gives ssh-keygen. No file contents cross the control socket.
const digest = e.Schema.String.check(e.Schema.isPattern(/^(?:[a-f0-9]{64}|[a-f0-9]{128})$/));
export const ReadOrganizationAgentKey = e.Schema.TaggedStruct("ReadOrganizationAgentKey", {
  organization: selection.organization,
});
export const OrganizationAgentKey = e.Schema.TaggedStruct("OrganizationAgentKey", {
  organization: selection.organization,
  organizationId: selection.organizationId,
  accountId: selection.accountId,
  generation: e.Schema.Int,
  publicKey: e.Schema.NonEmptyString,
});
export const OpenOrganizationAgent = e.Schema.TaggedStruct("OpenOrganizationAgent", {
  generation: e.Schema.Int,
  use: e.Schema.Union([
    e.Schema.TaggedStruct("GitSign", { ...git, digest }),
    e.Schema.TaggedStruct("GitTransport", { ...git, operation: e.Schema.Literals(["fetch", "push"]) }),
    e.Schema.TaggedStruct("Ssh", {
      ...selection,
      user: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_.-]+$/)),
      host: e.Schema.String.check(e.Schema.isPattern(/^(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[A-Fa-f0-9:.]+\])$/)),
      port: e.Schema.Int.check(e.Schema.isBetween({ minimum: 1, maximum: 65535 })),
    }),
    e.Schema.TaggedStruct("SignFile", {
      ...selection, namespace: e.Schema.String.check(e.Schema.isPattern(/^(?!git$)[^\0\r\n]+$/)), digest,
    }),
  ]),
});
export type OrganizationUse = typeof OpenOrganizationAgent.Type["use"];

export const OrganizationAgentOpened = e.Schema.TaggedStruct("OrganizationAgentOpened", {
  socketPath: e.Schema.NonEmptyString,
});
