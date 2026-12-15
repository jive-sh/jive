import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { organizationPublicKeyFile } from "@/jive-home";
import { repoOfGitHubRemote } from "@/modules/git/github-remote";
import { validRepositoryContext } from "@/modules/git/organization-config";
import type { IJiveServer, JiveServerError } from "@/modules/jive-server/interface";
import type { ObservedConnection } from "@/modules/organizations/repository-read";
import { repositoryId, validGitIdentity } from "@/modules/organizations/resolve-repositories";
import type { ISession, PublishedSession, SignInFailed } from "@/modules/session/interface";
import { canonicalOrganizationPublicKey, type OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { currentOrganizationKey } from "@/modules/ssh-wrappers/organization-key";
import { OpenOrganizationAgent, type OrganizationUse } from "./organization-protocol";
import { organizationIdentity } from "./organization-wire";

type GitUse = Extract<OrganizationUse, { _tag: "GitSign" | "GitTransport" }>;
type Target<U = OrganizationUse> = U extends OrganizationUse ? Omit<U, "publicKeyFile"> : never;
interface Login {
  readonly session: PublishedSession;
  isCurrent(): EffectGen<boolean>;
}
interface Selection extends Login {
  readonly organizationId: string;
}
interface Grant {
  readonly target: Target;
  readonly accountId: string;
  readonly organizationId: string;
  readonly publicKey: string;
  readonly expiresAt: number;
  /** Raw SSH wire blob of the independently pinned destination key, required for transport. */
  readonly hostKey?: Uint8Array;
  /** The Git host resource provider's current account for the selected connection. */
  readonly providerAccountId?: string;
}

type Operation =
  | { readonly operation: "ssh"; readonly user: string }
  | { readonly operation: "file"; readonly namespace: string }
  | {
    readonly operation: "sign" | "fetch" | "push";
    readonly connectionId: string;
    readonly repository: { readonly id: string; readonly immutableId: string; readonly ownerImmutableId: string };
  };

interface SignInput extends Login {
  readonly expected: Grant;
  readonly sessionBinding: e.Option.Option<Uint8Array>;
  /** Only this projection is the organization's sign argument. Keep the local session and file path private. */
  readonly request: { readonly publicKey: string; readonly use: Operation; readonly data: ArrayBuffer };
}

/**
 * Proposed private daemon adapter. No production endpoint is implied. Each check must independently
 * identify the live member and organization, resolve the current key, and return the exact authorized
 * target. Repository checks also require the current provider author, account and operation grant.
 * A host grant covers the named user and destination, including shell/command/tunnel access, and
 * must exclude Git endpoints and aliases. A file grant covers just one namespace and digest.
 */
export interface OrganizationSsh {
  /** Resolve this live membership from the verified session. Never infer the account ID from a username. */
  currentMember(input: Selection & { readonly organization: string }): EffectGen<{
    readonly accountId: string; readonly organizationId: string; readonly organization: string;
  }, JiveServerError>;
  repository?(input: Selection & { readonly target: Target<GitUse> }): EffectGen<Grant, JiveServerError>;
  host?(input: Selection & { readonly target: Target<Extract<OrganizationUse, { _tag: "Ssh" }>> }): EffectGen<Grant, JiveServerError>;
  file?(input: Selection & { readonly target: Target<Extract<OrganizationUse, { _tag: "SignFile" }>> }): EffectGen<Grant, JiveServerError>;
  /**
   * Reauthorize at the organization before and after signing these bytes. Verify independent evidence
   * binding a Git digest or the actual SSH command and destination to this repository and connection.
   * SSH userauth and session-bind alone cannot establish that. Refuse if proof is unavailable.
   */
  sign(input: SignInput): EffectGen<{ readonly signature: ArrayBuffer }, JiveServerError>;
}

export interface AgentDependencies {
  readonly sessions: Pick<ISession, "readCurrent" | "checkWithServer" | "isCurrent"> & {
    /** PUBKEY-INTEGRATION.patch verifies the login's saved ID, device, inode, links and contents under lock. */
    currentOrganizationKey?(input: {
      readonly generation: number; readonly organization: string;
    }): EffectGen<e.Option.Option<OrganizationPublicKey>, SignInFailed>;
  };
  readonly server: Pick<IJiveServer, "readRegisteredRepositories">;
  readonly ssh: OrganizationSsh;
  readonly homeDirectory: string;
  readonly active: () => boolean;
}

export const denied = () => e.Effect.fail("Organization SSH access is unavailable." as const);
const published = e.Schema.is(e.Schema.Struct({ generation: e.Schema.Int }));
const decodeUse = e.Schema.decodeUnknownOption(OpenOrganizationAgent.fields.use, { onExcessProperty: "error" });
const live = (grant: Grant) => Number.isSafeInteger(grant.expiresAt) && grant.expiresAt > Date.now();

function* observe(input: Login & Pick<AgentDependencies, "server"> & { readonly target: Target<GitUse> }) {
  const { target, session, isCurrent, server } = input;
  const remote = repoOfGitHubRemote(target.url);
  if (!validRepositoryContext(target) || !validGitIdentity(target.gitIdentity) || e.Option.isNone(remote)) return yield* denied();
  const repository = { owner: remote.value.org, name: remote.value.repo };
  const result = yield* server.readRegisteredRepositories({
    session, isCurrent, read: { _tag: "Inventory", repositories: [repository] },
  });
  if (result._tag !== "Inventory") return yield* denied();
  const selected = result.connections.filter((candidate) =>
    candidate.organization === target.organization && candidate.connectionId === target.connectionId &&
    repositoryId(candidate.repository) === repositoryId(repository));
  const candidate = selected[0];
  if (!candidate || selected.length !== 1 || candidate.immutableId !== target.immutableId ||
      candidate.ownerImmutableId !== target.ownerImmutableId) return yield* denied();
  return candidate;
}

function* recheck(input: Login & Pick<AgentDependencies, "server"> & { readonly candidate: ObservedConnection }) {
  const { session, isCurrent, server, candidate } = input;
  const result = yield* server.readRegisteredRepositories({ session, isCurrent, read: { _tag: "Recheck", candidate } });
  if (result._tag !== "Recheck" || result.observationId !== candidate.observationId) return yield* denied();
}

function* loginFor(input: AgentDependencies & { readonly organization: string }) {
  const { organization, sessions, ssh, homeDirectory, active } = input;
  const file = organizationPublicKeyFile({ homeDirectory, organization });
  if (!active() || e.Option.isNone(file)) return yield* denied();
  const stored = yield* sessions.readCurrent();
  if (e.Option.isNone(stored) || !published(stored.value)) return yield* denied();
  const session = stored.value;
  const isCurrent = function* () {
    return active() && (yield* sessions.isCurrent(session)) && active();
  };
  const login = { session, isCurrent };
  const key = function* () {
    if (!(yield* isCurrent())) return yield* denied();
    if (!sessions.currentOrganizationKey) return yield* denied();
    const saved = yield* sessions.currentOrganizationKey({ generation: session.generation, organization });
    if (e.Option.isNone(saved)) return yield* denied();
    const { organizationId, publicKey } = saved.value;
    if (saved.value.organization !== organization || !organizationId ||
        !e.Option.contains(canonicalOrganizationPublicKey(publicKey), publicKey) ||
        !e.Option.contains(yield* currentOrganizationKey({ homeDirectory, organization, publicKey }), file.value) ||
        !(yield* isCurrent())) return yield* denied();
    const member = yield* ssh.currentMember({ ...login, organization, organizationId });
    if (!member.accountId.trim() || member.organizationId !== organizationId || member.organization !== organization ||
        !(yield* isCurrent())) return yield* denied();
    return { organization, organizationId, accountId: member.accountId, publicKey };
  };
  const checkSession = function* () {
    if (!(yield* isCurrent())) return yield* denied();
    const confirmed = yield* sessions.checkWithServer(session, { renew: false });
    if (e.Option.isNone(confirmed) || confirmed.value.session.sessionToken !== session.sessionToken ||
        !(confirmed.value.session.expiresAt > Date.now()) || !(yield* isCurrent())) return yield* denied();
  };
  return { login, key, checkSession, publicKeyFile: file.value };
}

/** Lookup is available only to installed wrappers. It cannot issue a signing grant. */
export function* readAgentKey(input: AgentDependencies & { readonly organization: string }) {
  const { login, key, checkSession } = yield* loginFor(input);
  yield* checkSession();
  return { _tag: "OrganizationAgentKey" as const, generation: login.session.generation, ...(yield* key()) };
}

export function* authorizeInvocation(input: AgentDependencies & { readonly use: OrganizationUse; readonly generation: number }) {
  const { use, server, ssh, active } = input;
  if (e.Option.isNone(decodeUse(use))) return yield* denied();
  const { publicKeyFile, ...target } = use;
  const { login, key, checkSession, publicKeyFile: expected } = yield* loginFor({ ...input, organization: use.organization });
  const { session, isCurrent } = login;
  if (publicKeyFile !== expected || session.generation !== input.generation) return yield* denied();
  yield* checkSession();
  const cached = yield* key();
  if (cached.organizationId !== target.organizationId || cached.accountId !== target.accountId) return yield* denied();
  const selection = { ...login, organizationId: cached.organizationId };
  const git = target._tag === "GitSign" || target._tag === "GitTransport";
  const observed = git ? e.Option.some(yield* observe({ ...login, server, target })) : e.Option.none<ObservedConnection>();
  const authorize = function* () {
    if (!(yield* isCurrent())) return yield* denied();
    switch (target._tag) {
      case "GitSign":
      case "GitTransport":
        if (!ssh.repository) return yield* denied();
        return yield* ssh.repository({ ...selection, target });
      case "Ssh":
        if (!ssh.host || /^(?:ssh\.)?github\.com\.?$/i.test(target.host)) return yield* denied();
        return yield* ssh.host({ ...selection, target });
      case "SignFile":
        if (!ssh.file) return yield* denied();
        return yield* ssh.file({ ...selection, target });
    }
  };
  const grant = yield* authorize();
  const identity = organizationIdentity(grant.publicKey);
  const transport = target._tag === "GitTransport" || target._tag === "Ssh";
  if (e.Option.isNone(identity) || !live(grant) || !grant.accountId.trim() ||
      grant.organizationId !== cached.organizationId || !e.Equal.equals(grant.target, target) ||
      !e.Option.contains(canonicalOrganizationPublicKey(grant.publicKey), cached.publicKey) ||
      grant.accountId !== target.accountId || (git && !grant.providerAccountId?.trim()) ||
      (transport && !grant.hostKey?.length) || !(yield* isCurrent())) return yield* denied();

  const operation = (): Operation => {
    if (target._tag === "Ssh") return { operation: "ssh", user: target.user };
    if (target._tag === "SignFile") return { operation: "file", namespace: target.namespace };
    const { repository, immutableId, ownerImmutableId, connectionId } = e.Option.getOrThrow(observed);
    return {
      operation: target._tag === "GitSign" ? "sign" : target.operation, connectionId,
      repository: { id: repositoryId(repository), immutableId, ownerImmutableId },
    };
  };
  const check = function* () {
    yield* checkSession();
    if (e.Option.isSome(observed)) yield* recheck({ ...login, server, candidate: observed.value });
    const next = yield* authorize();
    if (!live(next) || next.accountId !== grant.accountId || next.organizationId !== grant.organizationId ||
        next.publicKey !== grant.publicKey || next.providerAccountId !== grant.providerAccountId ||
        !e.Equal.equals(next.target, target) || !e.Equal.equals(next.hostKey, grant.hostKey) ||
        !e.Equal.equals(yield* key(), cached) || !live(grant) || !(yield* isCurrent())) return yield* denied();
  };
  return {
    identity: identity.value,
    hostKey: e.Option.fromNullishOr(grant.hostKey),
    current: () => active() && live(grant),
    *sign(message: { readonly data: Uint8Array; readonly sessionBinding: e.Option.Option<Uint8Array> }) {
      yield* check();
      const result = yield* ssh.sign({
        ...login, expected: grant, sessionBinding: message.sessionBinding,
        request: { publicKey: grant.publicKey, use: operation(), data: Uint8Array.from(message.data).buffer },
      });
      yield* check();
      return new Uint8Array(result.signature);
    },
  };
}
