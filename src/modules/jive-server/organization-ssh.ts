import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { createPublicKey, verify } from "node:crypto";
import { modules } from "@/modules";
import {
  OrganizationPublicKey, validateOrganizationKeys, type IOrganizationKeyDirectory,
} from "@/modules/session/org-key-cache/interface";
import type { OrganizationSsh } from "@/modules/signing-agent/organization-authority";
import { OpenOrganizationAgent } from "@/modules/signing-agent/organization-protocol";
import {
  organizationIdentity, signedFile, validAuthentication, validSignature, verifiedSession,
} from "@/modules/signing-agent/organization-wire";
import { sameBytes } from "@/modules/signing-agent/protocol";
import { SignatureValue } from "./contract";
import type { JiveServerError } from "./interface";
import { pinnedHostKey } from "./organization-ssh-host";
import { OrganizationSshIssuer, unavailable, type SshCall } from "./organization-ssh-membership";

type Selection = Parameters<OrganizationSsh["currentMember"]>[0];
type Host = Parameters<NonNullable<OrganizationSsh["host"]>>[0];
type File = Parameters<NonNullable<OrganizationSsh["file"]>>[0];
type Sign = Parameters<OrganizationSsh["sign"]>[0];
type Access = ReturnType<OrganizationSshIssuer["open"]> extends Generator<infer _Y, infer A, infer _N> ? A : never;
const publicKey = makeFunctionReference<"action", Record<string, never>, OrganizationPublicKey | null>("ssh:publicKey");
const sign = makeFunctionReference<"action", Sign["request"], typeof SignatureValue.Type>("ssh:sign");
const host = OpenOrganizationAgent.fields.use.members[2].fields;
const file = OpenOrganizationAgent.fields.use.members[3].fields;
const validHost = e.Schema.is(e.Schema.Struct({ host: host.host, port: host.port, user: host.user }));
const validFile = e.Schema.is(e.Schema.Struct({ namespace: file.namespace, digest: file.digest }));

function verifiedSignature(input: { readonly keyBlob: Uint8Array; readonly data: ArrayBuffer; readonly signature: ArrayBuffer }) {
  const signature = new Uint8Array(input.signature);
  if (!validSignature(signature)) return false;
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(input.keyBlob.subarray(-32)).toString("base64url") }, format: "jwk",
    });
    return verify(null, new Uint8Array(input.data), key, signature.subarray(-64));
  } catch {
    return false;
  }
}

/** One instance per server client. Only the daemon exposes it to a serving session. */
export class ManagedOrganizationSsh implements IOrganizationKeyDirectory, OrganizationSsh {
  private readonly issuer: OrganizationSshIssuer;
  // A socket may spend its selection once. A new membership for the same owner cannot redeem an old selection.
  private readonly issued = new WeakMap<Sign["expected"], {
    readonly generation: number;
    readonly deployment: string;
    readonly confirm: Access["confirm"];
  }>();

  constructor(call: SshCall) {
    this.issuer = new OrganizationSshIssuer(call);
  }

  private *readKey(access: Access) {
    const row = yield* access.action({ fn: publicKey, args: {}, schema: e.Schema.NullOr(OrganizationPublicKey) });
    if (row === null) return e.Option.none<OrganizationPublicKey>();
    if (row.organization !== access.member.organization || row.organizationId !== access.member.organizationId ||
        e.Option.isNone(organizationIdentity(row.publicKey))) return yield* unavailable();
    return e.Option.some(row);
  }

  *publicKeys(session: Parameters<IOrganizationKeyDirectory["publicKeys"]>[0]): ReturnType<IOrganizationKeyDirectory["publicKeys"]> {
    return (yield* this.refresh({ session })).keys;
  }

