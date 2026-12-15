import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { jiveServerFailure, JiveServerRefused, ProvisionAnswer, SystemConnection, type JiveServerError } from "@/modules/jive-server/interface";
import { readBase64, readBase64Url, bytesToBase64 } from "@/modules/security-key/bytes";
import { buildCeremony } from "@/modules/security-key/webauthn";
import { SignedInAccount, type SignInPage } from "@/modules/session/interface";
import { declaredGitRefusal, declaredGitResponse } from "@/modules/jive-server/declared-git-daemon";
import { operatorRefusal, operatorResponse } from "@/modules/jive-server/operator-daemon";
import { agentRefusal, organizationResponse } from "@/modules/signing-agent/organization-daemon";
import type { DaemonPeer, IExtensionDaemon } from "./interface";
import { PROTOCOL_VERSION, RequestEnvelope, type ConnectOutcome, type ProvisionOutcome, type DaemonRequest, type DaemonResponse, type ResponseEnvelope } from "./protocol";

const sessionChanged = "the Jive session changed";
const decodeRequestLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(RequestEnvelope));
const strictRequestLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(RequestEnvelope), { onExcessProperty: "error" });
const isoTime = (epochMs: number): string => new Date(epochMs).toISOString();

const StoredRepository = e.Schema.Struct({
  repositoryOwner: e.Schema.NonEmptyString,
  repositoryName: e.Schema.NonEmptyString,
});
const decodeStoredRepository = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(StoredRepository));

interface PreparedRepository {
  readonly repositoryOwner: string;
  readonly repositoryName: string;
}

