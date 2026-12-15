import { createHmac, randomBytes } from "node:crypto";
import { getFunctionName } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import {
  registeredRepositoryInventory, recheckRegisteredConnection, type ReadableRepositoryConnection, type RepositoryRead as ConnectorRead,
} from "@/modules/git/registered-repositories";
import { repositoryId } from "@/modules/organizations/resolve-repositories";
import { memberOrganizationNames } from "@/modules/organizations/repository";
import { RepositoryOwners, type RepositoryAnswer, type RepositoryRead } from "@/modules/organizations/repository-read";
import { JiveServerRefused, type JiveServerError, type Session } from "./interface";
import { OrganizationServers } from "./organization-repository";
import { registeredRepositoryOwners, type RepositoryFunction } from "./repository-contract";

export const RepositoryDirectory = e.Schema.Array(e.Schema.Struct({
  ...OrganizationServers.value.fields,
  ...RepositoryOwners.value.fields,
})).check(e.Schema.makeFilter((entries) => memberOrganizationNames(entries).length === entries.length));
type Directory = typeof RepositoryDirectory.Type;

export interface MemberRepositoryRead {
  readonly session: Session;
  readonly read: RepositoryRead;
  isCurrent(): EffectGen<boolean>;
}

const hasGeneration = e.Schema.is(e.Schema.Struct({ generation: e.Schema.Int }));
type Source = Parameters<typeof registeredRepositoryInventory>[0];
interface InventoryRequest extends MemberRepositoryRead {
  readDirectory(): EffectGen<Directory, JiveServerError>;
  open(input: { readonly name: string; readonly directory: Directory }): EffectGen<Source["read"], JiveServerError>;
  readonly registeredRepositoryOwners: Source["registeredRepositoryOwners"];
}

const unavailable = () => new JiveServerRefused({
  call: getFunctionName(registeredRepositoryOwners),
  reason: "Jive could not confirm the repository selection for this sign-in.",
});

/** One daemon instance. A restart discards the key and invalidates outstanding observations. */
export class ManagedRepositoryInventory {
  private readonly key = randomBytes(32);

  *read(input: InventoryRequest): EffectGen<RepositoryAnswer, JiveServerError> {
    const { session, read } = input;
    // Session.current includes the local generation. A server-issued session by itself has no such binding.
    if (!hasGeneration(session)) return yield* unavailable();
    const requested = new Set((read._tag === "Inventory" ? read.repositories : [read.candidate.repository]).map(repositoryId));
    const registrations = (entries: Directory) => {
      const matches = new Map<string, { server: Directory[number]["convexServer"]; repositories: Set<string> }>();
      for (const { name, convexServer, codeRepositories } of entries) {
        const repositories = new Set(codeRepositories.map(repositoryId).filter((id) => requested.has(id)));
        if (repositories.size > 0) matches.set(name, { server: convexServer, repositories });
      }
      return matches;
    };
    const directory = yield* input.readDirectory();
    const initial = registrations(directory);
    // A mounted ID can recur on another deployment. Bind the entire observation without retaining credentials
    // or exposing a destination. This comparison never substitutes for a fresh connector and ownership read.
    const identify = (candidate: ReadableRepositoryConnection) => createHmac("sha256", this.key)
      .update(JSON.stringify({
        generation: session.generation, session: session.sessionToken,
        organization: candidate.organization, deployment: initial.get(candidate.organization)?.server?.url,
        repository: repositoryId(candidate.repository), immutableId: candidate.immutableId,
        ownerImmutableId: candidate.ownerImmutableId, connection: candidate.connectionId, label: candidate.label,
      })).digest("hex");
    if (read._tag === "Recheck" && read.candidate.observationId !== identify(read.candidate)) return yield* unavailable();

    const readers = new Map<string, Source["read"]>();
    const current = function* (): EffectGen<void, JiveServerRefused> {
      if (!(yield* input.isCurrent())) return yield* unavailable();
    };
    // Member tokens aren't bound to a deployment. The directory can still change between a check and
    // sending the bearer or returning the result. A replacement at the same URL is indistinguishable.
    const confirmDirectory = function* (): EffectGen<void, JiveServerError> {
      yield* current();
      const latest = yield* input.readDirectory();
      if (!e.Equal.equals(initial, registrations(latest))) return yield* unavailable();
      yield* current();
    };
    const source: Omit<Source, "repositories"> = {
      directory,
      *read<F extends RepositoryFunction, A>(request: ConnectorRead<F, A>): EffectGen<A, JiveServerError> {
        let reader = readers.get(request.organization);
        if (!reader) {
          yield* current();
          reader = yield* input.open({ name: request.organization, directory });
          readers.set(request.organization, reader);
        }
        yield* confirmDirectory();
        return yield* reader(request);
      },
      *registeredRepositoryOwners(observations) {
        yield* current();
        const owners = yield* input.registeredRepositoryOwners(observations);
        yield* confirmDirectory();
        return owners;
      },
    };
    if (read._tag === "Recheck") {
      const match = yield* recheckRegisteredConnection({ ...source, candidate: read.candidate });
      return { _tag: "Recheck", observationId: identify(match) };
    }
    const { owners, connections } = yield* registeredRepositoryInventory({ ...source, repositories: read.repositories });
    return { _tag: "Inventory", owners, connections: connections.map((candidate) => ({
      ...candidate, observationId: identify(candidate),
    })) };
  }
}
