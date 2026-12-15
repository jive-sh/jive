import { api } from "@jive-sh/server-client";
import { makeFunctionReference, type FunctionArgs, type FunctionReference } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { MemberOrganizationName } from "@/modules/organizations/repository";
import { OrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { AccountValue } from "./contract";
import { JIVE_API_AUDIENCE, JiveServerRefused, type JiveServerError, type MemberRead } from "./interface";
import { OrganizationAccess, OrganizationServers } from "./organization-repository";

export const unavailable = () => new JiveServerRefused({
  call: "Organization SSH", reason: "Jive could not confirm access to this organization's SSH key.",
});

interface SshRequest<F extends FunctionReference<"query" | "mutation" | "action">, A> {
  readonly kind: F["_type"];
  readonly fn: F;
  readonly args: FunctionArgs<F>;
  readonly schema: e.Schema.Codec<A, unknown>;
  readonly destination?: { readonly url: string; readonly bearer: string };
}

export interface SshCall {
  <F extends FunctionReference<"query" | "mutation" | "action">, A>(request: SshRequest<F, A>): EffectGen<A, JiveServerError>;
}

const Deployment = e.Schema.String.check(e.Schema.isPattern(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/));
const managed = e.Schema.is(Deployment);
const memberName = e.Schema.is(MemberOrganizationName);
const safeName = e.Schema.is(OrganizationPublicKey.fields.organization);
const { organization, organizationId } = OrganizationPublicKey.fields;
const Membership = e.Schema.Struct({
  organization, organizationId, deployment: Deployment, account: e.Schema.NonEmptyString,
  role: e.Schema.Literals(["owner", "member"]), expiresAt: e.Schema.Int,
});
const Confirmation = e.Schema.Struct({ ...Membership.fields, nonce: e.Schema.String.check(e.Schema.isUUID(4)) });
const confirmed = e.Schema.decodeUnknownOption(Confirmation, { onExcessProperty: "error" });
const currentMember = makeFunctionReference<"mutation", typeof Confirmation.Type & { membershipCheck: string },
  typeof Confirmation.Type | null>("organizations:currentMember");

const header = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Struct({
  alg: e.Schema.Literal("ES256"), typ: e.Schema.Literal("jive-organization-access+jwt"), kid: e.Schema.NonEmptyString,
})), { onExcessProperty: "error" });
const Person = e.Schema.Struct({
  iss: e.Schema.Literal(JIVE_API_AUDIENCE), aud: e.Schema.String, sub: Membership.fields.account,
  iat: e.Schema.Int, exp: e.Schema.Int, organization, role: Membership.fields.role,
});
const BoundPerson = e.Schema.Struct({
  ...Person.fields, organizationId, deployment: Deployment, membershipExpiresAt: e.Schema.Int,
  membershipCheck: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)),
});
// Core omits the entire binding for legacy access. A partial binding or a device claim is never legacy.
const claims = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(e.Schema.Union([BoundPerson, Person])), {
  onExcessProperty: "error",
});

interface Destination {
  readonly organization: string;
  readonly deployment: string;
}

/**
 * Only consider the JWT returned directly by core for this session. Its decoded claims are routing
 * constraints, never authority. The issuer must confirm the issuance, live session and membership
 * with a new nonce before we send the bearer. Convex authenticates it again at the destination.
 */
function issued(input: Destination & {
  readonly access: typeof OrganizationAccess.Type; readonly sessionExpiresAt: number;
}): e.Option.Option<typeof Person.Type | typeof BoundPerson.Type> {
  const { access, deployment, organization } = input;
  const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{86}$/.exec(access.token);
  if (!parts || e.Option.isNone(header(Buffer.from(parts[1]!, "base64url").toString("utf8")))) return e.Option.none();
  const payload = claims(Buffer.from(parts[2]!, "base64url").toString("utf8"));
  if (e.Option.isNone(payload)) return e.Option.none();
  const value = payload.value;
  if (value.organization !== organization || value.aud !== "jive-organization-access:" + organization ||
      value.iat >= value.exp || value.exp * 1000 !== access.expiresAt || access.expiresAt > input.sessionExpiresAt ||
      access.expiresAt <= Date.now()) return e.Option.none();
  if ("membershipCheck" in value && (value.deployment !== deployment || value.membershipExpiresAt !== access.expiresAt)) {
    return e.Option.none();
  }
  return e.Option.some(value);
}

export class OrganizationSshIssuer {
  constructor(private readonly send: SshCall) {}

