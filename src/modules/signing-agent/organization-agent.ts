import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { OrganizationUse } from "./organization-protocol";
import { signedFile, signData, validAuthentication, validSignature, verifiedSession } from "./organization-wire";
import { AgentMessageType, failure, identitiesAnswer, sameBytes, signResponse } from "./protocol";

interface Signer {
  readonly identity: { readonly keyBlob: Uint8Array; readonly comment: string };
  readonly hostKey: e.Option.Option<Uint8Array>;
  isCurrent(): EffectGen<boolean>;
  current(): boolean;
  sign(input: {
    readonly data: Uint8Array;
    readonly sessionBinding: e.Option.Option<Uint8Array>;
  }): EffectGen<Uint8Array, unknown, e.FileSystem.FileSystem>;
}

const SessionBind = 27;
const Success = 6;

/** One allowance across all connections to this invocation, including simultaneous sign requests. */
export class OrganizationAgent {
  private spent = false;

  constructor(private readonly input: { readonly use: OrganizationUse; readonly signer: Signer }) {}

  connection() {
    const { use, signer } = this.input;
    const { identity, hostKey } = signer;
    const transport = use._tag === "Ssh" || use._tag === "GitTransport";
    let bound = e.Option.none<{ readonly sessionId: Uint8Array; readonly hostKey: Uint8Array; readonly message: Uint8Array }>();
    let refused = false;
    const answer = (message: Uint8Array) => e.Effect.gen({ self: this }, function* () {
      if (refused || this.spent || !signer.current()) return failure();
      if (message[0] === AgentMessageType.RequestIdentities && message.length === 1) {
        return (yield* signer.isCurrent()) && signer.current() ? identitiesAnswer([identity]) : failure();
      }
      if (message[0] === SessionBind) {
        refused = true;
        if (!transport || e.Option.isSome(bound) || e.Option.isNone(hostKey)) return failure();
        const binding = { message: Uint8Array.from(message), hostKey: Uint8Array.from(hostKey.value) };
        const maybeSessionId = verifiedSession(binding);
        if (e.Option.isNone(maybeSessionId)) return failure();
        bound = e.Option.some({ ...binding, sessionId: maybeSessionId.value });
        refused = false;
        return Uint8Array.of(Success);
      }
      const data = signData({ message, keyBlob: identity.keyBlob });
      if (e.Option.isNone(data)) return failure();
      if (use._tag === "GitSign" || use._tag === "SignFile") {
        if ((use._tag === "SignFile" && use.namespace === "git") || !sameBytes(data.value, signedFile(use))) return failure();
      } else {
        if (e.Option.isNone(bound) || !validAuthentication({
          data: data.value, sessionId: bound.value.sessionId, hostKey: bound.value.hostKey,
          user: use._tag === "Ssh" ? use.user : "git", keyBlob: identity.keyBlob,
        })) return failure();
      }
      // Consume before the first asynchronous check. A refusal or cancellation cannot enable a retry.
      this.spent = true;
      const signature = yield* signer.sign({ data: data.value, sessionBinding: e.Option.map(bound, b => b.message) });
      return signer.current() && validSignature(signature) ? signResponse(signature) : failure();
    });
    return (message: Uint8Array) => e.Effect.catchCause(answer(message), () => e.Effect.succeed(failure()));
  }
}
