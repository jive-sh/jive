import { createHmac, randomBytes } from "node:crypto";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { checkoutHost } from "@/modules/git/organization-provider-contract";
import { RepositoryIdentities } from "@/modules/organizations/resolve-repositories";
import type { PublishedSession } from "@/modules/session/interface";
import {
  canonicalId, decodeAccess, decodeCheckoutTree, decodeIdentity, decodeRepositories, setup, type GitSetupSelection,
} from "./declared-git-contract";
import type { DeclaredConnection, DeclaredGitAnswer, DeclaredGitRead } from "./declared-git-protocol";
import { JiveServerRefused, type JiveServerError } from "./interface";
import { OrganizationSshIssuer, type SshCall } from "./organization-ssh-membership";

export interface DeclaredGitRequest {
  readonly read: DeclaredGitRead;
  readonly session: PublishedSession;
  isCurrent(): EffectGen<boolean>;
}

type Access = ReturnType<OrganizationSshIssuer["open"]> extends Generator<infer _Y, infer A, infer _N> ? A : never;
interface Opening {
  readonly fingerprint: string;
  readonly expiresAt: number;
  readonly checks: ReadonlyArray<Access["verifyIssuance"]>;
}

type Selected = Extract<DeclaredGitRead, { observationId: string }>;
type Rows = Extract<DeclaredGitAnswer, { _tag: "Matches" }>["rows"];
const refused = () => new JiveServerRefused({
  call: "Git setup", reason: "Jive could not confirm the declared Git repository for this sign-in.",
});

/** A bearer never outlives a single daemon request. No credential or upstream diagnostic enters the projection. */
class MemberRepositories {
  private deadline: number;

  constructor(private readonly access: Access) {
    this.deadline = access.member.expiresAt;
  }

  get member() { return this.access.member; }
  get verifyIssuance() { return this.access.verifyIssuance; }
  get current() { return this.deadline > Date.now(); }

  *confirm() {
    yield* this.access.confirm();
    if (!this.current) return yield* refused();
  }

  private *validate(row: {
    readonly organization: string; readonly organizationId: string; readonly accountId: string; readonly expiresAt: number;
  }) {
    const { organization, organizationId, account, expiresAt } = this.member;
    if (row.organization !== organization || row.organizationId !== organizationId || row.accountId !== account ||
        row.expiresAt > expiresAt || row.expiresAt <= Date.now()) return yield* refused();
    this.deadline = Math.min(this.deadline, row.expiresAt);
  }

  *list() {
    yield* this.confirm();
    const row = yield* e.Effect.fromOption(decodeRepositories(yield* this.access.action({
      fn: setup.repositories, args: {}, schema: e.Schema.Unknown,
    })), refused);
    yield* this.validate(row);
    return row.repositories;
  }

  *selected(input: { readonly read: Selected; readonly selection: GitSetupSelection }): EffectGen<DeclaredGitAnswer, JiveServerError> {
    const { read, selection } = input;
    const { binding, id, observationId } = read;
    const observed = { binding, id, observationId };
    const exact = (row: GitSetupSelection) =>
      row.connectionId === selection.connectionId && e.Equal.equals(row.repository, selection.repository);
    yield* this.confirm();
    if (read._tag === "Tree") {
      const args = read.commit === undefined ? selection : { ...selection, commit: read.commit };
      const row = yield* e.Effect.fromOption(decodeCheckoutTree(yield* this.access.action({
        fn: setup.tree, args, schema: e.Schema.Unknown,
      })), refused);
      yield* this.validate(row);
      if (!exact(row) || (read.commit !== undefined && row.commit !== read.commit)) return yield* refused();
      return { _tag: "Tree", ...observed, commit: row.commit, gitlinks: row.gitlinks.map(({ id, commit }) => ({ id, commit })) };
    }
    const author = yield* e.Effect.fromOption(decodeIdentity(yield* this.access.action({
      fn: setup.identity, args: selection, schema: e.Schema.Unknown,
    })), refused);
    yield* this.validate(author);
    if (!exact(author)) return yield* refused();
    const { gitIdentity } = author;
    if (read._tag === "Identity") return { _tag: "Identity", ...observed, gitIdentity };
    const checked = yield* e.Effect.fromOption(decodeAccess(yield* this.access.action({
      fn: setup.access, args: selection, schema: e.Schema.Unknown,
    })), refused);
    yield* this.validate(checked);
    if (!exact(checked)) return yield* refused();
    return { _tag: "Recheck", ...observed, gitIdentity, status: "readOnly" };
  }
}

/** Per-daemon MACs identify observations, never grants. All destinations come from the current issuer directory. */
export class DeclaredGitInventory {
  private readonly issuer: OrganizationSshIssuer;
  private readonly key = randomBytes(32);
  private readonly openings = new Map<string, Opening>();

  constructor(call: SshCall) {
    this.issuer = new OrganizationSshIssuer(call);
  }

  private identify(value: object) {
    return createHmac("sha256", this.key).update(JSON.stringify(value)).digest("hex");
  }

