import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { modules } from "@/modules";
import { organizationKeyFailure } from "@/modules/organization-key/interface";
import type { ISigningAgent } from "./interface";
import { failure, identitiesAnswer, parsePublicKeyLine, parseRequest, sameBytes, signResponse } from "./protocol";

export class SigningAgentImpl extends implementing(modules.signingAgent).uses(modules.organizationKey) implements ISigningAgent {
  *answer(message: Uint8Array): EffectGen<Uint8Array> {
    const { organizationKey } = this.dependencies;
    const request = parseRequest(message);
    if (request._tag === "Unsupported") return failure();

    const keys = yield* organizationKey.cachedOrganizations();
    const identities = keys.map((key) => ({ organization: key.organization, identity: parsePublicKeyLine(key.publicKey) }));
    if (request._tag === "RequestIdentities") return identitiesAnswer(identities.map(({ identity }) => identity));

    const matches = identities.filter(({ identity }) => sameBytes(request.keyBlob, identity.keyBlob));
    const maybeMatch = e.Array.head(matches);
    if (matches.length !== 1 || e.Option.isNone(maybeMatch)) {
      yield* e.Effect.logWarning("The requested SSH key must match exactly one organization");
      return failure();
    }
    const { organization } = maybeMatch.value;
    const signed = yield* e.Effect.result(e.Effect.gen(() => organizationKey.signForOrganization(organization, request.data)));
    if (e.Result.isFailure(signed)) {
      yield* e.Effect.logError(`Could not sign for organization ${organization}: ${organizationKeyFailure(signed.failure)}`);
      return failure();
    }
    yield* e.Effect.log(`Signed ${request.data.length} bytes for organization ${organization}`);
    return signResponse(signed.success);
  }
}
