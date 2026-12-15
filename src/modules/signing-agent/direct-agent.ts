import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { SSH_COMMAND_NAME } from "@/constants";
import { organizationPublicKeyFile } from "@/jive-home";
import { modules } from "@/modules";
import { getPeerPidFromFd, resolveCallerChainUnix } from "@/modules/caller-chain/peer-process";
import { fileIdentity, peerProgramOfPid } from "@/modules/caller-chain/peer-program";
import { programNameOf } from "@/modules/caller-chain/program-names";
import type { JiveServerError } from "@/modules/jive-server/interface";
import { unavailable } from "@/modules/jive-server/organization-ssh-membership";
import type { ISession, PublishedSession } from "@/modules/session/interface";
import { directDestination } from "./direct-destination";
import { directAuthentication, directBinding } from "./direct-wire";
import { authorizeInvocation, denied, type AgentDependencies } from "./organization-authority";
import { matchingProgram } from "./organization-peer";
import type { OrganizationUse } from "./organization-protocol";
import { validSignature } from "./organization-wire";
import { AgentMessageType, failure, identitiesAnswer, parsePublicKeyLine, sameBytes, signResponse } from "./protocol";
import { serveSigningAgent } from "./socket-server";

type DirectUse = Extract<OrganizationUse, { _tag: "Ssh" }>;
interface Identity {
  readonly keyBlob: Uint8Array;
  readonly comment: string;
  readonly selection: Pick<DirectUse, "accountId" | "organization" | "organizationId" | "publicKeyFile">;
  readonly expiresAt: number;
  confirm(): EffectGen<void, JiveServerError>;
}
interface Binding {
  readonly message: Uint8Array;
  readonly sessionId: Uint8Array;
  readonly hostKey: Uint8Array;
  readonly host: string;
  readonly port: number;
}
type Connection = e.Data.TaggedEnum<{
  Unbound: {};
  Bound: { readonly binding: Binding };
  Listed: { readonly binding: Binding; readonly identities: ReadonlyArray<Identity> };
  Closed: {};
}>;
const State = e.Data.taggedEnum<Connection>();

/** One authenticated OpenSSH transport per connection. The agent protocol has no trusted file
 * digest, Git command, repository or connection identity. Those uses stay on the wrapper socket. */
export class DirectAgent {
  private state: Connection = State.Unbound();

  constructor(private readonly input: AgentDependencies & {
    readonly sessions: Pick<ISession, "signingLogin">;
    readonly session: PublishedSession;
  }) {}

  private *current() {
    const { active, sessions, session } = this.input;
    if (!active() || !(yield* sessions.isCurrent(session)) || !active()) return yield* denied();
  }

  private *checkPin(binding: Binding) {
    const { homeDirectory } = this.input;
    const pin = yield* directDestination({ homeDirectory, hostKey: binding.hostKey });
    if (pin.host !== binding.host || pin.port !== binding.port) return yield* denied();
  }

  private *checkSession() {
    const { sessions, session } = this.input;
    const maybeLive = yield* sessions.checkWithServer(session, { renew: false });
    if (e.Option.isNone(maybeLive) || maybeLive.value.session.sessionToken !== session.sessionToken ||
        !(maybeLive.value.session.expiresAt > Date.now())) return yield* denied();
    yield* this.current();
  }

  private *confirmOwner(identity: Identity) {
    // A refused issuance stops this connection even if the owner was re-added. Only a fresh
    // account and directory check for the original login can retire the cached public key.
    yield* e.Effect.tapErrorTag(e.Effect.gen(() => identity.confirm()), "JiveServerRefused", () =>
      e.Effect.gen({ self: this }, function* () {
        yield* this.current();
        yield* this.checkSession();
        yield* this.input.sessions.currentOrganizationKey({
          generation: this.input.session.generation, organization: identity.selection.organization,
        });
      }));
  }