  private *matches(input: {
    readonly members: ReadonlyArray<MemberRepositories>; readonly binding: string; readonly ids: ReadonlyArray<string>;
  }): EffectGen<Rows, JiveServerError> {
    const { members, binding, ids } = input;
    const rows = new Map(ids.map(id => [id, new Array<DeclaredConnection>()]));
    if (rows.size !== ids.length || !ids.every(canonicalId)) return yield* refused();
    const identities = new RepositoryIdentities();
    for (const source of members) {
      const { organization, organizationId } = source.member;
      const seen = new Set<string>();
      for (const { host, id, immutableId, ownerImmutableId, connections } of yield* source.list()) {
        if (host !== checkoutHost) continue;
        const parsed = gitHost.resourceTypes.repository.id.parse(id);
        if (!parsed || seen.has(id) || !identities.accept({
          repository: { owner: parsed.parts["organization"]!, name: parsed.parts["name"]! }, immutableId, ownerImmutableId,
        })) return yield* refused();
        seen.add(id);
        const selected = rows.get(id);
        if (!selected) continue;
        for (const connectionId of connections) {
          const connection = { organization, organizationId, connectionId, immutableId, ownerImmutableId };
          selected.push({ ...connection, observationId: this.identify({ binding, host, id, ...connection }) });
        }
      }
    }
    return ids.map(id => ({ id, complete: true as const, connections: rows.get(id)! }));
  }

  private *project(input: {
    readonly read: DeclaredGitRead; readonly binding: string; readonly members: ReadonlyArray<MemberRepositories>;
  }): EffectGen<DeclaredGitAnswer, JiveServerError> {
    const { read, binding, members } = input;
    if (read._tag === "Open") {
      const memberNames = members.map(({ member }) => member.organization);
      if (!e.Array.isArrayNonEmpty(memberNames)) return { _tag: "Empty", binding };
      return { _tag: "Open", binding, accountId: members[0]!.member.account, memberNames };
    }
    if (read.binding !== binding || !members.length) return yield* refused();
    if (read._tag === "Current") return { _tag: "Current", binding };
    const ids = read._tag === "Matches" ? read.ids : [read.id];
    const rows = yield* this.matches({ members, binding, ids });
    if (read._tag === "Matches") {
      // A second tenant may have stalled while an earlier grant or declaration changed.
      if (members.length > 1 && !e.Equal.equals(rows, yield* this.matches({ members, binding, ids }))) return yield* refused();
      return { _tag: "Matches", binding, rows };
    }
    const matched = rows[0]!.connections.filter(row => row.observationId === read.observationId);
    if (matched.length !== 1) return yield* refused();
    const { organizationId, connectionId, immutableId, ownerImmutableId } = matched[0]!;
    const source = members.find(entry => entry.member.organizationId === organizationId);
    if (!source) return yield* refused();
    const repository = { host: checkoutHost, id: read.id, immutableId, ownerImmutableId };
    return yield* source.selected({ read, selection: { connectionId, repository } });
  }

  *read(input: DeclaredGitRequest): EffectGen<DeclaredGitAnswer, JiveServerError> {
    const { session, read } = input;
    if (!Number.isSafeInteger(session.generation) || !session.sessionToken || !(yield* input.isCurrent())) return yield* refused();
    const binding = read._tag === "Open" ? randomBytes(32).toString("hex") : read.binding;
    for (const [id, original] of this.openings) {
      if (original.expiresAt <= Date.now()) this.openings.delete(id);
    }
    const original = this.openings.get(binding);
    if (read._tag !== "Open" && !original) return yield* refused();
    const { destinations, sessionExpiresAt } = yield* this.issuer.directory(input);
    const members: MemberRepositories[] = [];
    const ids = new Set<string>();
    const accounts = new Set<string>();
    const legacy = new Set<string>();
    for (const organization of [...destinations.keys()].sort()) {
      const deployment = destinations.get(organization)!;
      const { account, maybeAccess } = yield* this.issuer.membership({ ...input, deployment, organization, sessionExpiresAt });
      accounts.add(account);
      if (accounts.size !== 1) return yield* refused();
      if (e.Option.isNone(maybeAccess)) {
        legacy.add(organization);
        continue;
      }
      const access = maybeAccess.value;
      const { organizationId } = access.member;
      if (ids.has(organizationId)) return yield* refused();
      ids.add(organizationId);
      members.push(new MemberRepositories(access));
    }
    // Issuance expiry changes on refresh. The person, login generation, role, tenant ID and destination must not.
    const fingerprint = this.identify({
      generation: session.generation, session: session.sessionToken,
      directory: members.map(({ member: { expiresAt: _expiry, ...identity } }) => identity),
    });
    if (original) {
      if (original.fingerprint !== fingerprint) return yield* refused();
      // A removal and rejoin can leave the same name, account and role on a different membership row.
      for (const check of original.checks) yield* check(input);
    }
    const answer = yield* this.project({ read, members, binding });
    const latest = yield* this.issuer.directory(input);
    if (!e.Equal.equals(destinations, latest.destinations)) return yield* refused();
    // Legacy access can't supply a readable declaration. An upgrade during the read could add a choice.
    for (const organization of legacy) {
      const { account, maybeAccess } = yield* this.issuer.membership({
        ...input, organization, deployment: destinations.get(organization)!, sessionExpiresAt: latest.sessionExpiresAt,
      });
      if (!accounts.has(account) || e.Option.isSome(maybeAccess)) return yield* refused();
    }
    for (const source of members) yield* source.confirm();
    if (original) {
      for (const check of original.checks) yield* check(input);
      if (original.expiresAt <= Date.now() || this.openings.get(binding) !== original) return yield* refused();
    }
    if (!(yield* input.isCurrent()) || sessionExpiresAt <= Date.now() || latest.sessionExpiresAt <= Date.now() ||
        members.some(source => !source.current)) return yield* refused();
    if (answer._tag === "Open") {
      // As with operator selections, bound abandoned prompts and retain no JWT or personal session.
      if (this.openings.size >= 1024) {
        const oldest = this.openings.keys().next();
        if (!oldest.done) this.openings.delete(oldest.value);
      }
      this.openings.set(binding, {
        fingerprint, expiresAt: Math.min(...members.map(source => source.member.expiresAt)),
        checks: members.map(source => source.verifyIssuance),
      });
    }
    return answer;
  }
}
