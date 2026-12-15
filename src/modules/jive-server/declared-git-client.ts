import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { BadPreconditionsError } from "@/errors";
import type { MemberOrganizations } from "@/modules/organizations/repository";
import { installedCommandPath, SSH_COMMAND_NAME } from "@/constants";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { GITHUB_SSH } from "@/modules/git/github-remote";
import { gitConflict } from "@/modules/git/organization-config";
import { OrganizationGitProvider, type OrganizationGit } from "@/modules/git/organization-provider";
import { checkoutHost, type GitSetupMatch, type GitTarget, type IOrganizationGitSession } from "@/modules/git/organization-provider-contract";
import type { DeclaredGitAnswer } from "./declared-git-protocol";

type Open = Extract<DeclaredGitAnswer, { _tag: "Open" }>;
type Client = Pick<IDaemonClient, "readDeclaredGit">;
const refused = () => e.Effect.fail("refused" as const);

/** Open once per command, after local inventory. No independent membership read can race the sign-in binding. */
export class DeclaredGit {
  readonly _tag = "Organization";
  readonly sshProgram: string;

  constructor(executable: string) {
    this.sshProgram = installedCommandPath(executable, SSH_COMMAND_NAME);
  }

  *open(client: Client): EffectGen<e.Option.Option<{
    readonly provider: OrganizationGit; readonly directory: MemberOrganizations;
  }>, BadPreconditionsError> {
    const result = yield* e.Effect.result(e.Effect.gen(() => client.readDeclaredGit({ _tag: "Open" })));
    if (e.Result.isSuccess(result) && result.success._tag === "Empty") return e.Option.none();
    if (e.Result.isFailure(result) || result.success._tag !== "Open") {
      return yield* gitConflict("Jive could not confirm your sign-in and organization memberships");
    }
    const session = new DaemonGitSession({ client, opened: result.success });
    return e.Option.some({
      provider: new OrganizationGitProvider({ session, sshProgram: this.sshProgram }),
      directory: result.success.memberNames.map(name => ({ name, codeRepositories: [] })),
    });
  }
}

/** The daemon resolves opaque observations again on every read. This map only rejects substituted CLI arguments. */
export class DaemonGitSession implements IOrganizationGitSession {
  readonly accountId: string;
  private readonly matches = new Map<string, GitSetupMatch>();
  private readonly binding: string;
  private readonly names: readonly string[];
  private readonly client: Client;

  constructor({ client, opened }: { readonly client: Client; readonly opened: Open }) {
    this.client = client;
    this.binding = opened.binding;
    this.accountId = opened.accountId;
    this.names = [...opened.memberNames];
  }

  *isCurrent({ accountId, memberNames }: Parameters<IOrganizationGitSession["isCurrent"]>[0]) {
    if (this.accountId !== accountId || !e.Equal.equals(this.names, memberNames)) return false;
    const result = yield* e.Effect.result(e.Effect.gen(() =>
      this.client.readDeclaredGit({ _tag: "Current", binding: this.binding })));
    return e.Result.isSuccess(result) && result.success._tag === "Current" && result.success.binding === this.binding;
  }

  *gitSetupMatches(targets: ReadonlyArray<GitTarget>): ReturnType<IOrganizationGitSession["gitSetupMatches"]> {
    const ids = targets.map(target => target.id);
    if (!e.Array.isArrayNonEmpty(ids) || targets.some(target => target.host !== checkoutHost)) return yield* refused();
    const answer = yield* this.client.readDeclaredGit({ _tag: "Matches", binding: this.binding, ids });
    if (answer._tag !== "Matches" || answer.binding !== this.binding ||
        !e.Equal.equals(answer.rows.map(row => row.id), ids)) return yield* refused();
    return answer.rows.map(({ id, complete, connections }) => {
      const target = { host: checkoutHost, id };
      const accountId = this.accountId;
      if (!connections.length) return { ...target, complete, status: "noMatch", accountId };
      const matches = connections.map(connection => {
        const match = { ...target, accountId, ...connection, url: GITHUB_SSH + id + ".git" };
        this.matches.set(match.observationId, { ...match });
        return match;
      });
      return { ...target, complete, status: "matched", matches };
    });
  }

  private *selection(match: GitSetupMatch) {
    if (!e.Equal.equals(this.matches.get(match.observationId), match)) return yield* refused();
    return { binding: this.binding, id: match.id, observationId: match.observationId };
  }

  *commitIdentity({ match, id, pin }: Parameters<IOrganizationGitSession["commitIdentity"]>[0]) {
    if (id !== match.id || pin.repositoryImmutableId !== match.immutableId || pin.ownerImmutableId !== match.ownerImmutableId) {
      return yield* refused();
    }
    const answer = yield* this.client.readDeclaredGit({ _tag: "Identity", ...(yield* this.selection(match)) });
    if (answer._tag !== "Identity") return yield* refused();
    return { status: "found", gitIdentity: answer.gitIdentity };
  }

  *checkoutTree({ match, maybeCommit }: Parameters<IOrganizationGitSession["checkoutTree"]>[0]) {
    const answer = yield* this.client.readDeclaredGit({
      _tag: "Tree", ...(yield* this.selection(match)),
      ...(e.Option.isSome(maybeCommit) ? { commit: maybeCommit.value } : {}),
    });
    if (answer._tag !== "Tree") return yield* refused();
    return {
      status: "complete", match, commit: answer.commit,
      gitlinks: answer.gitlinks.map(link => ({ ...link, host: checkoutHost })),
    };
  }

  *recheckGitSetupMatch(match: GitSetupMatch) {
    const answer = yield* this.client.readDeclaredGit({ _tag: "Recheck", ...(yield* this.selection(match)) });
    // gitSetup:access can attest read access only. No operation grant exists in this contract.
    if (answer._tag !== "Recheck" || answer.status !== "readOnly") return yield* refused();
    return yield* e.Effect.fail("readOnly" as const);
  }
}
