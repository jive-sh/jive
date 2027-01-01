import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { CONNECTORS_ON_ACTION } from "jive-abstract-organization/app/connectors/on-client.js";
import { modules } from "@/modules";
import { organizationKeyFailure } from "@/modules/organization-key/interface";
import {
  jiveServerFailure,
  ProvisionAnswer,
  SystemConnection,
  type JiveServerError,
  type OpenedSignInRequest,
  type SignInCaller,
} from "@/modules/jive-server/interface";
import { OrganizationNames, type Memberships } from "@/modules/jive-server/memberships";
import { bytesToBase64, bytesToBase64Url, readBase64, readBase64Url } from "@/modules/security-key/bytes";
import { buildCeremony } from "@/modules/security-key/webauthn";
import { SignedInAccount } from "@/modules/session/interface";
import type { CheckInstalledPeer, IExtensionDaemon } from "./interface";
import {
  programSignedMessage,
  PROTOCOL_VERSION,
  RequestEnvelope,
  type ConnectOutcome,
  type ProvisionOutcome,
  type DaemonRequest,
  type DaemonResponse,
  type ResponseEnvelope,
} from "./protocol";

const decodeRequestLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(RequestEnvelope));
const isoTime = (epochMs: number): string => new Date(epochMs).toISOString();
/**
 * The longest a worker waits on one subscription. A query reads the clock only when it runs, so a session that expires
 * during a wait is refused when the worker subscribes again, at most this long later.
 */
const MAX_WORKER_QUERY_WAIT_MS = 10 * 60_000;