export class ExtensionDaemonImpl extends implementing(modules.extensionDaemon).uses(
  modules.session,
  modules.machineSignIn,
  modules.machineIdentity,
  modules.npmCredentialPoster,
  modules.jiveServer,
  modules.createCache,
  OSPlatform,
  e.FileSystem.FileSystem,
) implements IExtensionDaemon {
  /**
   * The repository whose signing passkey answers npm, also stored in the jive home so a restart keeps it. The page
   * does not name one. Empty means refuse, and the page keeps the browser's own prompt.
   */
  private readonly preparedRepository = e.Ref.makeUnsafe(e.Option.none<PreparedRepository>());

  *answerLine({ line, ...peer }: Parameters<IExtensionDaemon["answerLine"]>[0]): EffectGen<ResponseEnvelope> {
    // A decode error would quote the line, which can hold a token or secret, so none is kept.
    const maybeEnvelope = decodeRequestLine(line);
    if (e.Option.isNone(maybeEnvelope)) {
      return { requestId: "", response: { _tag: "Failed", message: "the daemon could not read that request" } };
    }
    const { requestId, protocolVersion, request } = maybeEnvelope.value;
    if (request._tag === "OrganizationOperation" && e.Option.isNone(strictRequestLine(line))) {
      return { requestId, response: operatorRefusal };
    }
    if (request._tag === "ReadDeclaredGit" && e.Option.isNone(strictRequestLine(line))) {
      return { requestId, response: declaredGitRefusal };
    }
    if ((request._tag === "ReadOrganizationAgentKey" || request._tag === "OpenOrganizationAgent") &&
        e.Option.isNone(strictRequestLine(line))) return { requestId, response: agentRefusal };
    if (protocolVersion !== PROTOCOL_VERSION) {
      const older = protocolVersion < PROTOCOL_VERSION ? "the extension" : "jive";
      return { requestId, response: { _tag: "Failed", message: `the extension speaks protocol ${protocolVersion} and jive-daemon ${PROTOCOL_VERSION}; upgrade ${older}` } };
    }
    return {
      requestId,
      response: yield* e.pipe(
        e.Effect.gen(() => this.answer({ ...peer, request })),
        // A defect answers this request only; the connection keeps answering the ones after it.
        e.Effect.catchCause((cause) => e.pipe(
          e.Effect.logError(`Could not answer the extension's ${request._tag}: ${e.Cause.pretty(cause)}`),
          e.Effect.as<DaemonResponse>({ _tag: "Failed", message: `jive-daemon could not answer ${request._tag}` }),
        )),
      ),
    };
  }

  private *answer(input: DaemonPeer & { readonly request: DaemonRequest }): EffectGen<DaemonResponse> {
    const { request, caller, isInstalledJive, isInstalledSkillSync, isInstalledNativeHost } = input;
    const { session, machineSignIn, npmCredentialPoster } = this.dependencies;
    switch (request._tag) {
      case "OrganizationOperation":
        return yield* operatorResponse({ peer: input, operation: request.operation, sessions: session, server: this.dependencies.jiveServer });
      case "ReadDeclaredGit":
        return yield* declaredGitResponse({ peer: input, read: request.read, sessions: session, server: this.dependencies.jiveServer });
      case "ReadOrganizationAgentKey":
      case "OpenOrganizationAgent": {
        return yield* e.Effect.provideService(organizationResponse({
          request, peer: input, server: this.dependencies.jiveServer, sessions: session,
          homeDirectory: yield* this.dependencies.OSPlatform.getHomeDirectory(),
        }), e.FileSystem.FileSystem, this.getDependency(e.FileSystem.FileSystem));
      }
      case "GetWorkerToken": {
        if (isInstalledSkillSync !== true) return { _tag: "Refused", reason: "worker grants are available only to the installed skill-sync daemon" };
        const current = yield* session.current();
        const server = this.dependencies.jiveServer;
        const ask = server.workerToken?.bind(server);
        if (e.Option.isNone(current) || ask === undefined) return { _tag: "Refused", reason: "worker grants are unavailable" };
        const identity = this.dependencies.machineIdentity;
        const grant = yield* e.Effect.result(e.Effect.gen(() => ask({
          session: current.value, organization: request.organization, purpose: request.purpose,
          *sign(message) {
            return yield* e.pipe(
              e.Effect.gen(() => identity.sign(message)),
              e.Effect.mapError(() => new JiveServerRefused({ call: "/worker/token", reason: "This machine could not sign its worker request." })),
            );
          },
        })));
        if (e.Result.isFailure(grant)) return { _tag: "Refused", reason: "worker grants are unavailable" };
        return { _tag: "WorkerToken", organization: request.organization, purpose: request.purpose, ...grant.success };
      }
      case "GetSession":
      case "WhoAmI": {
        const renew = request._tag === "WhoAmI";
        const includeOrganizations = request._tag === "WhoAmI" && request.includeOrganizations === true && isInstalledJive;
        const account = yield* e.Effect.result(e.Effect.gen(() => session.whoIsSignedIn({ renew, includeOrganizations })));
        if (e.Result.isFailure(account)) {
          if (account.failure._tag === "SignInFailed") return { _tag: "Failed", message: account.failure.reason };
          if (account.failure._tag === "SessionChanged") {
            // Older status clients only recognize Failed for a check they should retry.
            return includeOrganizations ? { _tag: "Refused", reason: sessionChanged } : { _tag: "Failed", message: sessionChanged };
          }
          return { _tag: "Failed", message: `Jive's server could not check this machine's session: ${account.failure.reason}` };
        }
        return yield* SignedInAccount.$match(account.success, {
          Confirmed: ({ username, session: confirmed, organizations }) => e.Effect.succeed<DaemonResponse>({
            _tag: "SignedIn", username, expiresAt: isoTime(confirmed.expiresAt), confirmedByServer: true,
            ...(includeOrganizations && organizations !== undefined ? { organizations } : {}),
          }),
          Unconfirmed: ({ maybeUsername, session: unconfirmed, unreachableUrl }) => e.Effect.succeed<DaemonResponse>({
            _tag: "SignedIn",
            ...e.Option.match(maybeUsername, { onNone: () => ({}), onSome: (username) => ({ username }) }),
            expiresAt: isoTime(unconfirmed.expiresAt),
            confirmedByServer: false,
            unreachableServerUrl: unreachableUrl,
          }),
          SignedOut: () => e.Effect.map(e.Effect.gen(() => machineSignIn.waiting()), e.Option.match({
            onNone: (): DaemonResponse => ({ _tag: "SignedOut" }),
            onSome: (waiting): DaemonResponse => signingIn(waiting),
          })),
        });
      }
      case "StartSignIn": {
        if (request.requireOrganizationKeys && (!request.bindAttempt || !isInstalledJive || isInstalledNativeHost ||
            isInstalledSkillSync || input.organizationAgentOwner ||
            e.Option.isNone(yield* e.Effect.serviceOption(modules.organizationKeyDirectory)))) {
          return { _tag: "SignInFailed", reason: "The installed Jive CLI could not start an organization sign-in." };
        }
        const start = e.Effect.gen(() => machineSignIn.startOrJoin(caller));
        return yield* e.pipe(
          // Older clients and the browser can still sign in before all deployments support organization SSH.
          request.requireOrganizationKeys ? start : e.Effect.updateContext(start,
            (context: e.Context.Context<never>) => e.Context.omit(modules.organizationKeyDirectory)(context)),
          e.Effect.map((attempt): DaemonResponse => ({
            ...signingIn(attempt),
            ...(request.bindAttempt ? { attemptId: attempt.attemptId } : {}),
          })),
          e.Effect.catchTag("SignInFailed", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "SignInFailed", reason })),
        );
      }
      case "AwaitSignIn":
        return yield* e.pipe(
          e.Effect.gen(() => machineSignIn.awaitEnd(request.attemptId)),
          e.Effect.map(({ generation }): DaemonResponse => ({
            _tag: "SignInFinished",
            ...(request.attemptId === undefined ? {} : { attemptId: request.attemptId, generation }),
          })),
          e.Effect.catchTag("SignInFailed", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "SignInFailed", reason })),
        );
      case "SignOut":
      case "SignOutAndConfirm": {
        if (isInstalledJive !== true && !(request._tag === "SignOut" && isInstalledNativeHost === true)) {
          return { _tag: "Refused", reason: "This program cannot sign out. Run `jive user logout` with the jive installed beside jive-daemon." };
        }
        const removed = yield* e.Effect.result(e.Effect.gen(() => machineSignIn.signOut()));
        if (e.Result.isFailure(removed)) return { _tag: "Failed", message: removed.failure };
        return request._tag === "SignOut" ? { _tag: "SignedOut" } : { _tag: "SessionRemoved", sshKeyCacheCleared: true };
      }
      case "GetNpmConnectionReadiness": {
        if (e.Option.isNone(yield* session.current())) return { _tag: "NotReady", reason: "this machine is not signed in to Jive" };
        return e.Option.match(yield* npmCredentialPoster.unavailableBecause(), {
          onNone: (): DaemonResponse => ({ _tag: "Ready" }),
          onSome: (reason): DaemonResponse => ({ _tag: "NotReady", reason }),
        });
      }
      case "PostNpmCredential": {
        const maybeSession = yield* session.current();
        if (e.Option.isNone(maybeSession)) return { _tag: "Refused", reason: "this machine is no longer signed in to Jive" };
        return yield* e.pipe(
          e.Effect.gen(() => npmCredentialPoster.postNpmCredential({ session: maybeSession.value, credential: request.credential })),
          e.Effect.as<DaemonResponse>({ _tag: "Posted" }),
          e.Effect.catchTag("CredentialRefused", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "Refused", reason })),
        );
      }
      case "ListConnectable": {
        const maybeSession = yield* session.current();
        if (e.Option.isNone(maybeSession)) return { _tag: "Connectables", organizations: [] };
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.jiveServer.connectable({ session: maybeSession.value, system: request.system })),
          e.Effect.map((organizations): DaemonResponse => ({ _tag: "Connectables", organizations })),
          e.Effect.catchTags({
            JiveServerUnreachable: (error) => e.Effect.succeed<DaemonResponse>({ _tag: "Failed", message: jiveServerFailure(error) }),
            JiveServerRefused: (error) => e.Effect.succeed<DaemonResponse>({ _tag: "Failed", message: jiveServerFailure(error) }),
          }),
        );
      }
      case "ConnectSystem":
        return yield* this.connectSystem(request);
      case "PrepareSigningPasskey": {
        const repository = { repositoryOwner: request.repositoryOwner, repositoryName: request.repositoryName };
        const saved = yield* e.Effect.result(e.Effect.gen(() => this.storePrepared(repository)));
        if (e.Result.isFailure(saved)) return { _tag: "Failed", message: "jive-daemon could not remember which repository's signing passkey answers npm" };
        yield* e.Ref.set(this.preparedRepository, e.Option.some(repository));
        return { _tag: "SigningPasskeyPrepared" };
      }
      case "AnswerSecurityKey":
        return yield* this.answerSecurityKey(request);
      case "Provision":
        return yield* this.provision({ request, isInstalledJive });
      case "CreateOrganization":
      case "ListMemberOrganizations":
      case "ReadRegisteredRepositories":
      case "ListConnectors":
      case "ListWorkflows":
      case "ReadWorkflow":
      case "ChooseOrganizationRepository":
        return yield* this.organizationRequest({ request, isInstalledJive });
      case "ListCreatablePackages":
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.createCache.listPackages()),
          e.Effect.map((packages): DaemonResponse => ({ _tag: "CreatablePackages", packages })),
          e.Effect.catchTag("CreateCacheUnavailable", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "Failed", message: reason })),
        );
      case "GetCreatablePackage":
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.createCache.getPackage({ name: request.name })),
          e.Effect.map((found): DaemonResponse => ({ _tag: "CreatablePackage", package: found })),
          e.Effect.catchTags({
            PackageNotCreatable: ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "NotCreatable", reason }),
            CreateCacheUnavailable: ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "Failed", message: reason }),
          }),
        );
    }
  }

  /**
   * Builds the WebAuthn bytes from the page's own challenge, rpId and origin, and asks the server to sign
   * `authenticatorData || sha256(clientDataJSON)`. `ensureSigningPasskey` stores the private key in the
   * organization's keychain. The server returns raw `r‖s` and does not read those bytes. A refusal names no challenge.
   */
  private *answerSecurityKey(request: Extract<DaemonRequest, { readonly _tag: "AnswerSecurityKey" }>): EffectGen<DaemonResponse> {
    const prepared = yield* this.prepared();
    if (e.Option.isNone(prepared)) {
      return { _tag: "SecurityKeyRefused", reason: "this machine has not been told which repository's signing passkey answers npm" };
    }
    const { session, jiveServer } = this.dependencies;
    const maybeSession = yield* session.current();
    if (e.Option.isNone(maybeSession)) return { _tag: "SecurityKeyRefused", reason: "this machine is not signed in to Jive" };
    const checked = yield* e.Effect.result(e.Effect.gen(() => session.checkWithServer(maybeSession.value)));
    if (e.Result.isFailure(checked)) return { _tag: "SecurityKeyRefused", reason: "this machine is not signed in to Jive" };
    const live = checked.success;
    if (e.Option.isNone(live)) return { _tag: "SecurityKeyRefused", reason: "this machine is not signed in to Jive" };
    // checkWithServer returns the renewed expiry, but the original local session carries the generation.
    const signingSession = maybeSession.value;
    const changed = { _tag: "SecurityKeyRefused", reason: sessionChanged } as const;
    const challenge = readBase64Url(request.challenge);
    if (challenge._tag === "Rejected") return { _tag: "SecurityKeyRefused", reason: "the challenge is not base64url" };
    if (!(yield* session.isCurrent(signingSession))) return changed;
    const ensured = yield* e.Effect.result(e.Effect.gen(() => jiveServer.ensureSigningPasskey({
      session: signingSession,
      repositoryOwner: prepared.value.repositoryOwner,
      repositoryName: prepared.value.repositoryName,
    })));
    if (e.Result.isFailure(ensured)) return refused(ensured.failure);
    const credentialId = readBase64Url(ensured.success.credentialId);
    if (credentialId._tag === "Rejected") return { _tag: "SecurityKeyRefused", reason: "the signing passkey's credential id is not base64url" };
    const publicKeySpki = readBase64(ensured.success.publicKeySpki);
    if (publicKeySpki._tag === "Rejected") return { _tag: "SecurityKeyRefused", reason: "the signing passkey's public key is not base64" };
    const built = buildCeremony({
      kind: request.kind,
      challenge: challenge.bytes,
      rpId: request.rpId,
      origin: request.origin,
      crossOrigin: request.crossOrigin,
      credentialId: credentialId.bytes,
      publicKeySpki: publicKeySpki.bytes,
    });
    if (built._tag === "Rejected") return { _tag: "SecurityKeyRefused", reason: built.reason };
    if (!(yield* session.isCurrent(signingSession))) return changed;
    const signed = yield* e.Effect.result(e.Effect.gen(() => jiveServer.signWithSigningPasskey({
      session: signingSession,
      repositoryOwner: prepared.value.repositoryOwner,
      repositoryName: prepared.value.repositoryName,
      challenge: built.ceremony.signedBytes,
    })));
    if (e.Result.isFailure(signed)) return refused(signed.failure);
    if (!(yield* session.isCurrent(signingSession))) return changed;
    const ceremony = built.ceremony;
    const credential = bytesToBase64(credentialId.bytes);
    const clientDataJSON = bytesToBase64(ceremony.clientDataJSON);
    const authenticatorData = bytesToBase64(ceremony.authenticatorData);
    const signature = bytesToBase64(signed.success);
    if (ceremony._tag === "get") return { _tag: "SecurityKeyAnswer", credentialId: credential, clientDataJSON, authenticatorData, signature };
    return { _tag: "SecurityKeyAnswer", credentialId: credential, clientDataJSON, authenticatorData, signature, attestationObject: bytesToBase64(ceremony.attestationObject) };
  }

  /**
   * Provisions with this machine's session, a person's: the server decides what that account may provision. The answer
   * may carry a credential, so any program but the installed `jive` is refused before the session is read. That refuses
   * the native host, which relays the browser extension, and a program whose executable can't be read.
   */
  private *provision({ request, isInstalledJive }: { readonly request: Extract<DaemonRequest, { readonly _tag: "Provision" }>; readonly isInstalledJive: boolean }): EffectGen<ProvisionOutcome> {
    if (!isInstalledJive) {
      return { _tag: "ProvisionRefused", reason: "jive-daemon provisions only for the jive installed beside it; if this is that jive, upgrade it and restart jive-daemon" };
    }
    const maybeSession = yield* this.dependencies.session.current();
    if (e.Option.isNone(maybeSession)) return { _tag: "ProvisionRefused", reason: "this machine is not signed in to Jive; run `jive login` first" };
    return yield* e.pipe(
      e.Effect.gen(() => this.dependencies.jiveServer.provision({
        session: maybeSession.value,
        kind: request.kind,
        instance: request.instance,
        maybePipeline: e.Option.some({
          repository: { owner: request.repositoryOwner, name: request.repositoryName },
          maybeEnvironment: e.Option.fromUndefinedOr(request.environment),
        }),
      })),
      e.Effect.map(ProvisionAnswer.$match({
        Ready: ({ instanceId, outputs }): ProvisionOutcome => ({ _tag: "ProvisionReady", instanceId, outputs }),
        InProgress: ({ retryAfterSeconds }): ProvisionOutcome => ({ _tag: "ProvisionInProgress", retryAfterSeconds }),
        PersonNeeded: ({ reason, url }): ProvisionOutcome => ({ _tag: "ProvisionPersonNeeded", reason, url }),
        PasskeyApproval: ({ reason, url, rpId, passkeyId }): ProvisionOutcome => ({
          _tag: "ProvisionPasskeyApproval", reason, url, rpId, ...(passkeyId === undefined ? {} : { passkeyId }),
        }),
        Refused: ({ reason }): ProvisionOutcome => ({ _tag: "ProvisionRefused", reason }),
      })),
      e.Effect.catchTags({
        JiveServerUnreachable: (error) => e.Effect.succeed<ProvisionOutcome>({ _tag: "ProvisionRefused", reason: jiveServerFailure(error) }),
        JiveServerRefused: (error) => e.Effect.succeed<ProvisionOutcome>({ _tag: "ProvisionRefused", reason: jiveServerFailure(error) }),
      }),
    );
  }

  /** Sends the one-time code to Jive with this machine's session; the server decides whether that account may. */
  private *connectSystem({ system, oneTimeCode }: Extract<DaemonRequest, { readonly _tag: "ConnectSystem" }>): EffectGen<ConnectOutcome> {
    const maybeSession = yield* this.dependencies.session.current();
    if (e.Option.isNone(maybeSession)) return { _tag: "SystemNotConnected", reason: "this machine is not signed in to Jive" };
    return yield* e.pipe(
      e.Effect.gen(() => this.dependencies.jiveServer.connectSystem({ session: maybeSession.value, system, oneTimeCode })),
      e.Effect.map(SystemConnection.$match({
        Connected: ({ account, maybePreviousNotEnded }): ConnectOutcome => ({
          _tag: "SystemConnected",
          account,
          ...e.Option.match(maybePreviousNotEnded, { onNone: () => ({}), onSome: (previousNotEnded) => ({ previousNotEnded }) }),
        }),
        Refused: ({ reason }): ConnectOutcome => ({ _tag: "SystemNotConnected", reason }),
      })),
      e.Effect.catchTags({
        JiveServerUnreachable: (error) => e.Effect.succeed<ConnectOutcome>({ _tag: "SystemNotConnected", reason: jiveServerFailure(error) }),
        JiveServerRefused: (error) => e.Effect.succeed<ConnectOutcome>({ _tag: "SystemNotConnected", reason: jiveServerFailure(error) }),
      }),
    );
  }

  /**
   * Organization reads and changes act as the person. Check the installed CLI's
   * socket peer before reading the saved session. The server decides which operations that person may perform.
   */
  private *organizationRequest({ request, isInstalledJive }: { readonly request: Extract<DaemonRequest, { readonly _tag: "CreateOrganization" | "ChooseOrganizationRepository" | "ListMemberOrganizations" | "ReadRegisteredRepositories" | "ListConnectors" | "ListWorkflows" | "ReadWorkflow" }>; readonly isInstalledJive: boolean }): EffectGen<DaemonResponse> {
    const refuse = (reason: string): DaemonResponse => ({ _tag: request._tag === "CreateOrganization" ? "OrganizationRefused" : "Refused", reason });
    if (!isInstalledJive) return refuse("jive-daemon handles organization requests only for the jive installed beside it; if this is that jive, upgrade it and restart jive-daemon");
    const signedOut = "this machine is not signed in to Jive; run `jive login` first";
    const { jiveServer, session: sessions } = this.dependencies;
    const mutation = request._tag === "CreateOrganization" || request._tag === "ChooseOrganizationRepository";
    const initial = yield* e.Effect.result(e.Effect.gen(() => mutation ? sessions.current() : sessions.readCurrent()));
    if (e.Result.isFailure(initial)) return refuse(initial.failure.reason);
    if (e.Option.isNone(initial.success)) return refuse(signedOut);
    const session = initial.success.value;
    const isCurrent = () => sessions.isCurrent(session);
    if (request._tag === "ReadRegisteredRepositories") {
      // Transport failures contain internal addresses. Never relay diagnostics or a partial inventory.
      return yield* e.pipe(
        e.Effect.gen(() => jiveServer.readRegisteredRepositories({ session, read: request.read, isCurrent })),
        e.Effect.map((answer): DaemonResponse => ({ _tag: "RepositoryAnswer", answer })),
        e.Effect.catchCause(() => e.Effect.succeed(refuse("Jive could not confirm repository access for this sign-in."))),
      );
    }
    const response = yield* e.pipe(
      e.Effect.gen(function* (): EffectGen<DaemonResponse, JiveServerError> {
        if (request._tag === "ListMemberOrganizations") {
          return { _tag: "MemberOrganizations", organizations: yield* jiveServer.memberOrganizations(session) };
        }
        if (request._tag === "ListConnectors") {
          return { _tag: "Connectors", mounts: yield* jiveServer.listConnectors({ session, name: request.name, isCurrent }) };
        }
        if (request._tag === "ListWorkflows") {
          return { _tag: "Workflows", names: yield* jiveServer.listWorkflows({ session, name: request.name, isCurrent }) };
        }
        if (request._tag === "ReadWorkflow") {
          return { _tag: "WorkflowAnswer", answer: yield* jiveServer.readWorkflow({ session, read: request.read, isCurrent }) };
        }
        if (request._tag === "ChooseOrganizationRepository") {
          const selection = yield* jiveServer.chooseOrganizationRepository({ session, name: request.name, repository: request.repository });
          return { _tag: "OrganizationRepositorySelection", selection };
        }
        const { url } = yield* jiveServer.createOrganization({ session, name: request.name, convexServer: request.convexServer });
        return { _tag: "OrganizationCreated", url };
      }),
      e.Effect.catchTag(["JiveServerUnreachable", "JiveServerRefused"], (error) => e.Effect.succeed(refuse(jiveServerFailure(error)))),
    );
    // A write may already have taken effect. Only discard delayed reads, including their diagnostics.
    if (mutation || (yield* isCurrent())) return response;
    const current = yield* e.Effect.result(e.Effect.gen(() => sessions.readCurrent()));
    if (e.Result.isFailure(current)) return refuse(current.failure.reason);
    return refuse(e.Option.isNone(current.success) ? signedOut : sessionChanged);
  }

  /** This process's repository, or the one stored for the next start of the daemon. */
  private *prepared(): EffectGen<e.Option.Option<PreparedRepository>> {
    const current = yield* e.Ref.get(this.preparedRepository);
    if (e.Option.isSome(current)) return current;
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { signingPasskeyRepositoryFile } = yield* this.paths();
    const stored = e.Option.flatMap(yield* e.Effect.option(fs.readFileString(signingPasskeyRepositoryFile)), decodeStoredRepository);
    if (e.Option.isSome(stored)) yield* e.Ref.set(this.preparedRepository, stored);
    return stored;
  }

  /** Written beside the target and renamed over it, so a restart never reads a half-written repository. */
  private *storePrepared(repository: PreparedRepository): EffectGen<void, e.PlatformError.PlatformError> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { signingPasskeyRepositoryFile } = yield* this.paths();
    const staging = `${signingPasskeyRepositoryFile}.${process.pid}.tmp`;
    yield* fs.makeDirectory(path.dirname(signingPasskeyRepositoryFile), { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(staging, `${JSON.stringify(repository)}\n`, { mode: 0o600 });
    yield* fs.chmod(staging, 0o600);
    yield* fs.rename(staging, signingPasskeyRepositoryFile);
  }

  private *paths() {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
  }
}

const refused = (error: JiveServerError): DaemonResponse => {
  const failure = jiveServerFailure(error);
  const reason = failure.includes("challenge") ? "Jive could not sign" : failure;
  return { _tag: "SecurityKeyRefused", reason };
};

function signingIn(request: SignInPage & { readonly expiresAt: number }): Extract<DaemonResponse, { readonly _tag: "SigningIn" }> {
  return { _tag: "SigningIn", loginUrl: request.loginUrl, expiresAt: isoTime(request.expiresAt), approvalDevices: request.approvalDevices };
}
