import { makeFunctionReference } from "convex/server";
import * as e from "effect";

/**
 * What jive reads back from each `@jive-sh/server` function, as decoded from Convex's `convex_encoded_json` by
 * `convex/values`' `jsonToConvex`, the encoding Convex's own clients use (bytes arrive as `ArrayBuffer`).
 * `contract.test.ts` checks, at type-check time, that every answer `@jive-sh/server-client` declares for these
 * functions decodes here, so a server change that breaks jive fails jive's audit.
 */

export const OpenedSignInRequestValue = e.Schema.Struct({
  requestId: e.Schema.NonEmptyString,
  claimSecret: e.Schema.NonEmptyString,
  loginUrl: e.Schema.NonEmptyString,
  expiresAt: e.Schema.Number,
  // Absent from servers before phone approval.
  approvalDevices: e.Schema.optionalKey(e.Schema.Number),
});

/** What `POST <site>/sign-in-requests` answers (`@jive-sh/server`'s `convex/http.ts`), plain JSON rather than Convex's encoding. */
export const MachineOpenValue = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("opened"), request: OpenedSignInRequestValue }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
]);

/** What `POST <site>/computer-check-in` answers, plain JSON. */
export const CheckInValue = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("recorded") }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
]);

export const AddCallerValue = e.Schema.Literals(["added", "gone"]);

export const ClaimValue = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("pending") }),
  e.Schema.Struct({ status: e.Schema.Literal("approved"), sessionToken: e.Schema.NonEmptyString, expiresAt: e.Schema.Number }),
  e.Schema.Struct({ status: e.Schema.Literal("gone") }),
]);

export const PipelineSignInValue = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("signedIn"), sessionToken: e.Schema.NonEmptyString, expiresAt: e.Schema.Number }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
]);

export const ProvisionValue = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("ready"), instanceId: e.Schema.String, instance: e.Schema.Unknown, outputs: e.Schema.optionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)) }),
  e.Schema.Struct({ status: e.Schema.Literal("inProgress"), retryAfterSeconds: e.Schema.Number }),
  e.Schema.Struct({ status: e.Schema.Literal("personNeeded"), reason: e.Schema.String, url: e.Schema.String }),
  e.Schema.Struct({
    status: e.Schema.Literal("passkeyApproval"),
    reason: e.Schema.String,
    url: e.Schema.String,
    rpId: e.Schema.String,
    passkeyId: e.Schema.optionalKey(e.Schema.String),
  }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
]);

export const ConnectableValue = e.Schema.Struct({ organizations: e.Schema.Array(e.Schema.NonEmptyString) });
export const ConnectValue = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("connected"), account: e.Schema.String, previousNotEnded: e.Schema.optionalKey(e.Schema.String) }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
]);

// These two calls can ship in the daemon before the server publishes generated references for them.
type GitHubConnectionArgs = { sessionToken: string; system: "github" };
export const connectableGitHub = makeFunctionReference<"query", GitHubConnectionArgs, typeof ConnectableValue.Type>("connections:connectable");
export const connectGitHub = makeFunctionReference<"action", GitHubConnectionArgs & { blob: string }, typeof ConnectValue.Type>("connections:connect");
export const CreatedOrganizationValue = e.Schema.Struct({
  name: e.Schema.String,
  convexServer: e.Schema.Struct({ hosting: e.Schema.Literals(["managed", "selfHosted"]), url: e.Schema.String }),
});

export const AccountValue = e.Schema.NullOr(e.Schema.Struct({ username: e.Schema.String, sessionExpiresAt: e.Schema.Number }));
export const GitIdentityValue = e.Schema.Struct({
  gitUsername: e.Schema.NullOr(e.Schema.String),
  gitEmail: e.Schema.NullOr(e.Schema.String),
});
export const accountGitIdentity = makeFunctionReference<"query", { sessionToken: string }, typeof GitIdentityValue.Type>("accounts:gitIdentity");
export const PublicKeyValue = e.Schema.Struct({ publicKey: e.Schema.NonEmptyString });
export const SignatureValue = e.Schema.Struct({ signature: e.Schema.instanceOf(ArrayBuffer) });
export const SigningPasskeyValue = e.Schema.Struct({
  credentialId: e.Schema.NonEmptyString,
  publicKeySpki: e.Schema.NonEmptyString,
});
/** `signingPasskey:sign` returns standard base64, not bytes. The SSH signature above is the one that arrives as bytes. */
export const SigningPasskeySignatureValue = e.Schema.Struct({ signature: e.Schema.NonEmptyString });
