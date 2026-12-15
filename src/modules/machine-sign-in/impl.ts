import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { SignInClaim, jiveServerFailure, type OpenedSignInRequest, type Session, type SignInCaller } from "@/modules/jive-server/interface";
import { SignInFailed, type PublishedSession, type SignInAttempt } from "@/modules/session/interface";
import type { IMachineSignIn } from "./interface";

const CLAIM_INTERVAL = e.Duration.seconds(2);

/**
 * What the machine key signs, as `@jive-sh/server`'s `convex/model/machineKeys.ts` checks it. Each side keeps its own
 * copy; a sign-in against the live server is what proves they agree.
 */
const openMessage = (input: { readonly publicKey: string; readonly signedAt: number }): string => `jive-sign-in-open\n${input.publicKey}\n${input.signedAt}`;
const claimMessage = (requestId: string): string => `jive-sign-in-claim\n${requestId}`;

interface Attempt {
  readonly organizationKeys: boolean;
  readonly attemptId: string;
  readonly opened: e.Deferred.Deferred<OpenedSignInRequest, SignInFailed>;
  readonly ended: e.Deferred.Deferred<PublishedSession, SignInFailed>;
  readonly cancelled: e.Deferred.Deferred<never, SignInFailed>;
}

export class MachineSignInImpl extends implementing(modules.machineSignIn).uses(
  modules.session,
  modules.jiveServer,
  modules.machineIdentity,
) implements IMachineSignIn {
  private readonly attempt = e.Ref.makeUnsafe(e.Option.none<Attempt>());
  /** Serialize registration and logout. No request to the server runs inside this permit. */
  private readonly changing = e.Semaphore.makeUnsafe(1);

  *startOrJoin(caller: SignInCaller): EffectGen<SignInAttempt, SignInFailed> {
    const { attempt, joining } = yield* this.changing.withPermit(
      e.Effect.uninterruptible(e.Effect.gen(() => this.register(caller))),
    );
    const request = yield* e.Deferred.await(attempt.opened);
    if (joining) {
      // The request stays usable if the server can't add the name: the person just sees fewer programs.
      yield* e.Effect.raceFirst(e.Deferred.await(attempt.cancelled), e.pipe(
        e.Effect.gen(() => this.dependencies.jiveServer.addSignInCaller({ request, caller })),
        e.Effect.catch((error) => e.Effect.logWarning(`Jive did not add ${caller.programs.join(" › ")} to the sign-in: ${jiveServerFailure(error)}`)),
      ));
      yield* e.Effect.log(`${caller.programs.join(" › ")} joined the sign-in waiting at ${request.loginUrl}`);
    }
    if (yield* e.Deferred.isDone(attempt.cancelled)) return yield* e.Deferred.await(attempt.cancelled);
    const { loginUrl, expiresAt, approvalDevices } = request;
    return { attemptId: attempt.attemptId, loginUrl, expiresAt, approvalDevices };
  }

  private *register(caller: SignInCaller): EffectGen<{ readonly attempt: Attempt; readonly joining: boolean }, SignInFailed> {
    const organizationKeys = e.Option.isSome(yield* e.Effect.serviceOption(modules.organizationKeyDirectory));
    const current = yield* e.Ref.get(this.attempt);
    if (e.Option.isSome(current) && !(yield* e.Deferred.isDone(current.value.ended))) {
      const opening = !(yield* e.Deferred.isDone(current.value.opened));
      if (opening || e.Option.isSome(yield* this.waiting())) {
        if (current.value.organizationKeys !== organizationKeys) {
          return yield* new SignInFailed({ reason: "A different kind of Jive sign-in is already in progress." });
        }
        return { attempt: current.value, joining: true };
      }
    }
    yield* this.cancelAttempt();
    const attempt: Attempt = {
      organizationKeys,
      attemptId: crypto.randomUUID(),
      opened: yield* e.Deferred.make<OpenedSignInRequest, SignInFailed>(),
      ended: yield* e.Deferred.make<PublishedSession, SignInFailed>(),
      cancelled: yield* e.Deferred.make<never, SignInFailed>(),
    };
    yield* e.Ref.set(this.attempt, e.Option.some(attempt));
    // The opening and polling belong to the machine, even if one client disconnects.
    yield* e.Effect.forkDetach(e.pipe(
      e.Effect.raceFirst(e.Deferred.await(attempt.cancelled), e.Effect.gen(() => this.openAndClaim({ attempt, caller }))),
      e.Effect.exit,
      e.Effect.flatMap((exit) => e.Effect.gen(function* () {
        if (e.Exit.isFailure(exit)) yield* e.Deferred.failCause(attempt.opened, exit.cause);
        yield* e.Deferred.done(attempt.ended, exit);
      })),
    ));
    return { attempt, joining: false };
  }

  *waiting(): EffectGen<e.Option.Option<OpenedSignInRequest>> {
    const current = yield* e.Ref.get(this.attempt);
    if (e.Option.isNone(current) || (yield* e.Deferred.isDone(current.value.ended))) return e.Option.none();
    const opened = yield* e.Deferred.poll(current.value.opened);
    if (e.Option.isNone(opened)) return e.Option.none();
    return e.Option.filter(yield* e.Effect.option(opened.value), (request) => request.expiresAt > Date.now());
  }

  *awaitEnd(attemptId?: string): EffectGen<PublishedSession, SignInFailed> {
    const maybeAttempt = yield* e.Ref.get(this.attempt);
    if (e.Option.isNone(maybeAttempt)) return yield* new SignInFailed({ reason: "no sign-in is under way; start one first" });
    if (attemptId !== undefined && attemptId !== maybeAttempt.value.attemptId) {
      return yield* new SignInFailed({ reason: "the sign-in was cancelled or replaced" });
    }
    const published = yield* e.Deferred.await(maybeAttempt.value.ended);
    if (!(yield* this.dependencies.session.isCurrent(published))) {
      return yield* new SignInFailed({ reason: "The session changed while signing in. Sign in again." });
    }
    return published;
  }

  *signOut(): ReturnType<IMachineSignIn["signOut"]> {
    const self = this;
    yield* this.changing.withPermit(e.Effect.uninterruptible(e.Effect.gen(function* () {
      yield* self.cancelAttempt();
      // The session lock waits for any in-flight rename. Never wait for network cleanup here.
      yield* self.dependencies.session.forget();
    })));
  }

  private *cancelAttempt(): EffectGen<void> {
    const current = yield* e.Ref.getAndSet(this.attempt, e.Option.none());
    if (e.Option.isNone(current)) return;
    const { opened, ended, cancelled } = current.value;
    const failure = new SignInFailed({ reason: "the sign-in was cancelled" });
    yield* e.Deferred.fail(cancelled, failure);
    yield* e.Deferred.fail(opened, failure);
    yield* e.Deferred.fail(ended, failure);
  }

  private *openAndClaim({ attempt, caller }: { readonly attempt: Attempt; readonly caller: SignInCaller }): EffectGen<PublishedSession, SignInFailed> {
    const { session, jiveServer, machineIdentity } = this.dependencies;
    const pending = yield* session.beginSignIn();
    const keyFailure = (error: { readonly detail: string }) => new SignInFailed({ reason: `this machine's key: ${error.detail}` });
    const machine = yield* e.pipe(e.Effect.gen(() => machineIdentity.describe()), e.Effect.mapError(keyFailure));
    const signedAt = Date.now();
    const signature = yield* e.pipe(e.Effect.gen(() => machineIdentity.sign(openMessage({ publicKey: machine.publicKey, signedAt }))), e.Effect.mapError(keyFailure));
    const request = yield* e.pipe(
      // The last session, even one the server has ended, tells it whose phones to ask.
      e.Effect.gen(() => jiveServer.openMachineSignInRequest({ previousSession: pending.previousSession, machine, signedAt, signature, callers: [caller] })),
      e.Effect.mapError((error) => new SignInFailed({ reason: `could not open a sign-in request: ${jiveServerFailure(error)}` })),
    );
    const claimSignature = yield* e.pipe(e.Effect.gen(() => machineIdentity.sign(claimMessage(request.requestId))), e.Effect.mapError(keyFailure));
    yield* e.Effect.log(`${caller.programs.join(" › ")} asked to sign in to Jive: ${request.loginUrl}`);
    if (!(yield* e.Deferred.succeed(attempt.opened, request))) return yield* e.Deferred.await(attempt.cancelled);
    const claimed = yield* this.claimWhenApproved({ request, signature: claimSignature });
    if (yield* e.Deferred.isDone(attempt.cancelled)) return yield* e.Deferred.await(attempt.cancelled);
    const published = yield* pending.adopt(claimed);
    yield* e.Effect.log(`Signed in to Jive until ${new Date(claimed.expiresAt).toISOString()}`);
    return published;
  }

  private *claimWhenApproved(input: { readonly request: OpenedSignInRequest; readonly signature: string }): EffectGen<Session, SignInFailed> {
    const { jiveServer } = this.dependencies;
    while (Date.now() < input.request.expiresAt) {
      const claim = yield* e.pipe(
        e.Effect.gen(() => jiveServer.claimSignInRequest(input)),
        e.Effect.mapError((error) => new SignInFailed({ reason: `could not claim the sign-in: ${jiveServerFailure(error)}` })),
      );
      if (Date.now() >= input.request.expiresAt) break;
      if (SignInClaim.$is("Approved")(claim)) return claim.session;
      if (SignInClaim.$is("Gone")(claim)) return yield* new SignInFailed({ reason: "the sign-in request expired or was already used; sign in again" });
      yield* e.Effect.sleep(CLAIM_INTERVAL);
    }
    return yield* new SignInFailed({ reason: "nobody approved the sign-in before it expired; sign in again" });
  }
}