export class ExtensionDaemonImpl
  extends implementing(modules.extensionDaemon).uses(
    modules.session,
    modules.organizationKey,
    modules.machineSignIn,
    modules.machineIdentity,
    modules.npmCredentialPoster,
    modules.jiveServer,
    modules.createCache,
    modules.completionCache,
    modules.liveQuery,
  )
  implements IExtensionDaemon
{
  /** The wait each organization and program has on a worker query now, ended early by completing it. */
  private readonly workerQueryWaits = new Map<string, e.Deferred.Deferred<boolean>>();

  *answerLine({ line, caller, isInstalled }: Parameters<IExtensionDaemon["answerLine"]>[0]): EffectGen<ResponseEnvelope> {
    // A decode error would quote the line, which can hold a token or secret, so none is kept.
    const maybeEnvelope = decodeRequestLine(line);
    if (e.Option.isNone(maybeEnvelope)) {
      return {
        requestId: "",
        response: {
          _tag: "Failed",
          message: "the daemon could not read that request",
        },
      };
    }
    const { requestId, protocolVersion, request } = maybeEnvelope.value;
    if (protocolVersion !== PROTOCOL_VERSION) {
      const older = protocolVersion < PROTOCOL_VERSION ? "the client" : "jive";
      return {
        requestId,
        response: {
          _tag: "Failed",
          message: `the client speaks protocol ${protocolVersion} and jive-daemon ${PROTOCOL_VERSION}; upgrade ${older}`,
        },
      };
    }
    return {
      requestId,
      response: yield* e.pipe(
        e.Effect.gen(() => this.answer({ request, caller, isInstalled })),
        // A defect answers this request only; the connection keeps answering the ones after it.
        e.Effect.catchCause((cause) =>
          e.pipe(
            e.Effect.logError(`Could not answer ${request._tag}: ${e.Cause.pretty(cause)}`),
            e.Effect.as<DaemonResponse>({
              _tag: "Failed",
              message: `jive-daemon could not answer ${request._tag}`,
            }),
          ),
        ),
      ),
    };
  }

  /**
   * One wait on a worker query, live: its first answer that differs from the skipped one, or that it ended with none.
   * There is one wait per organization and program, in `workerQueryWaits`: a new one ends the one before it, and the
   * subscription ends with the wait, whether it answers, runs out, is replaced, or its connection closes (which
   * interrupts it). An answer holding a credential is refused.
   */
  private *awaitWorkerQuery(input: {
    readonly key: string;
    readonly url: string;
    readonly path: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly withheld: ReadonlyArray<string>;
    readonly maybeSkipJson: e.Option.Option<string>;
    readonly untilMs: number;
  }): EffectGen<DaemonResponse> {
    const { key, withheld } = input;
    const replaced = yield* e.Deferred.make<boolean>();
    const maybeEarlier = e.Option.fromUndefinedOr(this.workerQueryWaits.get(key));
    if (e.Option.isSome(maybeEarlier)) yield* e.Deferred.succeed(maybeEarlier.value, true);
    this.workerQueryWaits.set(key, replaced);
    const watched = yield* e.pipe(
      e.Effect.raceFirst(
        e.Effect.gen(() => this.dependencies.liveQuery.nextDifferent(input)),
        e.Effect.as(e.Deferred.await(replaced), e.Option.none<string>()),
      ),
      e.Effect.result,
      e.Effect.ensuring(
        e.Effect.sync(() => {
          if (e.Option.contains(e.Option.fromUndefinedOr(this.workerQueryWaits.get(key)), replaced)) this.workerQueryWaits.delete(key);
        }),
      ),
    );
    if (e.Result.isFailure(watched)) return { _tag: "Refused", reason: watched.failure.reason };
    if (e.Option.isNone(watched.success)) return { _tag: "WorkerQueryWaitEnded" };
    const valueJson = watched.success.value;
    if (withheld.some((credential) => valueJson.includes(credential))) return { _tag: "Refused", reason: "The server returned a credential in its reply." };
    return { _tag: "WorkerQueryAnswer", valueJson };
  }

  private *answer({
    request,
    caller,
    isInstalled,
  }: {
    readonly request: DaemonRequest;
    readonly caller: SignInCaller;
    readonly isInstalled: CheckInstalledPeer;
  }): EffectGen<DaemonResponse> {
    const { session, machineSignIn, npmCredentialPoster } = this.dependencies;
    switch (request._tag) {
      case "ProxyOrganizationWorkerFunction": {
        if (!isInstalled("skill-sync")) {
          return {
            _tag: "Refused",
            reason: "worker proxy requests are available only to the installed skill-sync daemon",
          };
        }
        const maybeSession = yield* request.path === CONNECTORS_ON_ACTION ? session.currentUser() : session.current();
        if (e.Option.isNone(maybeSession)) {
          this.dependencies.jiveServer.clearOrganizationDirectoryCache();
          return {
            _tag: "Refused",
            reason: "this machine is not signed in to Jive",
          };
        }
        const answer = yield* e.Effect.result(
          e.Effect.gen(() =>
            this.dependencies.jiveServer.proxyOrganizationWorkerFunction({
              session: maybeSession.value,
              organization: request.organization,
              kind: request.kind,
              path: request.path,
              argsJson: request.argsJson,
            }),
          ),
        );
        if (e.Result.isFailure(answer)) return { _tag: "Refused", reason: jiveServerFailure(answer.failure) };
        return {
          _tag: "ProxiedWorkerFunction",
          status: answer.success.status,
          bodyJson: answer.success.bodyJson,
        };
      }
      case "ProxyOrganizationWorkerHttp": {
        if (!isInstalled("skill-sync")) {
          return {
            _tag: "Refused",
            reason: "worker proxy requests are available only to the installed skill-sync daemon",
          };
        }
        const maybeSession = yield* session.current();
        if (e.Option.isNone(maybeSession)) {
          this.dependencies.jiveServer.clearOrganizationDirectoryCache();
          return {
            _tag: "Refused",
            reason: "this machine is not signed in to Jive",
          };
        }
        const answer = yield* e.Effect.result(
          e.Effect.gen(() =>
            this.dependencies.jiveServer.proxyOrganizationWorkerHttp({
              session: maybeSession.value,
              organization: request.organization,
              method: request.method,
              pathAndQuery: request.pathAndQuery,
              maybeContentType: request.contentType,
              maybeBodyBase64: request.bodyBase64,
            }),
          ),
        );
        if (e.Result.isFailure(answer)) return { _tag: "Refused", reason: jiveServerFailure(answer.failure) };
        return {
          _tag: "ProxiedWorkerHttp",
          status: answer.success.status,
          contentType: answer.success.maybeContentType,
          bodyBase64: answer.success.bodyBase64,
        };
      }
      case "AwaitOrganizationWorkerQuery": {
        if (!isInstalled("skill-sync")) {
          return {
            _tag: "Refused",
            reason: "worker proxy requests are available only to the installed skill-sync daemon",
          };
        }
        const maybeSession = yield* session.current();
        if (e.Option.isNone(maybeSession)) {
          this.dependencies.jiveServer.clearOrganizationDirectoryCache();
          return {
            _tag: "Refused",
            reason: "this machine is not signed in to Jive",
          };
        }
        const target = yield* e.Effect.result(
          e.Effect.gen(() =>
            this.dependencies.jiveServer.liveWorkerQuery({
              session: maybeSession.value,
              organization: request.organization,
              path: request.path,
              argsJson: request.argsJson,
            }),
          ),
        );
        if (e.Result.isFailure(target)) return { _tag: "Refused", reason: jiveServerFailure(target.failure) };
        const now = yield* e.Clock.currentTimeMillis;
        return yield* e.Effect.gen(() =>
          this.awaitWorkerQuery({
            key: JSON.stringify([request.organization, caller.executableNames]),
            path: request.path,
            ...target.success,
            maybeSkipJson: request.skipJson,
            untilMs: now + Math.min(Math.max(0, request.waitSeconds * 1000), MAX_WORKER_QUERY_WAIT_MS),
          }),
        );
      }
      case "GetSession":
      case "WhoAmI": {
        const renew = request._tag === "WhoAmI";
        const account = yield* e.Effect.result(e.Effect.gen(() => session.whoIsSignedIn({ renew })));
        if (e.Result.isFailure(account)) {
          return {
            _tag: "Failed",
            message: `Jive's server could not check this machine's session: ${account.failure.reason}`,
          };
        }
        // Ask with the renewed token only. A second lookup through the CLI could read a different person's session.
        let maybeMemberships = e.Option.none<Memberships>();
        const listMemberships = request._tag === "WhoAmI" && e.Option.isSome(e.Option.fromUndefinedOr(request.includeOrganizations));
        if (listMemberships && isInstalled("jive") && account.success._tag === "Confirmed") {
          const confirmed = account.success.session;
          const sameSession = (current: { readonly sessionToken: string }) => current.sessionToken === confirmed.sessionToken;
          if (e.Option.exists(yield* session.currentUser(), sameSession)) {
            const directory = yield* e.pipe(
              e.Effect.gen(() => this.dependencies.jiveServer.listMemberships(confirmed)),
              e.Effect.timeout(e.Duration.seconds(8)),
              e.Effect.result,
            );
            const stillSignedIn = e.Option.exists(yield* session.currentUser(), sameSession);
            if (stillSignedIn && e.Result.isSuccess(directory)) {
              maybeMemberships = e.Option.some(directory.success);
            }
          }
        }
        return yield* SignedInAccount.$match(account.success, {
          Confirmed: ({ username, session: confirmed }) =>
            e.Effect.succeed<DaemonResponse>({
              _tag: "SignedIn",
              username: e.Option.some(username),
              expiresAt: isoTime(confirmed.expiresAt),
              confirmedByServer: true,
              unreachableServerUrl: e.Option.none(),
              ...e.Option.getOrElse(maybeMemberships, () => ({})),
            }),
          Unconfirmed: ({ maybeUsername, session: unconfirmed, unreachableUrl }) =>
            e.Effect.succeed<DaemonResponse>({
              _tag: "SignedIn",
              username: maybeUsername,
              expiresAt: isoTime(unconfirmed.expiresAt),
              confirmedByServer: false,
              unreachableServerUrl: e.Option.some(unreachableUrl),
            }),
          SignedOut: () => {
            this.dependencies.jiveServer.clearOrganizationDirectoryCache();
            return e.Effect.map(
              e.Effect.gen(() => machineSignIn.waiting()),
              e.Option.match({
                onNone: (): DaemonResponse => ({ _tag: "SignedOut" }),
                onSome: (waiting): DaemonResponse => signingIn(waiting),
              }),
            );
          },
        });
      }
      case "StartSignIn":
        return yield* e.pipe(
          e.Effect.gen(() => machineSignIn.startOrJoin(caller)),
          e.Effect.map(signingIn),
          e.Effect.catchTag("SignInFailed", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "SignInFailed", reason })),
        );
      case "AwaitSignIn":
        return yield* e.pipe(
          e.Effect.gen(() => machineSignIn.awaitEnd()),
          e.Effect.tap(() => e.Effect.sync(() => this.dependencies.jiveServer.clearOrganizationDirectoryCache())),
          e.Effect.tap(() => e.Effect.gen(() => this.dependencies.completionCache.sessionChanged())),
          e.Effect.as<DaemonResponse>({ _tag: "SignInFinished" }),
          e.Effect.catchTag("SignInFailed", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "SignInFailed", reason })),
        );
      case "SignOut":
      case "SignOutAndConfirm": {
        const clearKeys = request._tag === "SignOutAndConfirm";
        if (clearKeys && !isInstalled("jive")) {
          return {
            _tag: "Refused",
            reason: "Run `jive user logout` with the jive installed beside jive-daemon.",
          };
        }
        // The legacy socket request never granted arbitrary clients permission to remove cached SSH keys.
        const removed = yield* e.Effect.result(e.Effect.gen(() => machineSignIn.signOut({ clearKeys })));
        this.dependencies.jiveServer.clearOrganizationDirectoryCache();
        yield* this.dependencies.completionCache.sessionChanged();
        if (e.Result.isFailure(removed)) return { _tag: "Failed", message: removed.failure.reason };
        return request._tag === "SignOut" ? { _tag: "SignedOut" } : { _tag: "SessionRemoved", sshKeyCacheCleared: true };
      }
      case "GetNpmConnectionReadiness": {
        if (e.Option.isNone(yield* session.current()))
          return {
            _tag: "NotReady",
            reason: "this machine is not signed in to Jive",
          };
        return e.Option.match(yield* npmCredentialPoster.unavailableBecause(), {
          onNone: (): DaemonResponse => ({ _tag: "Ready" }),
          onSome: (reason): DaemonResponse => ({ _tag: "NotReady", reason }),
        });
      }
      case "PostNpmCredential": {
        const maybeSession = yield* session.current();
        if (e.Option.isNone(maybeSession))
          return {
            _tag: "Refused",
            reason: "this machine is no longer signed in to Jive",
          };
        return yield* e.pipe(
          e.Effect.gen(() =>
            npmCredentialPoster.postNpmCredential({
              session: maybeSession.value,
              credential: request.credential,
            }),
          ),
          e.Effect.as<DaemonResponse>({ _tag: "Posted" }),
          e.Effect.catchTag("CredentialRefused", ({ reason }) => e.Effect.succeed<DaemonResponse>({ _tag: "Refused", reason })),
        );
      }
      case "ListConnectable": {
        const maybeSession = yield* session.current();
        if (e.Option.isNone(maybeSession)) return { _tag: "Connectables", organizations: [] };
        return yield* e.pipe(
          e.Effect.gen(() =>
            this.dependencies.jiveServer.connectable({
              session: maybeSession.value,
              system: request.system,
            }),
          ),
          e.Effect.map((organizations): DaemonResponse => ({
            _tag: "Connectables",
            organizations,
          })),
          e.Effect.catchTags({
            JiveServerUnreachable: (error) =>
              e.Effect.succeed<DaemonResponse>({
                _tag: "Failed",
                message: jiveServerFailure(error),
              }),
            JiveServerRefused: (error) =>
              e.Effect.succeed<DaemonResponse>({
                _tag: "Failed",
                message: jiveServerFailure(error),
              }),
          }),
        );
      }
      case "ConnectSystem":
        return yield* this.connectSystem(request);
      case "AnswerSecurityKey":
        return yield* this.answerSecurityKey(request);
      case "ResolveGitHostOrganization":
        if (!isInstalled("jive"))
          return {
            _tag: "Refused",
            reason: "Only the jive installed beside jive-daemon can resolve a Git host organization.",
          };
        return yield* this.resolveGitHostOrganization(request.owner);
      case "GetOrganizationSshPublicKey":
        return yield* this.organizationSshPublicKey(request);
      case "Provision":
        return yield* this.provision({
          request,
          isInstalledJive: isInstalled("jive"),
        });
      case "CreateOrganization":
      case "ChooseOrganizationRepository":
        return yield* this.organizationRequest({
          request,
          isInstalledJive: isInstalled("jive"),
        });
      case "DescribeMachine":
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.machineIdentity.describe()),
          e.Effect.map((machine): DaemonResponse => ({
            _tag: "MachineDescribed",
            ...machine,
          })),
          e.Effect.catchTag("MachineKeyUnavailable", ({ detail }) =>
            e.Effect.succeed<DaemonResponse>({
              _tag: "Failed",
              message: `this machine's key: ${detail}`,
            }),
          ),
        );
      case "SignAsMachine": {
        if (!isInstalled(request.program))
          return {
            _tag: "Refused",
            reason: `jive-daemon signs as this machine for ${request.program} only when the installed ${request.program} daemon asks`,
          };
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.machineIdentity.sign(programSignedMessage(request))),
          e.Effect.map((signature): DaemonResponse => ({
            _tag: "MachineSigned",
            signature,
          })),
          e.Effect.catchTag("MachineKeyUnavailable", ({ detail }) =>
            e.Effect.succeed<DaemonResponse>({
              _tag: "Failed",
              message: `this machine's key: ${detail}`,
            }),
          ),
        );
      }
      case "GetCompletions": {
        const { completionCache } = this.dependencies;
        const snapshot = isInstalled("jive") ? yield* completionCache.snapshot(request) : { index: yield* completionCache.publicIndex(), organizations: [] };
        return { _tag: "Completions", snapshot };
      }
      case "ListCreatablePackages":
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.createCache.listPackages()),
          e.Effect.map((packages): DaemonResponse => ({
            _tag: "CreatablePackages",
            packages,
          })),
          e.Effect.catchTag("CreateCacheUnavailable", ({ reason }) =>
            e.Effect.succeed<DaemonResponse>({
              _tag: "Failed",
              message: reason,
            }),
          ),
        );
      case "GetCreatablePackage":
        return yield* e.pipe(
          e.Effect.gen(() => this.dependencies.createCache.getPackage({ name: request.name })),
          e.Effect.map((found): DaemonResponse => ({
            _tag: "CreatablePackage",
            package: found,
          })),
          e.Effect.catchTags({
            PackageNotCreatable: ({ reason }) =>
              e.Effect.succeed<DaemonResponse>({
                _tag: "NotCreatable",
                reason,
              }),
            CreateCacheUnavailable: ({ reason }) =>
              e.Effect.succeed<DaemonResponse>({
                _tag: "Failed",
                message: reason,
              }),
          }),
        );
    }
  }

  /**
   * Answers one WebAuthn create or get using `request.organization`'s passkey on that organization's Convex server
   * (authenticated via a locally derived per-organization `sessionToken`). On `create`, calls `keys:createPasskey` only (`fmt: "none"`
   * needs no signing). On `get`, calls `keys:lookupPasskey` first, refuses when unregistered or excluded by
   * `allowCredentials` (so personal passkeys fall through), and signs `authenticatorData || sha256(clientDataJSON)`
   * through `keys:signPasskeyAssertion`. A refusal never leaks the challenge.
   */
  private *answerSecurityKey(request: Extract<DaemonRequest, { readonly _tag: "AnswerSecurityKey" }>): EffectGen<DaemonResponse> {
    const { session, jiveServer } = this.dependencies;
    const maybeSession = yield* session.current();
    if (e.Option.isNone(maybeSession))
      return {
        _tag: "SecurityKeyRefused",
        reason: "this machine is not signed in to Jive",
      };
    const checked = yield* e.Effect.result(e.Effect.gen(() => session.checkWithServer(maybeSession.value, { renew: false })));
    if (e.Result.isFailure(checked))
      return {
        _tag: "SecurityKeyRefused",
        reason: "this machine is not signed in to Jive",
      };
    const maybeLive = checked.success;
    if (e.Option.isNone(maybeLive))
      return {
        _tag: "SecurityKeyRefused",
        reason: "this machine is not signed in to Jive",
      };
    const signingSession = maybeLive.value.session;
    const challenge = readBase64Url(request.challenge);
    if (challenge._tag === "Rejected")
      return {
        _tag: "SecurityKeyRefused",
        reason: "the challenge is not base64url",
      };

    if (request.kind === "create") {
      const created = yield* e.Effect.result(
        e.Effect.gen(() =>
          jiveServer.createOrganizationPasskey({
            session: signingSession,
            organization: request.organization,
            rpId: request.rpId,
            origin: request.origin,
            challenge: request.challenge,
          }),
        ),
      );
      if (e.Result.isFailure(created)) return refused(created.failure, request.challenge);
      const credentialId = readBase64Url(created.success.credentialId);
      if (credentialId._tag === "Rejected")
        return {
          _tag: "SecurityKeyRefused",
          reason: "the passkey's credential id is not base64url",
        };
      const publicKeySpki = readBase64(created.success.publicKeySpki);
      if (publicKeySpki._tag === "Rejected")
        return {
          _tag: "SecurityKeyRefused",
          reason: "the passkey's public key is not base64",
        };
      const built = buildCeremony({
        kind: "create",
        challenge: challenge.bytes,
        rpId: request.rpId,
        origin: request.origin,
        crossOrigin: request.crossOrigin,
        credentialId: credentialId.bytes,
        publicKeySpki: publicKeySpki.bytes,
      });
      if (built._tag === "Rejected") return { _tag: "SecurityKeyRefused", reason: built.reason };
      if (built.ceremony._tag !== "create")
        return {
          _tag: "SecurityKeyRefused",
          reason: "unexpected WebAuthn ceremony type",
        };
      return {
        _tag: "SecurityKeyAnswer",
        credentialId: bytesToBase64(credentialId.bytes),
        clientDataJSON: bytesToBase64(built.ceremony.clientDataJSON),
        authenticatorData: bytesToBase64(built.ceremony.authenticatorData),
        signature: e.Option.none(),
        attestationObject: e.Option.some(bytesToBase64(built.ceremony.attestationObject)),
      };
    }

    const lookedUp = yield* e.Effect.result(
      e.Effect.gen(() =>
        jiveServer.lookupOrganizationPasskey({
          session: signingSession,
          organization: request.organization,
          rpId: request.rpId,
        }),
      ),
    );
    if (e.Result.isFailure(lookedUp)) return refused(lookedUp.failure, request.challenge);
    if (e.Option.isNone(lookedUp.success)) {
      return {
        _tag: "SecurityKeyRefused",
        reason: `organization ${request.organization} has no passkey registered for ${request.rpId}`,
      };
    }
    const passkey = lookedUp.success.value;
    const credentialId = readBase64Url(passkey.credentialId);
    if (credentialId._tag === "Rejected")
      return {
        _tag: "SecurityKeyRefused",
        reason: "the passkey's credential id is not base64url",
      };
    // A page that allows none in particular takes any.
    if (e.Option.exists(request.allowCredentials, (allowed) => allowed.length > 0 && !matchesAllowedCredential(allowed, credentialId.bytes))) {
      return {
        _tag: "SecurityKeyRefused",
        reason: `allowCredentials does not include organization ${request.organization}'s passkey`,
      };
    }
    const built = buildCeremony({
      kind: "get",
      challenge: challenge.bytes,
      rpId: request.rpId,
      origin: request.origin,
      crossOrigin: request.crossOrigin,
      credentialId: credentialId.bytes,
    });
    if (built._tag === "Rejected") return { _tag: "SecurityKeyRefused", reason: built.reason };
    const ceremony = built.ceremony;
    if (ceremony._tag !== "get")
      return {
        _tag: "SecurityKeyRefused",
        reason: "unexpected WebAuthn ceremony type",
      };
    const signed = yield* e.Effect.result(
      e.Effect.gen(() =>
        jiveServer.signOrganizationPasskeyAssertion({
          session: signingSession,
          organization: request.organization,
          rpId: request.rpId,
          credentialId: passkey.credentialId,
          signedBytes: ceremony.signedBytes,
        }),
      ),
    );
    if (e.Result.isFailure(signed)) return refused(signed.failure, request.challenge);
    return {
      _tag: "SecurityKeyAnswer",
      credentialId: bytesToBase64(credentialId.bytes),
      clientDataJSON: bytesToBase64(ceremony.clientDataJSON),
      authenticatorData: bytesToBase64(ceremony.authenticatorData),
      signature: e.Option.some(bytesToBase64(signed.success)),
      attestationObject: e.Option.none(),
    };
  }

  /** An unanswered server could declare the same owner. Bound the entire lookup below the client's 15-second deadline. */
  private *resolveGitHostOrganization(owner: string): EffectGen<DaemonResponse> {
    const { session, jiveServer } = this.dependencies;
    const maybeSession = yield* session.currentUser();
    if (e.Option.isNone(maybeSession))
      return {
        _tag: "Refused",
        reason: "Run `jive user login` to resolve a Git host organization.",
      };
    const user = maybeSession.value;
    const wanted = owner.toLowerCase();
    // Keep each outstanding lookup until it answers. One refusal must not hide the other organizations that need attention.
    const problems = new Map<string, string>();
    const directory = yield* e.pipe(
      e.Effect.gen(function* () {
        const organizations = yield* jiveServer.listOrganizations(user);
        if (!e.Schema.is(OrganizationNames)(organizations)) return yield* e.Effect.fail("Invalid organization list");
        return yield* e.Effect.forEach(
          new Set(organizations),
          (organization) =>
            e.Effect.gen(function* () {
              problems.set(organization, `Git host lookup timed out waiting for ${organization}. Try again.`);
              const lookup = yield* e.Effect.result(e.Effect.gen(() => jiveServer.declaredGitHostOrganizations({ session: user, organization })));
              if (e.Result.isFailure(lookup)) {
                const reason =
                  lookup.failure._tag === "JiveServerUnreachable"
                    ? `Could not reach ${organization} to check its Git host declarations. Check the connection and try again.`
                    : `Could not read Git host declarations for ${organization}. Check access and the organization server version.`;
                problems.set(organization, reason);
                return { organization, matches: false };
              }
              problems.delete(organization);
              const owners = lookup.success;
              return {
                organization,
                matches: owners.some((name) => name.toLowerCase() === wanted),
              };
            }),
          { concurrency: 8 },
        );
      }),
      e.Effect.timeout(e.Duration.seconds(10)),
      e.Effect.result,
    );
    if (!e.Option.exists(yield* session.currentUser(), (current) => current.sessionToken === user.sessionToken)) {
      return {
        _tag: "Refused",
        reason: "The signed-in session changed during the Git host lookup. Try again.",
      };
    }
    if (problems.size > 0) return { _tag: "Refused", reason: [...problems.values()].sort().join(" ") };
    if (e.Result.isFailure(directory)) {
      return {
        _tag: "Refused",
        reason: "Could not confirm the Git host organization. Check access to Jive and your organization servers and try again.",
      };
    }
    const matches = directory.success.filter((entry) => entry.matches);
    const maybeMatch = e.Array.head(matches);
    if (e.Option.isNone(maybeMatch))
      return {
        _tag: "Refused",
        reason: "None of your Jive organizations declares this Git host owner.",
      };
    if (matches.length > 1)
      return {
        _tag: "Refused",
        reason: "More than one of your Jive organizations declares this Git host owner.",
      };
    return {
      _tag: "GitHostOrganization",
      organization: maybeMatch.value.organization,
    };
  }

  private *organizationSshPublicKey({ organization }: Extract<DaemonRequest, { readonly _tag: "GetOrganizationSshPublicKey" }>): EffectGen<DaemonResponse> {
    const maybeSession = yield* this.dependencies.session.current();
    if (e.Option.isNone(maybeSession))
      return {
        _tag: "Refused",
        reason: "this machine is not signed in to Jive; run `jive user login` first",
      };
    const fetched = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.organizationKey.ensureOrganization(organization)));
    if (e.Result.isFailure(fetched))
      return {
        _tag: "Refused",
        reason: organizationKeyFailure(fetched.failure),
      };
    return {
      _tag: "OrganizationSshPublicKey",
      organization: fetched.success.organization,
      publicKey: fetched.success.publicKey,
      publicKeyFile: fetched.success.publicKeyFile,
    };
  }

  /**
   * Provisions with this machine's session, a person's: the server decides what that account may provision. The answer
   * may carry a credential, so any program but the installed `jive` is refused before the session is read, including
   * a program whose executable can't be read.
   */
  private *provision({
    request,
    isInstalledJive,
  }: {
    readonly request: Extract<DaemonRequest, { readonly _tag: "Provision" }>;
    readonly isInstalledJive: boolean;
  }): EffectGen<ProvisionOutcome> {
    if (!isInstalledJive) {
      return {
        _tag: "ProvisionRefused",
        reason: "jive-daemon provisions only for the jive installed beside it; if this is that jive, upgrade it and restart jive-daemon",
      };
    }
    const maybeSession = yield* this.dependencies.session.current();
    if (e.Option.isNone(maybeSession))
      return {
        _tag: "ProvisionRefused",
        reason: "this machine is not signed in to Jive; run `jive user login` first",
      };
    return yield* e.pipe(
      e.Effect.gen(() =>
        this.dependencies.jiveServer.provision({
          session: maybeSession.value,
          kind: request.kind,
          instance: request.instance,
          maybePipeline: e.Option.some({
            repository: {
              owner: request.repositoryOwner,
              name: request.repositoryName,
            },
            maybeEnvironment: request.environment,
          }),
        }),
      ),
      e.Effect.map(
        ProvisionAnswer.$match({
          Ready: ({ instanceId, outputs }): ProvisionOutcome => ({
            _tag: "ProvisionReady",
            instanceId,
            outputs,
          }),
          InProgress: ({ retryAfterSeconds }): ProvisionOutcome => ({
            _tag: "ProvisionInProgress",
            retryAfterSeconds,
          }),
          PersonNeeded: ({ reason, url }): ProvisionOutcome => ({
            _tag: "ProvisionPersonNeeded",
            reason,
            url,
          }),
          PasskeyApproval: ({ reason, url, rpId, maybePasskeyId }): ProvisionOutcome => ({
            _tag: "ProvisionPasskeyApproval",
            reason,
            url,
            rpId,
            passkeyId: maybePasskeyId,
          }),
          Refused: ({ reason }): ProvisionOutcome => ({
            _tag: "ProvisionRefused",
            reason,
          }),
        }),
      ),
      e.Effect.catchTags({
        JiveServerUnreachable: (error) =>
          e.Effect.succeed<ProvisionOutcome>({
            _tag: "ProvisionRefused",
            reason: jiveServerFailure(error),
          }),
        JiveServerRefused: (error) =>
          e.Effect.succeed<ProvisionOutcome>({
            _tag: "ProvisionRefused",
            reason: jiveServerFailure(error),
          }),
      }),
    );
  }

  /** Sends the one-time code to Jive with this machine's session; the server decides whether that account may. */
  private *connectSystem({ system, oneTimeCode }: Extract<DaemonRequest, { readonly _tag: "ConnectSystem" }>): EffectGen<ConnectOutcome> {
    const maybeSession = yield* this.dependencies.session.current();
    if (e.Option.isNone(maybeSession))
      return {
        _tag: "SystemNotConnected",
        reason: "this machine is not signed in to Jive",
      };
    return yield* e.pipe(
      e.Effect.gen(() =>
        this.dependencies.jiveServer.connectSystem({
          session: maybeSession.value,
          system,
          oneTimeCode,
        }),
      ),
      e.Effect.map(
        SystemConnection.$match({
          Connected: ({ account, maybePreviousNotEnded }): ConnectOutcome => ({
            _tag: "SystemConnected",
            account,
            previousNotEnded: maybePreviousNotEnded,
          }),
          Refused: ({ reason }): ConnectOutcome => ({
            _tag: "SystemNotConnected",
            reason,
          }),
        }),
      ),
      e.Effect.catchTags({
        JiveServerUnreachable: (error) =>
          e.Effect.succeed<ConnectOutcome>({
            _tag: "SystemNotConnected",
            reason: jiveServerFailure(error),
          }),
        JiveServerRefused: (error) =>
          e.Effect.succeed<ConnectOutcome>({
            _tag: "SystemNotConnected",
            reason: jiveServerFailure(error),
          }),
      }),
    );
  }

  /**
   * Both creating an organization and choosing its deploy repository act as the person. Check the installed CLI's
   * socket peer before reading the saved session. The server decides which operations that person may perform.
   */
  private *organizationRequest({
    request,
    isInstalledJive,
  }: {
    readonly request: Extract<DaemonRequest, { readonly _tag: "CreateOrganization" | "ChooseOrganizationRepository" }>;
    readonly isInstalledJive: boolean;
  }): EffectGen<DaemonResponse> {
    const refuse = (reason: string): DaemonResponse => ({
      _tag: request._tag === "CreateOrganization" ? "OrganizationRefused" : "Refused",
      reason,
    });
    if (!isInstalledJive)
      return refuse(
        "jive-daemon handles organization requests only for the jive installed beside it; if this is that jive, upgrade it and restart jive-daemon",
      );
    const maybeSession = yield* this.dependencies.session.current();
    if (e.Option.isNone(maybeSession)) return refuse("this machine is not signed in to Jive; run `jive user login` first");
    const session = maybeSession.value;
    const { jiveServer } = this.dependencies;
    return yield* e.pipe(
      e.Effect.gen(function* (): EffectGen<DaemonResponse, JiveServerError> {
        if (request._tag === "ChooseOrganizationRepository") {
          const selection = yield* jiveServer.chooseOrganizationRepository({
            session,
            name: request.name,
            repository: request.repository,
          });
          return { _tag: "OrganizationRepositorySelection", selection };
        }
        const { url } = yield* jiveServer.createOrganization({
          session,
          name: request.name,
          convexServer: request.convexServer,
        });
        return { _tag: "OrganizationCreated", url };
      }),
      e.Effect.catchTag(["JiveServerUnreachable", "JiveServerRefused"], (error) => e.Effect.succeed(refuse(jiveServerFailure(error)))),
    );
  }
}

function matchesAllowedCredential(allowCredentials: ReadonlyArray<string>, credentialIdBytes: Uint8Array): boolean {
  const canonical = bytesToBase64Url(credentialIdBytes);
  return allowCredentials.some((entry) => {
    const decoded = readBase64Url(entry);
    return decoded._tag === "Read" && bytesToBase64Url(decoded.bytes) === canonical;
  });
}

const refused = (error: JiveServerError, challenge: string): DaemonResponse => {
  const failure = jiveServerFailure(error);
  const reason = failure.includes(challenge) || failure.toLowerCase().includes("challenge") ? "Jive could not sign" : failure;
  return { _tag: "SecurityKeyRefused", reason };
};

function signingIn(request: OpenedSignInRequest): DaemonResponse {
  return {
    _tag: "SigningIn",
    loginUrl: request.loginUrl,
    expiresAt: isoTime(request.expiresAt),
    approvalDevices: e.Option.some(request.approvalDevices),
  };
}
