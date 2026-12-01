import * as e from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import { convexToJson, jsonToConvex, type Value } from "convex/values";
import { api, convexSiteUrl, convexUrl } from "@jive-sh/server-client";
import { modules } from "@/modules";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import { version } from "../../../package.json";
import {
  accountGitIdentity,
  AccountValue,
  AddCallerValue,
  CheckInValue,
  ClaimValue,
  connectableGitHub,
  connectGitHub,
  ConnectableValue,
  ConnectValue,
  CreatedOrganizationValue,
  GitIdentityValue,
  MachineOpenValue,
  PipelineSignInValue,
  ProvisionValue,
  PublicKeyValue,
  SignatureValue,
  SigningPasskeySignatureValue,
  SigningPasskeyValue,
} from "./contract";
import { bytesToBase64, readBase64 } from "@/modules/security-key/bytes";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import type { OneTimeCode } from "@/modules/extension-daemon/protocol";
import { JiveServerRefused, JiveServerUnreachable, ProvisionAnswer, SignInClaim, SystemConnection, type IJiveServer, type JiveServerError, type OpenedSignInRequest, type NamedPipeline, type NewOrganization, type Session, type SessionAccount, type SignInCaller } from "./interface";

/**
 * Calls the server through Convex's HTTP API (`POST <deployment>/api/<query|action>`) in `convex_encoded_json`, the
 * format Convex's own clients use, encoded and decoded by `convex/values` (bytes travel as `{ "$bytes": … }`). Every
 * call names its function by `@jive-sh/server-client`'s `api`, so its path and arguments are the server's own types;
 * what comes back is decoded by `./contract`. The deployment URL comes from `@jive-sh/server-client` too.
 */

const ACCOUNT_CHECK_TIMEOUT = e.Duration.seconds(5);
const renewSession = makeFunctionReference<"mutation", { sessionToken: string }, typeof AccountValue.Type>("sessions:renew");

const ConvexAnswer = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("success"), value: e.Schema.Unknown }),
  e.Schema.Struct({ status: e.Schema.Literal("error"), errorMessage: e.Schema.String, errorData: e.Schema.optionalKey(e.Schema.Unknown) }),
]);

export class JiveServerImpl extends implementing(modules.jiveServer).uses(HttpClient.HttpClient) implements IJiveServer {
  *workerToken({ session, ...proof }: Parameters<NonNullable<IJiveServer["workerToken"]>>[0]) {
    return yield* this.call("action", makeFunctionReference<"action">("organizations:workerToken"), {
      ...proof, sessionToken: session.sessionToken,
    }, e.Schema.Struct({ deployment: e.Schema.String, token: e.Schema.NonEmptyString, expiresAt: e.Schema.Number }));
  }