  *refresh(input: Parameters<NonNullable<IOrganizationKeyDirectory["refresh"]>>[0]): ReturnType<NonNullable<IOrganizationKeyDirectory["refresh"]>> {
    const { session, organization: selected } = input;
    const { names, destinations, sessionExpiresAt } = yield* this.issuer.directory({ session });
    // Only a confirmed absence from the roster or an authoritative key read can retire an old file.
    const unconfirmed = new Set(names);
    const candidates = new Set(selected === undefined ? destinations.keys() : [selected]);
    let maybeRenamedId = e.Option.none<string>();
    if (selected !== undefined && !names.has(selected) && destinations.size > 0) {
      // The roster has no IDs. Only a name outside this login's published keys can be a rename.
      const sessions = yield* e.Effect.fromOption(yield* e.Effect.serviceOption(modules.session), unavailable);
      const login = yield* e.pipe(e.Effect.gen(() => sessions.signingLogin()), e.Effect.mapError(unavailable));
      if (login.session.sessionToken !== session.sessionToken) return yield* unavailable();
      const published = yield* e.Effect.fromOption(login.maybeKeys, unavailable);
      const original = published.find(key => key.organization === selected);
      if (original) {
        maybeRenamedId = e.Option.some(original.organizationId);
        for (const name of destinations.keys()) candidates.add(name);
        for (const key of published) candidates.delete(key.organization);
      } else {
        // A pending cleanup or retry is not a published identity to search for.
        unconfirmed.add(selected);
      }
    }
    const keys: OrganizationPublicKey[] = [];
    const accounts = new Set<string>();
    const ids = new Set<string>();
    const checks = [];
    for (const [organization, deployment] of destinations) {
      if (!candidates.has(organization)) continue;
      const { account, maybeAccess } = yield* this.issuer.membership({ session, organization, deployment, sessionExpiresAt });
      accounts.add(account);
      if (accounts.size !== 1) return yield* unavailable();
      if (e.Option.isNone(maybeAccess)) continue;
      const access = maybeAccess.value;
      if (ids.has(access.member.organizationId)) return yield* unavailable();
      ids.add(access.member.organizationId);
      checks.push(access.confirm);
      if (e.Option.isSome(maybeRenamedId) && access.member.organizationId !== maybeRenamedId.value) continue;
      const maybeKey = yield* this.readKey(access);
      unconfirmed.delete(organization);
      if (e.Option.isSome(maybeKey)) keys.push(maybeKey.value);
    }
    // A later organization's response may have raced a removal or reassignment in an earlier one.
    const latest = yield* this.issuer.directory({ session });
    if (!e.Equal.equals(names, latest.names) || !e.Equal.equals(destinations, latest.destinations)) return yield* unavailable();
    for (const check of checks) yield* check();
    if (sessionExpiresAt <= Date.now() || latest.sessionExpiresAt <= Date.now()) return yield* unavailable();
    return { keys: yield* e.Effect.fromOption(validateOrganizationKeys(keys), unavailable), unconfirmed };
  }

  private *selected(input: Selection) {
    if (!Number.isSafeInteger(input.session.generation) || !(yield* input.isCurrent())) return yield* unavailable();
    const { destinations, sessionExpiresAt } = yield* this.issuer.directory(input);
    const deployment = destinations.get(input.organization);
    if (!deployment) return yield* unavailable();
    const access = yield* this.issuer.open({ ...input, deployment, sessionExpiresAt });
    if (access.member.organizationId !== input.organizationId) return yield* unavailable();
    return access;
  }

  *currentMember(input: Selection): ReturnType<OrganizationSsh["currentMember"]> {
    const { member, confirm } = yield* this.selected(input);
    return {
      organization: member.organization, organizationId: member.organizationId, accountId: member.account,
      ...(member.role === "owner" ? { owner: { expiresAt: member.expiresAt, confirm } } : {}),
    };
  }

