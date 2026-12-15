import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { createConnection } from "node:net";
import { TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { PROTOCOL_VERSION, ResponseEnvelope, encodeRequestLine, type DaemonRequest, type DaemonResponse, type SessionStatus } from "@/modules/extension-daemon/protocol";
import { SignInFailed, type SessionCheck } from "@/modules/session/interface";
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
/** A single task listing can span many pages on the organization's server. */
const WORKFLOW_LIST_TIMEOUT = e.Duration.minutes(2);

const decodeResponseLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(ResponseEnvelope));
const strictResponseLine = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(ResponseEnvelope), { onExcessProperty: "error" });

export class DaemonClientImpl extends implementing(modules.daemonClient).uses(OSPlatform) implements IDaemonClient {
  *getSession({ renew, includeOrganizations }: SessionCheck = {}): EffectGen<SessionStatus, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask(renew
      ? { _tag: "WhoAmI", ...(includeOrganizations ? { includeOrganizations: true } : {}) }
      : { _tag: "GetSession" });
    switch (response._tag) {
      case "SignedOut":
      case "SigningIn":
      case "SignedIn":
        return response;
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered GetSession with ${response._tag}` });
    }
  }

  *signOut(): ReturnType<IDaemonClient["signOut"]> {
    const response = yield* this.ask({ _tag: "SignOutAndConfirm" });
    switch (response._tag) {
      case "SessionRemoved":
        if (response.sshKeyCacheCleared !== true) return yield* logoutUnconfirmed();
        return;
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* logoutUnconfirmed();
    }
  }

  *startSignIn(input?: Parameters<IDaemonClient["startSignIn"]>[0]): ReturnType<IDaemonClient["startSignIn"]> {
    const response = yield* this.ask({
      _tag: "StartSignIn", bindAttempt: true,
      ...(input?.requireOrganizationKeys ? { requireOrganizationKeys: true as const } : {}),
    });
    switch (response._tag) {
      case "SigningIn":
        if (response.attemptId === undefined) return yield* loginUnconfirmed();
        return {
          attemptId: response.attemptId, loginUrl: response.loginUrl, expiresAt: Date.parse(response.expiresAt),
          approvalDevices: response.approvalDevices !== undefined ? response.approvalDevices : 0,
        };
      case "SignInFailed":
        return yield* new SignInFailed({ reason: response.reason });
      case "Failed":
        return yield* new SignInFailed({ reason: `jive-daemon could not start signing in: ${response.message}` });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered StartSignIn with ${response._tag}` });
    }
  }

  *awaitSignIn({ attemptId, until }: Parameters<IDaemonClient["awaitSignIn"]>[0]): ReturnType<IDaemonClient["awaitSignIn"]> {
    const response = yield* this.ask({ _tag: "AwaitSignIn", attemptId }, e.Duration.millis(Math.max(0, until - Date.now()) + AWAIT_MARGIN_MS));
    switch (response._tag) {
      case "SignInFinished":
        if (response.attemptId !== attemptId || response.generation === undefined) return yield* loginUnconfirmed();
        return { generation: response.generation };
      case "SignInFailed":
        return yield* new SignInFailed({ reason: response.reason });
      case "Failed":
        return yield* new SignInFailed({ reason: `jive-daemon could not wait for the sign-in: ${response.message}` });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered AwaitSignIn with ${response._tag}` });
    }
  }

  *provision({ kind, instance, pipeline }: { readonly kind: string; readonly instance: unknown; readonly pipeline: NamedPipeline }): EffectGen<ProvisionAnswer, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const { repository: { owner, name }, maybeEnvironment } = pipeline;
    const response = yield* this.ask({
      _tag: "Provision", kind, instance, repositoryOwner: owner, repositoryName: name,
      ...e.Option.match(maybeEnvironment, { onNone: () => ({}), onSome: (environment) => ({ environment }) }),
    }, PROVISION_TIMEOUT);
    switch (response._tag) {
      case "ProvisionReady":
        return ProvisionAnswer.Ready({ instanceId: response.instanceId, outputs: response.outputs });
      case "ProvisionInProgress":
        return ProvisionAnswer.InProgress({ retryAfterSeconds: response.retryAfterSeconds });
      case "ProvisionPersonNeeded":
        return ProvisionAnswer.PersonNeeded({ reason: response.reason, url: response.url });
      case "ProvisionPasskeyApproval":
        return ProvisionAnswer.PasskeyApproval({ reason: response.reason, url: response.url, rpId: response.rpId, passkeyId: response.passkeyId });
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

  *memberOrganizations(): ReturnType<IDaemonClient["memberOrganizations"]> {
    const response = yield* this.ask({ _tag: "ListMemberOrganizations" });
    switch (response._tag) {
      case "MemberOrganizations": return response.organizations;
      case "Refused": return yield* new DaemonRefused({ message: response.reason });
      case "Failed": return yield* new DaemonRefused({ message: response.message });
      default: return yield* new DaemonDidNotAnswer({ detail: `it answered ListMemberOrganizations with ${response._tag}` });
    }
  }

  *operate(operation: Parameters<IDaemonClient["operate"]>[0]): ReturnType<IDaemonClient["operate"]> {
    const result = yield* e.Effect.result(e.Effect.gen(() =>
      this.ask({ _tag: "OrganizationOperation", operation }, PROVISION_TIMEOUT)));
    if (e.Result.isSuccess(result) && result.success._tag === "OperatorReply") {
      const { answer } = result.success;
      if (answer._tag === "Failure" || answer._tag === operation._tag) return answer;
    }
    return { _tag: "Failure", reason: "unavailable" };
  }

  *readDeclaredGit(read: Parameters<IDaemonClient["readDeclaredGit"]>[0]): ReturnType<IDaemonClient["readDeclaredGit"]> {
    const response = yield* e.pipe(
      e.Effect.gen(() => this.ask({ _tag: "ReadDeclaredGit", read }, e.Duration.minutes(2))),
      e.Effect.mapError(() => "unavailable" as const),
    );
    if (response._tag === "Refused") return yield* e.Effect.fail("refused" as const);
    if (response._tag !== "DeclaredGitAnswer") return yield* e.Effect.fail("unavailable" as const);
    const { answer } = response;
    if (read._tag === "Open" && answer._tag === "Empty") return answer;
    if (read._tag !== answer._tag || ("binding" in read && read.binding !== answer.binding) ||
        ("observationId" in read && (!("observationId" in answer) || read.id !== answer.id || read.observationId !== answer.observationId))) {
      return yield* e.Effect.fail("unavailable" as const);
    }
    return answer;
  }

  *readRegisteredRepositories(read: Parameters<IDaemonClient["readRegisteredRepositories"]>[0]): ReturnType<IDaemonClient["readRegisteredRepositories"]> {
    const response = yield* this.ask({ _tag: "ReadRegisteredRepositories", read }, e.Duration.minutes(2));
    if (response._tag === "RepositoryAnswer") {
      const { answer } = response;
      if (read._tag === "Inventory" && answer._tag === "Inventory") return answer;
      if (read._tag === "Recheck" && answer._tag === "Recheck" && answer.observationId === read.candidate.observationId) return answer;
    }
    if (response._tag === "Refused") return yield* new DaemonRefused({ message: response.reason });
    return yield* new DaemonDidNotAnswer({ detail: "the repository read was not confirmed. Upgrade the CLI and restart jive-daemon." });
  }

  *listConnectors(name: string): ReturnType<IDaemonClient["listConnectors"]> {
    const response = yield* this.ask({ _tag: "ListConnectors", name });
    switch (response._tag) {
      case "Connectors": return response.mounts;
      case "Refused": return yield* new DaemonRefused({ message: response.reason });
      case "Failed": return yield* new DaemonRefused({ message: "The daemon could not list connectors. Upgrade the CLI and restart jive-daemon." });
      default: return yield* new DaemonDidNotAnswer({ detail: `it answered ListConnectors with ${response._tag}` });
    }
  }

  *listWorkflows(name: string): ReturnType<IDaemonClient["listWorkflows"]> {
    const response = yield* this.ask({ _tag: "ListWorkflows", name });
    switch (response._tag) {
      case "Workflows": return response.names;
      case "Refused": return yield* new DaemonRefused({ message: response.reason });
      case "Failed": return yield* new DaemonRefused({ message: response.message });
      default: return yield* new DaemonDidNotAnswer({ detail: `it answered ListWorkflows with ${response._tag}` });
    }
  }

  *readWorkflow(read: Parameters<IDaemonClient["readWorkflow"]>[0]): ReturnType<IDaemonClient["readWorkflow"]> {
    const response = yield* this.ask({ _tag: "ReadWorkflow", read }, read._tag === "Tasks" ? WORKFLOW_LIST_TIMEOUT : ANSWER_TIMEOUT);
    switch (response._tag) {
      case "WorkflowAnswer":
        if (response.answer._tag === read._tag) return response.answer;
        return yield* new DaemonDidNotAnswer({ detail: "it answered a different workflow request" });
      case "Refused": return yield* new DaemonRefused({ message: response.reason });
      case "Failed": return yield* new DaemonRefused({ message: "The daemon could not read this workflow request. Upgrade the CLI and restart jive-daemon." });
      default: return yield* new DaemonDidNotAnswer({ detail: `it answered ReadWorkflow with ${response._tag}` });
    }
  }

  *chooseOrganizationRepository(input: OrganizationRepositoryRequest): EffectGen<RepositorySelection, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask({ _tag: "ChooseOrganizationRepository", ...input }, PROVISION_TIMEOUT);
    switch (response._tag) {
      case "OrganizationRepositorySelection": return response.selection;
      case "Refused": return yield* new DaemonRefused({ message: response.reason });
      case "Failed": return yield* new DaemonRefused({ message: response.message });
      default: return yield* new DaemonDidNotAnswer({ detail: `it answered ChooseOrganizationRepository with ${response._tag}` });
    }
  }

  *listCreatablePackages(): EffectGen<ReadonlyArray<CreatablePackageVersion>, DaemonNotRunning | DaemonDidNotAnswer> {
    const response = yield* this.ask({ _tag: "ListCreatablePackages" });
    if (response._tag === "CreatablePackages") return response.packages;
    return yield* new DaemonDidNotAnswer({ detail: response._tag === "Failed" ? response.message : `it answered ListCreatablePackages with ${response._tag}` });
  }

  *prepareSigningPasskey({ repositoryOwner, repositoryName }: { readonly repositoryOwner: string; readonly repositoryName: string }): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* this.ask({ _tag: "PrepareSigningPasskey", repositoryOwner, repositoryName });
    switch (response._tag) {
      case "SigningPasskeyPrepared":
        return;
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
      default:
        return yield* new DaemonDidNotAnswer({ detail: `it answered PrepareSigningPasskey with ${response._tag}` });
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

  /** One request on a connection of its own: one line out, the first line back, within `timeout`. */
  private *ask(request: DaemonRequest, timeout: e.Duration.Duration = ANSWER_TIMEOUT): EffectGen<DaemonResponse, DaemonNotRunning | DaemonDidNotAnswer> {
    const { daemonSocket } = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    const login = request._tag === "StartSignIn" || request._tag === "AwaitSignIn";
    const repositoryRead = request._tag === "ReadRegisteredRepositories" || request._tag === "ReadDeclaredGit";
    const operator = request._tag === "OrganizationOperation";
    const requestId = login || request._tag === "SignOutAndConfirm" || repositoryRead || operator ? crypto.randomUUID() : "1";
    const line = yield* e.Effect.timeoutOrElse(
      e.Effect.callback<string, DaemonNotRunning | DaemonDidNotAnswer>((resume) => {
        const socket = createConnection(daemonSocket);
        let connected = false;
        let received = "";
        socket.setEncoding("utf8");
        socket.on("connect", () => {
          connected = true;
          socket.write(`${encodeRequestLine({ protocolVersion: PROTOCOL_VERSION, requestId, request })}\n`);
        });
        socket.on("data", (chunk: string) => {
          received += chunk;
          const newline = received.indexOf("\n");
          if (newline < 0) return;
          socket.destroy();
          resume(e.Effect.succeed(received.slice(0, newline)));
        });
        socket.on("error", (cause: NodeJS.ErrnoException) => {
          resume(e.Effect.fail(!connected && (cause.code === "ENOENT" || cause.code === "ECONNREFUSED")
            ? new DaemonNotRunning({ socketPath: daemonSocket })
            : new DaemonDidNotAnswer({ detail: cause.code !== undefined ? cause.code : cause.message })));
        });
        // After an answer or an error this changes nothing: only the first resume counts.
        socket.on("close", () => resume(e.Effect.fail(request._tag === "SignOutAndConfirm"
          ? logoutUnconfirmed()
          : new DaemonDidNotAnswer({ detail: "it closed the connection without answering" }))));
        return e.Effect.sync(() => socket.destroy());
      }),
      {
        duration: timeout,
        orElse: () => e.Effect.fail(new DaemonDidNotAnswer({ detail: `no answer within ${e.Duration.format(timeout)}` })),
      },
    );
    // A response may carry a deploy key (`ProvisionReady`), so the line is never quoted.
    const maybeEnvelope = operator || request._tag === "ReadDeclaredGit" ? strictResponseLine(line) : decodeResponseLine(line);
    if (operator && !e.Option.exists(maybeEnvelope, (reply) => reply.requestId === requestId)) {
      return yield* new DaemonDidNotAnswer({ detail: "The daemon did not confirm this organization request." });
    }
    if (login && !e.Option.exists(maybeEnvelope, (answer) => answer.requestId === requestId)) {
      return yield* new DaemonDidNotAnswer({ detail: "the daemon did not confirm this sign-in request. Upgrade Jive and restart jive-daemon." });
    }
    // A v1 daemon that predates SignOutAndConfirm answers unknown requests with an empty request id.
    if (request._tag === "SignOutAndConfirm" && !e.Option.exists(maybeEnvelope, (answer) => answer.requestId === requestId)) {
      return yield* logoutUnconfirmed();
    }
    if (e.Option.isNone(maybeEnvelope)) return yield* new DaemonDidNotAnswer({ detail: "its answer was not a response of this jive's protocol" });
    if (repositoryRead && maybeEnvelope.value.requestId !== requestId) {
      return yield* new DaemonDidNotAnswer({ detail: "the daemon did not answer this repository request. Upgrade the CLI and restart jive-daemon." });
    }
    return maybeEnvelope.value.response;
  }
}

const loginUnconfirmed = () => new SignInFailed({
  reason: "The daemon did not confirm this sign-in attempt. Upgrade Jive and restart jive-daemon.",
});

const logoutUnconfirmed = () => new DaemonDidNotAnswer({
  detail: `logout was not confirmed. Cached SSH public keys may remain. Run \`${TOOL_NAME} upgrade\`, restart jive-daemon and retry \`${TOOL_NAME} user logout\``,
});