  *openMachineSignInRequest(input: {
    readonly previousSession: e.Option.Option<Session>;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
    readonly callers: ReadonlyArray<SignInCaller>;
  }): EffectGen<OpenedSignInRequest, JiveServerError> {
    const call = "POST /sign-in-requests";
    const url = `${convexSiteUrl}/sign-in-requests`;
    const client = this.getDependency(HttpClient.HttpClient);
    const body = {
      ...e.Option.match(input.previousSession, { onNone: () => ({}), onSome: (session) => ({ previousSessionToken: session.sessionToken }) }),
      machine: input.machine,
      signedAt: input.signedAt,
      signature: input.signature,
      callers: input.callers,
      jiveVersion: version,
    };
    const answer = yield* e.pipe(
      client.execute(e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe(body))),
      // A refusal answers 403 with its reason in the same shape, so the status is not checked here.
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: MachineOpenValue }))),
      // Neither error quotes the body, which holds the previous session token.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(new JiveServerRefused({ call, reason: `${url} answered in an unexpected shape` }))),
    );
    if (answer.body.status === "refused") return yield* new JiveServerRefused({ call, reason: answer.body.reason });
    const opened = answer.body.request;
    return { ...opened, approvalDevices: opened.approvalDevices !== undefined ? opened.approvalDevices : 0 };
  }

  *checkInMachine(input: {
    readonly session: Session;
    readonly machine: MachineDescription;
    readonly signedAt: number;
    readonly signature: string;
  }): EffectGen<void, JiveServerError> {
    const call = "POST /computer-check-in";
    const url = `${convexSiteUrl}/computer-check-in`;
    const client = this.getDependency(HttpClient.HttpClient);
    const { machine, signedAt, signature } = input;
    const answer = yield* e.pipe(
      client.execute(e.pipe(HttpClientRequest.post(url), HttpClientRequest.bodyJsonUnsafe({ sessionToken: input.session.sessionToken, machine, signedAt, signature }))),
      // A refusal answers 403 with its reason in the same shape, so the status is not checked here.
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: CheckInValue }))),
      // Neither error quotes the body, which holds the session token.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call, url, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(new JiveServerRefused({ call, reason: `${url} answered in an unexpected shape` }))),
    );
    if (answer.body.status === "refused") return yield* new JiveServerRefused({ call, reason: answer.body.reason });
  }

  *addSignInCaller({ request, caller }: { readonly request: OpenedSignInRequest; readonly caller: SignInCaller }): EffectGen<boolean, JiveServerError> {
    const added = yield* this.call("action", api.signInRequests.addCaller, {
      requestId: request.requestId,
      claimSecret: request.claimSecret,
      caller: { programs: [...caller.programs] },
    }, AddCallerValue);
    return added === "added";
  }

  *claimSignInRequest({ request, signature }: { readonly request: OpenedSignInRequest; readonly signature: string }): EffectGen<SignInClaim, JiveServerError> {
    const claim = yield* this.call("action", api.signInRequests.claim, { requestId: request.requestId, claimSecret: request.claimSecret, signature }, ClaimValue);
    switch (claim.status) {
      case "pending": return SignInClaim.Pending();
      case "gone": return SignInClaim.Gone();
      case "approved": return SignInClaim.Approved({ session: { sessionToken: claim.sessionToken, expiresAt: claim.expiresAt } });
    }
  }

  *signInPipeline(idToken: string): EffectGen<Session, JiveServerError> {
    const outcome = yield* this.call("action", api.pipelineSessions.signIn, {}, PipelineSignInValue, e.Option.some(idToken));
    if (outcome.status === "refused") {
      return yield* new JiveServerRefused({ call: "pipelineSessions:signIn", reason: `Jive refused to sign this job in: ${outcome.reason}` });
    }
    return { sessionToken: outcome.sessionToken, expiresAt: outcome.expiresAt };
  }

  *accountOf(session: Session, { renew = false }: { readonly renew?: boolean } = {}): EffectGen<e.Option.Option<SessionAccount>, JiveServerError> {
    const args = { sessionToken: session.sessionToken };
    const readAccount = () => renew
      ? this.call("mutation", renewSession, args, AccountValue)
      : this.call("query", api.accounts.me, args, AccountValue);
    const account = yield* e.Effect.timeoutOrElse(e.Effect.gen(readAccount), {
      // git and ssh wait on this answer before they sign, so a network that swallows the request counts as no network.
      duration: ACCOUNT_CHECK_TIMEOUT,
      orElse: () => e.Effect.fail(new JiveServerUnreachable({
        call: getFunctionName(renew ? renewSession : api.accounts.me),
        url: convexUrl,
        transportFailure: `no answer within ${e.Duration.format(ACCOUNT_CHECK_TIMEOUT)}`,
      })),
    });
    return e.Option.fromNullOr(account);
  }

  *gitIdentityOf(session: Session): EffectGen<e.Option.Option<GitIdentity>, JiveServerError> {
    const { gitUsername, gitEmail } = yield* e.Effect.timeoutOrElse(
      e.Effect.gen(() => this.call("query", accountGitIdentity, { sessionToken: session.sessionToken }, GitIdentityValue)),
      {
        duration: ACCOUNT_CHECK_TIMEOUT,
        orElse: () => e.Effect.fail(new JiveServerUnreachable({
          call: getFunctionName(accountGitIdentity),
          url: convexUrl,
          transportFailure: "no answer within " + e.Duration.format(ACCOUNT_CHECK_TIMEOUT),
        })),
      },
    );
    if (gitUsername === null || gitEmail === null) return e.Option.none();
    return e.Result.getSuccess(parseGitIdentity({ name: gitUsername, email: gitEmail }));
  }

  *sshPublicKey(session: Session): EffectGen<string, JiveServerError> {
    const { publicKey } = yield* this.call("query", api.ssh.publicKey, { sessionToken: session.sessionToken }, PublicKeyValue);
    return publicKey;
  }

  *ensureSigningPasskey(input: {
    readonly session: Session;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
  }): EffectGen<{ readonly credentialId: string; readonly publicKeySpki: string }, JiveServerError> {
    return yield* this.call("action", api.signingPasskey.ensure, {
      sessionToken: input.session.sessionToken,
      repositoryOwner: input.repositoryOwner,
      repositoryName: input.repositoryName,
    }, SigningPasskeyValue);
  }

  *signWithSigningPasskey(input: {
    readonly session: Session;
    readonly repositoryOwner: string;
    readonly repositoryName: string;
    readonly challenge: Uint8Array;
  }): EffectGen<Uint8Array, JiveServerError> {
    const { signature } = yield* this.call("action", api.signingPasskey.sign, {
      sessionToken: input.session.sessionToken,
      repositoryOwner: input.repositoryOwner,
      repositoryName: input.repositoryName,
      challenge: bytesToBase64(input.challenge),
    }, SigningPasskeySignatureValue);
    const decoded = readBase64(signature);
    if (decoded._tag === "Rejected") {
      return yield* new JiveServerRefused({ call: "signingPasskey:sign", reason: "the signature was not base64" });
    }
    return decoded.bytes;
  }

  *signWithSshKey(session: Session, data: Uint8Array): EffectGen<Uint8Array, JiveServerError> {
    const bytes = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const { signature } = yield* this.call("action", api.ssh.sign, { sessionToken: session.sessionToken, data: bytes }, SignatureValue);
    return new Uint8Array(signature);
  }

  *connectable({ session, system }: { readonly session: Session; readonly system: "github" }): EffectGen<ReadonlyArray<string>, JiveServerError> {
    const answer = yield* this.call("query", connectableGitHub, { sessionToken: session.sessionToken, system }, ConnectableValue);
    return answer.organizations;
  }

  *connectSystem({ session, system, oneTimeCode }: {
    readonly session: Session;
    readonly system: "github";
    readonly oneTimeCode: OneTimeCode;
  }): EffectGen<SystemConnection, JiveServerError> {
    const blob = JSON.stringify({ code: oneTimeCode.code, codeVerifier: oneTimeCode.codeVerifier, redirectUri: oneTimeCode.redirectUri });
    const answer = yield* this.call("action", connectGitHub, { sessionToken: session.sessionToken, system, blob }, ConnectValue);
    switch (answer.status) {
      case "connected": return SystemConnection.Connected({ account: answer.account, maybePreviousNotEnded: e.Option.fromUndefinedOr(answer.previousNotEnded) });
      case "refused": return SystemConnection.Refused({ reason: answer.reason });
    }
  }

  *provision({ session, kind, instance, maybePipeline }: {
    readonly session: Session;
    readonly kind: string;
    readonly instance: unknown;
    readonly maybePipeline: e.Option.Option<NamedPipeline>;
  }): EffectGen<ProvisionAnswer, JiveServerError> {
    const pipeline = e.Option.match(maybePipeline, {
      onNone: () => ({}),
      onSome: ({ repository, maybeEnvironment }) => ({
        pipeline: {
          repository: { owner: repository.owner, name: repository.name },
          ...e.Option.match(maybeEnvironment, { onNone: () => ({}), onSome: (environment) => ({ environment }) }),
        },
      }),
    });
    const answer = yield* this.call("action", api.provision.default, { sessionToken: session.sessionToken, kind, instance, ...pipeline }, ProvisionValue);
    switch (answer.status) {
      case "ready": return ProvisionAnswer.Ready({ instanceId: answer.instanceId, outputs: answer.outputs ?? {} });
      case "inProgress": return ProvisionAnswer.InProgress({ retryAfterSeconds: answer.retryAfterSeconds });
      case "personNeeded": return ProvisionAnswer.PersonNeeded({ reason: answer.reason, url: answer.url });
      case "refused": return ProvisionAnswer.Refused({ reason: answer.reason });
    }
  }

  *createOrganization({ session, name, convexServer }: NewOrganization & { readonly session: Session }): EffectGen<{ readonly url: string }, JiveServerError> {
    const created = yield* this.call("action", api.organizations.create, { sessionToken: session.sessionToken, name, convexServer }, CreatedOrganizationValue);
    return { url: created.convexServer.url };
  }

  /** `kind` is the function's own (`F["_type"]`), passed because `api` only carries it in types. `bearer` goes in the Authorization header, where Convex verifies an ID token itself (the server's auth config). */
  private *call<F extends FunctionReference<"query" | "action" | "mutation">, A>(
    kind: F["_type"],
    fn: F,
    args: FunctionArgs<F>,
    value: e.Schema.Codec<A, unknown>,
    bearer: e.Option.Option<string> = e.Option.none(),
  ): EffectGen<A, JiveServerError> {
    const client = this.getDependency(HttpClient.HttpClient);
    const path = getFunctionName(fn);
    const failure = (reason: string) => new JiveServerRefused({ call: path, reason });
    const request = e.pipe(
      HttpClientRequest.post(`${convexUrl}/api/${kind}`),
      HttpClientRequest.bodyJsonUnsafe({ path, args: convexToJson(args as Value), format: "convex_encoded_json" }),
    );
    const answer = yield* e.pipe(
      client.execute(e.Option.isSome(bearer) ? HttpClientRequest.bearerToken(request, bearer.value) : request),
      e.Effect.flatMap(HttpClientResponse.schemaJson(e.Schema.Struct({ body: ConvexAnswer }))),
      // Neither error quotes the body or the request, which can hold a token, claim secret or signature.
      e.Effect.catchTag("HttpClientError", (error) => e.Effect.fail(new JiveServerUnreachable({ call: path, url: convexUrl, transportFailure: error.reason._tag }))),
      e.Effect.catchTag("SchemaError", () => e.Effect.fail(failure(`${convexUrl} answered in an unexpected shape`))),
    );
    if (answer.body.status === "error") {
      const data = answer.body.errorData;
      return yield* failure(typeof data === "string" ? data : answer.body.errorMessage);
    }
    const encoded = answer.body.value;
    const decoded = yield* e.Effect.try({
      try: () => jsonToConvex(encoded as Parameters<typeof jsonToConvex>[0]),
      catch: () => failure(`${path} answered in an unexpected encoding`),
    });
    return yield* e.pipe(
      e.Schema.decodeUnknownEffect(value)(decoded),
      e.Effect.mapError(() => failure(`${path} answered in an unexpected shape`)),
    );
  }
}
