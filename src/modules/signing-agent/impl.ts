import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { accountKeyFailure } from "@/modules/account-key/interface";
import type { ISigningAgent } from "./interface";
import { failure, identitiesAnswer, parsePublicKeyLine, parseRequest, sameBytes, signResponse } from "./protocol";

export class SigningAgentImpl extends implementing(modules.signingAgent).uses(modules.accountKey) implements ISigningAgent {
  *answer(message: Uint8Array): EffectGen<Uint8Array> {
    const { accountKey } = this.dependencies;
    const request = parseRequest(message);
    if (request._tag === "Unsupported") return failure();

    const maybePersonal = yield* accountKey.cached();
    const orgKeys = yield* accountKey.cachedOrganizations();
    const personalIdentity = e.Option.map(maybePersonal, (key) => parsePublicKeyLine(key.publicKey));
    const orgIdentities = orgKeys.map((key) => ({ organization: key.organization, identity: parsePublicKeyLine(key.publicKey) }));

    if (request._tag === "RequestIdentities") {
      const identities = [
        ...(e.Option.isSome(personalIdentity) ? [personalIdentity.value] : []),
        ...orgIdentities.map(({ identity }) => identity),
      ];
      if (identities.length === 0) {
        yield* e.Effect.logWarning("No account public key on this machine yet; run `jive login` to fetch it");
      }
      return identitiesAnswer(identities);
    }

    if (e.Option.isSome(personalIdentity) && sameBytes(request.keyBlob, personalIdentity.value.keyBlob)) {
      const signed = yield* e.Effect.result(e.Effect.gen(() => accountKey.sign(request.data)));
      if (e.Result.isFailure(signed)) {
        yield* e.Effect.logError(`Could not sign: ${accountKeyFailure(signed.failure)}`);
        return failure();
      }
      yield* e.Effect.log(`Signed ${request.data.length} bytes`);
      return signResponse(signed.success);
    }

    const matchingOrg = orgIdentities.find(({ identity }) => sameBytes(request.keyBlob, identity.keyBlob));
    if (matchingOrg !== undefined) {
      const signed = yield* e.Effect.result(e.Effect.gen(() => accountKey.signForOrganization(matchingOrg.organization, request.data)));
      if (e.Result.isFailure(signed)) {
        yield* e.Effect.logError(`Could not sign for organization ${matchingOrg.organization}: ${accountKeyFailure(signed.failure)}`);
        return failure();
      }
      yield* e.Effect.log(`Signed ${request.data.length} bytes for organization ${matchingOrg.organization}`);
      return signResponse(signed.success);
    }

    if (e.Option.isNone(personalIdentity) && orgIdentities.length === 0) {
      yield* e.Effect.logWarning("No account public key on this machine yet; run `jive login` to fetch it");
      return failure();
    }
    yield* e.Effect.logWarning("Refused a sign request for a key this agent does not hold");
    return failure();
  }
}