  private *owner(input: File | Host) {
    const { target, organizationId } = input;
    if (target.organizationId !== organizationId) return yield* unavailable();
    const access = yield* this.selected({ ...input, organization: target.organization });
    const { account: accountId, role, expiresAt, deployment } = access.member;
    if (accountId !== target.accountId || role !== "owner") return yield* unavailable();
    const key = yield* e.Effect.fromOption(yield* this.readKey(access), unavailable);
    const grant = { target, organizationId, accountId, expiresAt, publicKey: key.publicKey };
    const result = target._tag === "Ssh" ? { ...grant, hostKey: yield* pinnedHostKey(target) } : grant;
    if (!(yield* input.isCurrent()) || expiresAt <= Date.now()) return yield* unavailable();
    this.issued.set(result, { generation: input.session.generation, deployment, confirm: access.confirm });
    return result;
  }

  *host(input: Host): ReturnType<NonNullable<OrganizationSsh["host"]>> {
    const { target } = input;
    if (!validHost(target) || target.user.toLowerCase() === "git" || /^(?:ssh\.)?github\.com\.?$/i.test(target.host)) {
      return yield* unavailable();
    }
    return yield* this.owner(input);
  }

  *file(input: File): ReturnType<NonNullable<OrganizationSsh["file"]>> {
    if (!validFile(input.target)) return yield* unavailable();
    return yield* this.owner(input);
  }

  // No repository capability until the organization can prove the actual command or Git digest.
  // Neither a setup observation nor a readable repository authorizes use of the organization's key.
  *sign(input: Sign): EffectGen<{ readonly signature: ArrayBuffer }, JiveServerError> {
    const { session, isCurrent, request, expected, sessionBinding } = input;
    const binding = this.issued.get(expected);
    this.issued.delete(expected);
    const { target, organizationId, accountId, expiresAt } = expected;
    if (!binding || binding.generation !== session.generation || expiresAt <= Date.now() ||
        request.publicKey !== expected.publicKey || target.accountId !== accountId || target.organizationId !== organizationId ||
        !(yield* isCurrent())) return yield* unavailable();

    const { keyBlob } = yield* e.Effect.fromOption(organizationIdentity(expected.publicKey), unavailable);
    const data = request.data.slice(0);
    let use: Sign["request"]["use"];
    if (target._tag === "SignFile") {
      if (!validFile(target) || e.Option.isSome(sessionBinding) || request.use.operation !== "file" ||
          request.use.namespace !== target.namespace || !sameBytes(new Uint8Array(data), signedFile(target))) return yield* unavailable();
      use = { operation: "file", namespace: target.namespace };
    } else if (target._tag === "Ssh") {
      if (!expected.hostKey || e.Option.isNone(sessionBinding) || request.use.operation !== "ssh" ||
          request.use.user !== target.user || !sameBytes(expected.hostKey, yield* pinnedHostKey(target))) return yield* unavailable();
      const sessionId = yield* e.Effect.fromOption(verifiedSession({
        hostKey: expected.hostKey, message: sessionBinding.value,
      }), unavailable);
      if (!validAuthentication({
        data: new Uint8Array(data), sessionId, user: target.user, keyBlob, hostKey: expected.hostKey,
      })) return yield* unavailable();
      use = { operation: "ssh", user: target.user };
    } else return yield* unavailable();

    const access = yield* this.selected({ session, isCurrent, organization: target.organization, organizationId });
    if (access.member.account !== accountId || access.member.role !== "owner" ||
        access.member.deployment !== binding.deployment || expiresAt <= Date.now()) return yield* unavailable();
    yield* binding.confirm();
    const result = yield* access.action({
      fn: sign, args: { publicKey: expected.publicKey, data, use }, schema: SignatureValue,
    });
    yield* binding.confirm();
    if (!verifiedSignature({ keyBlob, data, signature: result.signature }) ||
        !(yield* isCurrent()) || expiresAt <= Date.now()) return yield* unavailable();
    return result;
  }
}

/** Supply this layer to the socket's effect so its callbacks and the detached sign-in inherit it. */
export const OrganizationKeyDirectoryLayer = e.Layer.effect(modules.organizationKeyDirectory, e.Effect.gen(function* () {
  const { organizationSsh } = yield* modules.jiveServer;
  if (!(organizationSsh instanceof ManagedOrganizationSsh)) return yield* unavailable();
  return organizationSsh;
}));
