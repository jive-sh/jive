import { makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { createHash } from "node:crypto";
import type { PublishedSession } from "@/modules/session/interface";
import { JIVE_API_AUDIENCE, type JiveServerError } from "./interface";
import type { OperatorRequest } from "./operator-protocol";

export interface MemberOperation {
  readonly session: PublishedSession;
  readonly operation: OperatorRequest;
  isCurrent(): EffectGen<boolean>;
}

export interface OperatorCall {
  <F extends FunctionReference<"mutation" | "action">>(input: {
    readonly kind: F["_type"];
    readonly fn: F;
    readonly args: FunctionArgs<F>;
    readonly destination?: { readonly url: string; readonly bearer: string };
  }): EffectGen<unknown, JiveServerError>;
}

const stableId = e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_-]+$/));
const header = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Struct({
  typ: e.Schema.Literal("jive-organization-access+jwt"), alg: e.Schema.Literal("ES256"), kid: e.Schema.NonEmptyString,
})), { onExcessProperty: "error" });
const claims = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Struct({
  iss: e.Schema.Literal(JIVE_API_AUDIENCE), aud: e.Schema.NonEmptyString, sub: stableId,
  iat: e.Schema.Int, exp: e.Schema.Int, membershipExpiresAt: e.Schema.Int,
  role: e.Schema.Literals(["member", "owner"]), organization: e.Schema.NonEmptyString, organizationId: stableId,
  deployment: e.Schema.String.check(e.Schema.isPattern(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/)),
  membershipCheck: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
})), { onExcessProperty: "error" });

export type Membership = {
  readonly organization: string;
  readonly organizationId: string;
  readonly account: string;
  readonly role: "owner" | "member";
  readonly deployment: string;
  readonly expiresAt: number;
  readonly membershipCheck: string;
};
const currentMember = makeFunctionReference<"mutation", Membership & { nonce: string },
  (Omit<Membership, "membershipCheck"> & { nonce: string }) | null>("organizations:currentMember");

export interface OperatorAccess {
  readonly url: string;
  readonly bearer: e.Option.Option<string>;
  readonly expiresAt: number;
}

/**
 * The only input is the result of organizations:accessToken on core, never a token from a peer.
 * Claims constrain routing. Only the issuer confirms the live session, membership row and deployment.
 * No SSH filename rules apply to an organization name here.
 */
export function person(input: { readonly name: string; readonly access: OperatorAccess }) {
  const { url, bearer, expiresAt } = input.access;
  if (e.Option.isNone(bearer) || expiresAt <= Date.now()) return e.Option.none();
  const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{86}$/.exec(bearer.value);
  if (!parts || e.Option.isNone(header(Buffer.from(parts[1]!, "base64url").toString("utf8")))) return e.Option.none();
  const payload = claims(Buffer.from(parts[2]!, "base64url").toString("utf8"));
  if (e.Option.isNone(payload)) return e.Option.none();
  const { organization, organizationId, deployment, sub, role, exp, iat, aud, membershipCheck, membershipExpiresAt } = payload.value;
  if (organization !== input.name || deployment !== url || aud !== "jive-organization-access:" + organization ||
      exp <= iat || expiresAt !== exp * 1000 || expiresAt !== membershipExpiresAt) return e.Option.none();
  return e.Option.some({
    member: { organization, organizationId, deployment, account: sub, role, expiresAt, membershipCheck },
    destination: { url, bearer: bearer.value },
  });
}

export const refused = e.Effect.fail("refused" as const);
export const unavailable = e.Effect.fail("unavailable" as const);

export interface OperatorContext extends MemberOperation {
  readonly call: OperatorCall;
  readonly member: Membership;
  readonly destination: { readonly url: string; readonly bearer: string };
  readonly original: e.Option.Option<Membership>;
}

/** Bind a multi-request selection without storing a bearer or reusing an authorization decision. */
export const sessionBinding = ({ session, member }: Pick<OperatorContext, "session" | "member">) =>
  createHash("sha256").update(JSON.stringify({
    generation: session.generation, sessionToken: session.sessionToken,
    account: member.account, organization: member.organization, organizationId: member.organizationId,
    role: member.role, deployment: member.deployment,
  })).digest("hex");

export function* confirm(context: OperatorContext): EffectGen<void, "refused" | "unavailable"> {
  // Recheck the original issuance across an interactive prompt. Removal and rejoining under the
  // same role must not let a new membership spend the old selection.
  const members = e.Option.isSome(context.original) ? [context.original.value, context.member] : [context.member];
  for (const { membershipCheck, ...member } of members) {
    if (member.expiresAt <= Date.now() || !(yield* context.isCurrent())) return yield* refused;
    const expected = { ...member, nonce: crypto.randomUUID() };
    const answer = yield* e.pipe(
      e.Effect.gen(() => context.call({
        kind: "mutation", fn: currentMember, args: { ...expected, membershipCheck },
      })),
      e.Effect.timeout("5 seconds"),
      e.Effect.mapError(() => "unavailable" as const),
    );
    if (!e.Equal.equals(answer, expected) || !(yield* context.isCurrent())) return yield* refused;
  }
  if (members.some(({ expiresAt }) => expiresAt <= Date.now())) return yield* refused;
}
