import type { CompletionRequest } from "@/modules/completion-cache/schema";
import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { createConnection } from "node:net";
import { TOOL_NAME } from "@/constants";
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

/**
 * The daemon's answer when it is one of the answers `request` can get back. Any other answer of the protocol, as from a
 * jive-daemon of another version, is not taken for one.
 */
function* answerTo<const Tag extends DaemonResponse["_tag"]>(input: {
  readonly response: DaemonResponse;
  readonly request: string;
  readonly answers: ReadonlyArray<Tag>;
}): EffectGen<Extract<DaemonResponse, { readonly _tag: Tag }>, DaemonDidNotAnswer> {
  const { response, request, answers } = input;
  const isAnswer = (each: DaemonResponse): each is Extract<DaemonResponse, { readonly _tag: Tag }> => answers.some((tag) => tag === each._tag);
  if (isAnswer(response)) return response;
  return yield* new DaemonDidNotAnswer({ detail: `it answered ${request} with ${response._tag}` });
}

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
    const response = yield* answerTo({ response: yield* this.ask(request), request: "GetSession", answers: ["SignedOut", "SigningIn", "SignedIn", "Failed"] });
    switch (response._tag) {
      case "SignedOut":
      case "SigningIn":
      case "SignedIn":
        return response;
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
    }
  }

  *startSignIn(): EffectGen<SignInPage & { readonly expiresAt: number }, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "StartSignIn" }),
      request: "StartSignIn",
      answers: ["SigningIn", "SignInFailed", "Failed"],
    });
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
    }
  }

  *awaitSignIn({ until }: { readonly until: number }): EffectGen<void, DaemonNotRunning | DaemonDidNotAnswer | SignInFailed> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "AwaitSignIn" }, e.Duration.millis(Math.max(0, until - Date.now()) + AWAIT_MARGIN_MS)),
      request: "AwaitSignIn",
      answers: ["SignInFinished", "SignInFailed", "Failed"],
    });
    switch (response._tag) {
      case "SignInFinished":
        return;
      case "SignInFailed":
        return yield* new SignInFailed({ reason: response.reason });
      case "Failed":
        return yield* new SignInFailed({ reason: `jive-daemon could not wait for the sign-in: ${response.message}` });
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
    const response = yield* answerTo({
      response: yield* this.ask(
        {
          _tag: "Provision",
          kind,
          instance,
          repositoryOwner: owner,
          repositoryName: name,
          environment: maybeEnvironment,
        },
        PROVISION_TIMEOUT,
      ),
      request: "Provision",
      answers: ["ProvisionReady", "ProvisionInProgress", "ProvisionPersonNeeded", "ProvisionPasskeyApproval", "ProvisionRefused", "Failed"],
    });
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
    }
  }

  *createOrganization({ name, convexServer }: NewOrganization): EffectGen<{ readonly url: string }, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "CreateOrganization", name, convexServer }, PROVISION_TIMEOUT),
      request: "CreateOrganization",
      answers: ["OrganizationCreated", "OrganizationRefused", "Failed"],
    });
    switch (response._tag) {
      case "OrganizationCreated":
        return { url: response.url };
      case "OrganizationRefused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: `${response.message}; jive-daemon may be an older version, so run \`${TOOL_NAME} upgrade\`` });
    }
  }

  *chooseOrganizationRepository(input: OrganizationRepositoryRequest): EffectGen<RepositorySelection, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "ChooseOrganizationRepository", ...input }, PROVISION_TIMEOUT),
      request: "ChooseOrganizationRepository",
      answers: ["OrganizationRepositorySelection", "Refused", "Failed"],
    });
    switch (response._tag) {
      case "OrganizationRepositorySelection":
        return response.selection;
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
    }
  }

  *resolveGitHostOrganization(owner: string): ReturnType<IDaemonClient["resolveGitHostOrganization"]> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "ResolveGitHostOrganization", owner }),
      request: "ResolveGitHostOrganization",
      answers: ["GitHostOrganization", "Refused", "Failed"],
    });
    switch (response._tag) {
      case "GitHostOrganization":
        return response.organization;
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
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
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "AnswerSecurityKey", ...input }),
      request: "AnswerSecurityKey",
      answers: ["SecurityKeyAnswer", "SecurityKeyRefused", "Failed"],
    });
    switch (response._tag) {
      case "SecurityKeyAnswer":
      case "SecurityKeyRefused":
        return response;
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
    }
  }

  *getOrganizationSshPublicKey({
    organization,
  }: {
    readonly organization: string;
  }): EffectGen<OrganizationSshKey, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "GetOrganizationSshPublicKey", organization }),
      request: "GetOrganizationSshPublicKey",
      answers: ["OrganizationSshPublicKey", "Refused", "Failed"],
    });
    switch (response._tag) {
      case "OrganizationSshPublicKey":
        return { organization: response.organization, publicKey: response.publicKey, publicKeyFile: response.publicKeyFile };
      case "Refused":
        return yield* new DaemonRefused({ message: response.reason });
      case "Failed":
        return yield* new DaemonRefused({ message: response.message });
    }
  }

  *getCreatablePackage({ name }: { readonly name: string }): EffectGen<CreatablePackage, DaemonNotRunning | DaemonDidNotAnswer | PackageNotCreatable> {
    const response = yield* answerTo({
      response: yield* this.ask({ _tag: "GetCreatablePackage", name }, CREATABLE_PACKAGE_TIMEOUT),
      request: "GetCreatablePackage",
      answers: ["CreatablePackage", "NotCreatable", "Failed"],
    });
    switch (response._tag) {
      case "CreatablePackage":
        return response.package;
      case "NotCreatable":
        return yield* new PackageNotCreatable({ name, reason: response.reason });
      case "Failed":
        return yield* new DaemonDidNotAnswer({ detail: response.message });
    }
  }

  /** One request on a connection of its own: one line out, the first line back, within `timeout`. */
  private *ask(request: DaemonRequest, timeout: e.Duration.Duration = ANSWER_TIMEOUT): EffectGen<DaemonResponse, DaemonNotRunning | DaemonDidNotAnswer> {
    const { daemonSocket } = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    const line = yield* e.Effect.timeoutOrElse(
      e.Effect.callback<string, DaemonNotRunning | DaemonDidNotAnswer>((resume) => {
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
      }),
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
