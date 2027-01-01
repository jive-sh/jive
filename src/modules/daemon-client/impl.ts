import type { CompletionRequest } from "@/modules/completion-cache/schema";
import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, ensureGlobalDaemon } from "jive-abstract-library";
import { createConnection } from "node:net";
import { DAEMON_NAME, PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import {
  PROTOCOL_VERSION,
  ResponseEnvelope,
  encodeRequestLine,
  type DaemonRequest,
  type DaemonResponse,
  type SessionStatus,
} from "@/modules/extension-daemon/protocol";
import { SignInFailed, type SignInPage } from "@/modules/session/interface";
import type { OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import { ProvisionAnswer, type NamedPipeline, type NewOrganization } from "@/modules/jive-server/interface";
import { PackageNotCreatable } from "@/modules/create-cache/interface";
import type { CreatablePackage, CreatablePackageVersion } from "@/modules/create-cache/schema";
import { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused, type IDaemonClient } from "./interface";

/** Longer than the daemon's own 5-second limit on asking the server, so an offline answer arrives first. */
const ANSWER_TIMEOUT = e.Duration.seconds(15);
/** How long past a sign-in request's expiry `AwaitSignIn` waits for the daemon's answer, which comes at the expiry. */
const AWAIT_MARGIN_MS = 30_000;
/**
 * How long `GetCreatablePackage` waits: for a package the cache holds none of, the daemon downloads it and installs
 * its dependencies before answering, which a slow network can stretch well past the usual limit.
 */
const CREATABLE_PACKAGE_TIMEOUT = e.Duration.minutes(2);

/** How long `Provision` and `CreateOrganization` wait: the server may create something on an outside system before answering. */
const PROVISION_TIMEOUT = e.Duration.minutes(2);

const decodeResponseLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(ResponseEnvelope));

export class DaemonClientImpl extends implementing(modules.daemonClient).uses(OSPlatform) implements IDaemonClient {
  *getSession(): EffectGen<SessionStatus, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    return yield* this.sessionStatus({ _tag: "GetSession" });
  }

  *whoAmI(input: { readonly includeOrganizations: boolean }): ReturnType<IDaemonClient["whoAmI"]> {
    return yield* this.sessionStatus(input.includeOrganizations ? { _tag: "WhoAmI", includeOrganizations: true } : { _tag: "WhoAmI" });
  }

  *signOut(): ReturnType<IDaemonClient["signOut"]> {
    const response = yield* this.ask({ _tag: "SignOutAndConfirm" });
    if (response._tag === "SessionRemoved") return;
    if (response._tag === "Refused") return yield* new DaemonRefused({ message: response.reason });
    if (response._tag === "Failed") return yield* new DaemonRefused({ message: response.message });
    return yield* new DaemonDidNotAnswer({ detail: "logout was not confirmed. Upgrade and restart jive-daemon, then retry `jive user logout`" });
  }

  private *sessionStatus(
    request: Extract<DaemonRequest, { readonly _tag: "GetSession" | "WhoAmI" }>,
  ): EffectGen<SessionStatus, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask(request);
    switch (response._tag) {
      case "SignedOut":
      case "SigningIn":
      case "SignedIn":
        return response;
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered GetSession with ${response._tag}` });
    }
  }

  *startSignIn(): EffectGen<SignInPage & { readonly expiresAt: number }, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed> {
    const response = yield* this.ask({ _tag: "StartSignIn" });
    switch (response._tag) {
      case "SigningIn":
        return {
          loginUrl: response.loginUrl,
          approvalDevices: e.Option.getOrElse(response.approvalDevices, () => 0),
          expiresAt: Date.parse(response.expiresAt),
        };
      case "SignInFailed":
        return yield* new SignInFailed({ reason: response.reason });
      case "Failed":
        return yield* new SignInFailed({ reason: `jive-daemon could not start signing in: ${response.message}` });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered StartSignIn with ${response._tag}` });
    }
  }

  *awaitSignIn({ until }: { readonly until: number }): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed> {
    const response = yield* this.ask({ _tag: "AwaitSignIn" }, e.Duration.millis(Math.max(0, until - Date.now()) + AWAIT_MARGIN_MS));
    switch (response._tag) {
      case "SignInFinished":
        return;
      case "SignInFailed":
        return yield* new SignInFailed({ reason: response.reason });
      case "Failed":
        return yield* new SignInFailed({ reason: `jive-daemon could not wait for the sign-in: ${response.message}` });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered AwaitSignIn with ${response._tag}` });
    }
  }

  *provision({
    kind,
    instance,
    pipeline,
  }: {
    readonly kind: string;
    readonly instance: unknown;
    readonly pipeline: NamedPipeline;
  }): EffectGen<ProvisionAnswer, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const {
      repository: { owner, name },
      maybeEnvironment,
    } = pipeline;
    const response = yield* this.ask(
      {
        _tag: "Provision",
        kind,
        instance,
        repositoryOwner: owner,
        repositoryName: name,
        environment: maybeEnvironment,
      },
      PROVISION_TIMEOUT,
    );
    switch (response._tag) {
      case "ProvisionReady":
        return ProvisionAnswer.Ready({ instanceId: response.instanceId, outputs: response.outputs });
      case "ProvisionInProgress":
        return ProvisionAnswer.InProgress({ retryAfterSeconds: response.retryAfterSeconds });
      case "ProvisionPersonNeeded":
        return ProvisionAnswer.PersonNeeded({ reason: response.reason, url: response.url });
      case "ProvisionPasskeyApproval":
        return ProvisionAnswer.PasskeyApproval({ reason: response.reason, url: response.url, rpId: response.rpId, maybePasskeyId: response.passkeyId });
      case "ProvisionRefused":
        return ProvisionAnswer.Refused({ reason: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered Provision with ${response._tag}` });
    }
  }

  *createOrganization({ name, convexServer }: NewOrganization): EffectGen<{ readonly url: string }, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask({ _tag: "CreateOrganization", name, convexServer }, PROVISION_TIMEOUT);
    switch (response._tag) {
      case "OrganizationCreated":
        return { url: response.url };
      case "OrganizationRefused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: `${response.message}; jive-daemon may be an older version, so run \`${TOOL_NAME} upgrade\`` });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered CreateOrganization with ${response._tag}` });
    }
  }

  *chooseOrganizationRepository(input: OrganizationRepositoryRequest): EffectGen<RepositorySelection, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask({ _tag: "ChooseOrganizationRepository", ...input }, PROVISION_TIMEOUT);
    switch (response._tag) {
      case "OrganizationRepositorySelection":
        return response.selection;
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered ChooseOrganizationRepository with ${response._tag}` });
    }
  }

  *resolveGitHostOrganization(owner: string): ReturnType<IDaemonClient["resolveGitHostOrganization"]> {
    const response = yield* this.ask({ _tag: "ResolveGitHostOrganization", owner });
    switch (response._tag) {
      case "GitHostOrganization":
        return response.organization;
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered ResolveGitHostOrganization with ${response._tag}` });
    }
  }

  *completions(input: CompletionRequest): ReturnType<IDaemonClient["completions"]> {
    const response = yield* this.ask({ _tag: "GetCompletions", ...input }, e.Duration.millis(300));
    if (response._tag === "Completions") return response.snapshot;
    return yield* new DaemonDidNotAnswer({ detail: response._tag === "Failed" ? response.message : `it answered GetCompletions with ${response._tag}` });
  }

  *listCreatablePackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>, DaemonNotRunning | DaemonDidNotAnswer> {
    const response = yield* this.ask({ _tag: "ListCreatablePackages" });
    if (response._tag === "CreatablePackages") return response.packages;
    return yield* new DaemonDidNotAnswer({ detail: response._tag === "Failed" ? response.message : `it answered ListCreatablePackages with ${response._tag}` });
  }

  *answerSecurityKey(
    input: Omit<Extract<DaemonRequest, { readonly _tag: "AnswerSecurityKey" }>, "_tag">,
  ): EffectGen<Extract<DaemonResponse, { readonly _tag: "SecurityKeyAnswer" | "SecurityKeyRefused" }>, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask({ _tag: "AnswerSecurityKey", ...input });
    switch (response._tag) {
      case "SecurityKeyAnswer":
      case "SecurityKeyRefused":
        return response;
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered AnswerSecurityKey with ${response._tag}` });
    }
  }

  *getOrganizationSshPublicKey({
    organization,
  }: {
    readonly organization: string;
  }): EffectGen<OrganizationSshKey, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask({ _tag: "GetOrganizationSshPublicKey", organization });
    switch (response._tag) {
      case "OrganizationSshPublicKey":
        return { organization: response.organization, publicKey: response.publicKey, publicKeyFile: response.publicKeyFile };
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered GetOrganizationSshPublicKey with ${response._tag}` });
    }
  }

  *getCreatablePackage({ name }: { readonly name: string }): EffectGen<CreatablePackage, DaemonNotRunning | DaemonDidNotAnswer | PackageNotCreatable> {
    const response = yield* this.ask({ _tag: "GetCreatablePackage", name }, CREATABLE_PACKAGE_TIMEOUT);
    switch (response._tag) {
      case "CreatablePackage":
        return response.package;
      case "NotCreatable":
        return yield* new PackageNotCreatable({ name, reason: response.reason });
      case "Failed":
        return yield* new DaemonDidNotAnswer({ detail: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered GetCreatablePackage with ${response._tag}` });
    }
  }

  /** A session request can arrive before this user's service manager has opened the socket. */
  private *startForSession(): EffectGen<boolean> {
    const result = yield* e.Effect.result(ensureGlobalDaemon({ packageName: PACKAGE_NAME, daemonName: DAEMON_NAME }));
    if (e.Result.isSuccess(result)) return result.success;
    // A running daemon can still answer when its registration cannot be repaired.
    yield* e.Effect.logWarning(`Could not register ${DAEMON_NAME} for this account (${result.failure}). Check your home directory permissions.`);
    return false;
  }

  /** One request on a connection of its own: one line out, the first line back, within `timeout`. */
  private *ask(request: DaemonRequest, timeout: e.Duration.Duration = ANSWER_TIMEOUT): EffectGen<DaemonResponse, DaemonNotRunning | DaemonDidNotAnswer> {
    const { daemonSocket } = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    const waitForStart =
      request._tag === "GetSession" || request._tag === "WhoAmI" || request._tag === "StartSignIn" || request._tag === "ResolveGitHostOrganization"
        ? yield* this.startForSession()
        : false;
    const exchange = e.Effect.callback<string, DaemonNotRunning | DaemonDidNotAnswer>((resume) => {
      const socket = createConnection(daemonSocket);
      let connected = false;
      let received = "";
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        connected = true;
        socket.write(`${encodeRequestLine({ protocolVersion: PROTOCOL_VERSION, requestId: "1", request })}\n`);
      });
      socket.on("data", (chunk: string) => {
        received += chunk;
        const newline = received.indexOf("\n");
        if (newline < 0) return;
        socket.destroy();
        resume(e.Effect.succeed(received.slice(0, newline)));
      });
      socket.on("error", (cause: NodeJS.ErrnoException) => {
        const maybeCode = e.Option.fromUndefinedOr(cause.code);
        const nothingListens = e.Option.exists(maybeCode, (code) => code === "ENOENT" || code === "ECONNREFUSED");
        resume(
          e.Effect.fail(
            !connected && nothingListens
              ? new DaemonNotRunning({ socketPath: daemonSocket })
              : new DaemonDidNotAnswer({ detail: e.Option.getOrElse(maybeCode, () => cause.message) }),
          ),
        );
      });
      // After an answer or an error this changes nothing: only the first resume counts.
      socket.on("close", () => resume(e.Effect.fail(new DaemonDidNotAnswer({ detail: "it closed the connection without answering" }))));
      return e.Effect.sync(() => socket.destroy());
    });
    const line = yield* e.Effect.timeoutOrElse(
      // DaemonNotRunning is only emitted before connect. Never replay a request once sent.
      e.Effect.retry(exchange, { schedule: e.Schedule.spaced("100 millis"), while: (error) => waitForStart && error._tag === "DaemonNotRunning" }),
      {
        duration: timeout,
        orElse: () => e.Effect.fail(new DaemonDidNotAnswer({ detail: `no answer within ${e.Duration.format(timeout)}` })),
      },
    );
    // A response may carry a deploy key (`ProvisionReady`), so the line is never quoted.
    const maybeEnvelope = decodeResponseLine(line);
    if (e.Option.isNone(maybeEnvelope)) return yield* new DaemonDidNotAnswer({ detail: "its answer was not a response of this jive's protocol" });
    return maybeEnvelope.value.response;
  }
}