  private *list() {
    const { sessions, session, ssh, active, homeDirectory } = this.input;
    const isCurrent = function* () { return active() && (yield* sessions.isCurrent(session)) && active(); };
    yield* this.checkSession();
    const login = yield* sessions.signingLogin();
    const keys = yield* e.Effect.fromOption(login.maybeKeys, unavailable);
    const identities: Identity[] = [];
    const accounts = new Set<string>();
    for (const key of keys) {
      const { organization, organizationId, publicKey } = key;
      if (!(yield* isCurrent())) return yield* denied();
      const maybeCurrent = yield* sessions.currentOrganizationKey({ generation: session.generation, organization });
      if (e.Option.isNone(maybeCurrent)) continue;
      if (!e.Equal.equals(maybeCurrent.value, key)) return yield* denied();
      const member = yield* ssh.currentMember({ session, isCurrent, organization, organizationId });
      accounts.add(member.accountId);
      if (member.organization !== organization || member.organizationId !== organizationId ||
          !member.accountId.trim() || accounts.size !== 1) return yield* denied();
      if (!member.owner) continue;
      const file = yield* e.Effect.fromOption(organizationPublicKeyFile({ homeDirectory, organization }), unavailable);
      identities.push({
        keyBlob: parsePublicKeyLine(publicKey).keyBlob, comment: organization,
        selection: { organization, organizationId, accountId: member.accountId, publicKeyFile: file },
        expiresAt: member.owner.expiresAt, confirm: member.owner.confirm,
      });
    }
    // A change while another organization was answering invalidates this list.
    for (const identity of identities) yield* this.confirmOwner(identity);
    const checked = yield* e.Effect.fromOption((yield* sessions.signingLogin()).maybeKeys, unavailable);
    for (const identity of identities) {
      const { organization, organizationId } = identity.selection;
      if (!(identity.expiresAt > Date.now()) || !checked.some(key => key.organization === organization &&
          key.organizationId === organizationId && sameBytes(identity.keyBlob, parsePublicKeyLine(key.publicKey).keyBlob))) {
        return yield* denied();
      }
    }
    return identities;
  }

  private *respond(message: Uint8Array) {
    const state = this.state;
    // Consume the transition before yielding. No error, disconnect or concurrent request permits a retry.
    this.state = State.Closed();
    if (state._tag === "Closed") return failure();
    yield* this.current();
    if (state._tag === "Unbound") {
      const { hostKey, sessionId } = yield* e.Effect.fromOption(directBinding(message), unavailable);
      const pin = yield* directDestination({ homeDirectory: this.input.homeDirectory, hostKey });
      yield* this.current();
      this.state = State.Bound({ binding: { ...pin, sessionId, message: Uint8Array.from(message) } });
      return Uint8Array.of(6);
    }
    const { binding } = state;
    if (state._tag === "Bound") {
      if (message.length !== 1 || message[0] !== AgentMessageType.RequestIdentities) return failure();
      const identities = yield* this.list();
      yield* this.checkPin(binding);
      yield* this.current();
      this.state = State.Listed({ binding, identities });
      return identitiesAnswer(identities);
    }

    const auth = yield* e.Effect.fromOption(directAuthentication({
      message, sessionId: binding.sessionId, hostKey: binding.hostKey,
    }), unavailable);
    const matches = state.identities.filter(identity => sameBytes(identity.keyBlob, auth.keyBlob));
    const selected = matches[0];
    if (!selected || matches.length !== 1 || !(selected.expiresAt > Date.now())) return failure();
    yield* this.confirmOwner(selected);
    yield* this.checkPin(binding);
    const use: DirectUse = {
      _tag: "Ssh", ...selected.selection, user: auth.user, host: binding.host, port: binding.port,
    };
    const signer = yield* authorizeInvocation({ ...this.input, use, generation: this.input.session.generation });
    if (!sameBytes(signer.identity.keyBlob, auth.keyBlob) ||
        !e.Option.exists(signer.hostKey, key => sameBytes(key, binding.hostKey))) return failure();
    yield* this.confirmOwner(selected);
    const signature = yield* signer.sign({ data: auth.data, sessionBinding: e.Option.some(binding.message) });
    yield* this.checkPin(binding);
    yield* this.confirmOwner(selected);
    yield* this.current();
    return signer.current() && selected.expiresAt > Date.now() && validSignature(signature) ? signResponse(signature) : failure();
  }