  private *call<F extends FunctionReference<"query" | "mutation" | "action">, A>(request: SshRequest<F, A>) {
    // Even a refusal can echo a membership reference, bearer, session or signature.
    return yield* e.pipe(
      e.Effect.gen(() => this.send(request)),
      e.Effect.timeout("5 seconds"),
      e.Effect.mapError(unavailable),
    );
  }

  private *current(login: MemberRead) {
    if (login.isCurrent ? !(yield* login.isCurrent()) : "generation" in login.session) return yield* unavailable();
  }

  *directory(login: MemberRead) {
    yield* this.current(login);
    const args = { sessionToken: login.session.sessionToken };
    const account = yield* this.call({ kind: "query", fn: api.accounts.me, args, schema: AccountValue });
    if (!account || !Number.isSafeInteger(account.sessionExpiresAt) || account.sessionExpiresAt <= Date.now()) {
      return yield* unavailable();
    }
    yield* this.current(login);
    const entries = yield* this.call({ kind: "query", fn: api.organizations.list, args, schema: OrganizationServers });
    // Validate the issuer's whole list before projecting SSH destinations. An ineligible spelling
    // must not hide a collision with a selectable name, even on a case-insensitive filesystem.
    const spellings = new Set<string>();
    const names = new Set<string>();
    const deployments = new Set<string>();
    const destinations = new Map<string, string>();
    for (const { name, convexServer } of entries) {
      if (!memberName(name) || spellings.has(name.toLowerCase())) return yield* unavailable();
      spellings.add(name.toLowerCase());
      names.add(name);
      if (convexServer?.hosting !== "managed" || !managed(convexServer.url)) continue;
      if (deployments.has(convexServer.url)) return yield* unavailable();
      deployments.add(convexServer.url);
      if (safeName(name)) destinations.set(name, convexServer.url);
    }
    yield* this.current(login);
    if (account.sessionExpiresAt <= Date.now()) return yield* unavailable();
    return { names, destinations, sessionExpiresAt: account.sessionExpiresAt };
  }

  /** Only this issuance reference can cross a CLI prompt. A verifier holds neither login nor bearer. */
  private verifier({ member, membershipCheck }: { readonly member: typeof Membership.Type; readonly membershipCheck: string }) {
    const self = this;
    return function* (login: MemberRead) {
      yield* self.current(login);
      if (member.expiresAt <= Date.now()) return yield* unavailable();
      const expected = { ...member, nonce: crypto.randomUUID() };
      const answer = confirmed(yield* self.call({
        kind: "mutation", fn: currentMember, args: { ...expected, membershipCheck },
        schema: e.Schema.Unknown,
      }));
      yield* self.current(login);
      if (!e.Option.contains(answer, expected) || member.expiresAt <= Date.now()) return yield* unavailable();
    };
  }

  *open(input: MemberRead & Destination & { readonly sessionExpiresAt: number }) {
    const { maybeAccess } = yield* this.membership(input);
    return yield* e.Effect.fromOption(maybeAccess, unavailable);
  }

  *membership(input: MemberRead & Destination & { readonly sessionExpiresAt: number }) {
    yield* this.current(input);
    const { organization, deployment, session, sessionExpiresAt } = input;
    const access = yield* this.call({
      kind: "action", fn: api.organizations.accessToken, args: { sessionToken: session.sessionToken, organization },
      schema: OrganizationAccess,
    });
    yield* this.current(input);
    const value = yield* e.Effect.fromOption(
      issued({ organization, deployment, access, sessionExpiresAt }), unavailable,
    );
    const { sub: account, role } = value;
    if (!("membershipCheck" in value)) return { account, maybeAccess: e.Option.none<never>() };
    const { organizationId, membershipCheck } = value;
    const member = { organization, deployment, organizationId, account, role, expiresAt: access.expiresAt };
    const self = this;
    const verifyIssuance = this.verifier({ member, membershipCheck });
    const confirm = () => verifyIssuance(input);
    yield* confirm();
    return { account, maybeAccess: e.Option.some({
      member, confirm, verifyIssuance,
      *action<F extends FunctionReference<"action">, A>(request: {
        readonly fn: F; readonly args: FunctionArgs<F>; readonly schema: e.Schema.Codec<A, unknown>;
      }): EffectGen<A, JiveServerError> {
        yield* self.current(input);
        if (member.expiresAt <= Date.now()) return yield* unavailable();
        const result = yield* self.call({
          ...request, kind: "action", destination: { url: deployment, bearer: access.token },
        });
        yield* confirm();
        return result;
      },
    }) };
  }
}