  answer(message: Uint8Array) {
    return e.Effect.catchCause(e.Effect.gen(() => this.respond(message)), () => e.Effect.succeed(failure()));
  }
}

// Userauth doesn't sign the remote command. Visible Git and wrapper invocations can only veto
// direct use. No command line, parent process or repository path can supply a Git grant.
function incompatibleInvocation(fd: number) {
  const chain = resolveCallerChainUnix(fd);
  const client = chain.at(-1);
  if (!client || client.pid !== getPeerPidFromFd(fd) || !client.command.trim()) return true;
  for (const parent of chain.slice(0, -1)) {
    const program = programNameOf(parent.command).split(" ")[0];
    if (program === SSH_COMMAND_NAME || program === "git" || program?.startsWith("git-")) return true;
  }
  const command = client.command;
  return /\bgit(?:-|\s+)(?:upload-pack|receive-pack|upload-archive)\b|\bGIT_PROTOCOL\b/i.test(command) ||
    /(?:^|\s)-[a-zA-Z46]*A[a-zA-Z46]*(?=\s|$)/.test(command) ||
    /(?:^|\s)(?:-o\s*)?ForwardAgent(?:\s*=\s*|\s+)(?!no(?:\s|$))/i.test(command);
}

// The forwarding flag isn't covered by the host signature. Trust it only from the local system
// OpenSSH process, including when a GUI starts it. An arbitrary socket relay is not that process.
function directPeer(fd: unknown) {
  const refused = () => false;
  if (typeof fd !== "number") return refused;
  try {
    const pid = getPeerPidFromFd(fd);
    const installed = fileIdentity("/usr/bin/ssh");
    const current = () => {
      try {
        return pid === getPeerPidFromFd(fd) && matchingProgram({ peer: peerProgramOfPid(pid), installed, command: "ssh" });
      } catch {
        return false;
      }
    };
    return current() ? current : refused;
  } catch {
    return refused;
  }
}

/** The shared socket is bound at accept, before any message. A missing directory, corrupt receipt,
 * empty owner list or later login can never route an organization request to the legacy signer. */
export const serveSharedSigningAgent = (socketPath: string) => e.Effect.gen(function* () {
  const sessions = yield* modules.session;
  const server = yield* modules.jiveServer;
  const legacy = yield* modules.signingAgent;
  const homeDirectory = yield* (yield* OSPlatform).getHomeDirectory();
  const run = e.Effect.runPromiseWith(yield* e.Effect.context<e.FileSystem.FileSystem>());
  yield* serveSigningAgent(socketPath, ({ fd, signal }) => {
    const peer = directPeer(fd);
    const active = () => !signal.aborted && peer();
    const refused = async () => failure();
    const opened = run(e.Effect.gen(function* () {
      const { session, maybeKeys } = yield* sessions.signingLogin();
      if (e.Option.isNone(maybeKeys)) {
        return (message: Uint8Array) => run(e.Effect.gen(function* () {
          if (signal.aborted || !(yield* sessions.isCurrent(session))) return failure();
          const answer = yield* legacy.answer(message, session);
          return !signal.aborted && (yield* sessions.isCurrent(session)) ? answer : failure();
        }), { signal });
      }
      const ssh = server.organizationSsh;
      if (!ssh || !active() || typeof fd !== "number" || incompatibleInvocation(fd)) return refused;
      const agent = new DirectAgent({ sessions, server, ssh, session, active, homeDirectory });
      return (message: Uint8Array) => run(agent.answer(message), { signal });
    }), { signal }).catch(() => refused);
    return async message => (await opened)(message);
  });
});
