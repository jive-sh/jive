import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { createHash } from "node:crypto";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { CompletionIndex, type WorkflowSummaries } from "@/modules/jive-server/completion";
import type { JiveServerError, Session } from "@/modules/jive-server/interface";
import { OrganizationNames } from "@/modules/jive-server/memberships";
import type { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import type { ICompletionCache } from "./interface";
import type { CompletionRequest, CompletionSnapshot } from "./schema";

const interval = e.Duration.minutes(5);
const staleAfter = e.Duration.toMillis(e.Duration.minutes(15));
const deadline = e.Duration.seconds(8);
const emptyIndex: CompletionIndex = { format: 1, packages: [] };
const savedIndex = e.Schema.fromJsonString(CompletionIndex);
const decode = e.Schema.decodeUnknownOption(savedIndex);
const encode = e.Schema.encodeSync(savedIndex);

// Even in memory the cache has no authorization credential. The local session must still match at read time.
const ownerOf = (session: Session) => createHash("sha256").update(session.sessionToken).digest("hex");

interface Sample<A> {
  readonly value: A;
  readonly validUntil: number;
}

interface Directory {
  readonly owner: string;
  readonly names: Sample<ReadonlyArray<string>>;
  readonly connectors: Map<string, Sample<DiscoveredCatalog>>;
  readonly workflows: Map<string, Sample<WorkflowSummaries>>;
}

const current = <A>(sample: Sample<A>, now: number) => sample.validUntil > now && sample.validUntil <= now + staleAfter;

export class CompletionCacheImpl
  extends implementing(modules.completionCache).uses(modules.session, modules.jiveServer, OSPlatform, e.FileSystem.FileSystem)
  implements ICompletionCache
{
  private readonly index = e.Ref.makeUnsafe(emptyIndex);
  private readonly directory = e.Ref.makeUnsafe(e.Option.none<Directory>());
  private readonly changed = e.Latch.makeUnsafe();

  *publicIndex(): EffectGen<CompletionIndex> {
    return yield* e.Ref.get(this.index);
  }

  *snapshot(input: CompletionRequest): EffectGen<CompletionSnapshot> {
    const index = yield* this.publicIndex();
    const publicOnly: CompletionSnapshot = { index, organizations: [] };
    const maybeUser = yield* this.dependencies.session.currentUser();
    const now = yield* e.Clock.currentTimeMillis;
    const maybeDirectory = yield* e.Ref.get(this.directory);
    if (e.Option.isNone(maybeUser) || maybeUser.value.expiresAt <= now || e.Option.isNone(maybeDirectory)) return publicOnly;
    const { owner, names, connectors, workflows } = maybeDirectory.value;
    if (owner !== ownerOf(maybeUser.value) || !current(names, now)) return publicOnly;
    const organizations = names.value;
    const maybeOrganization = e.Option.fromUndefinedOr(input.organization);
    if (e.Option.isNone(maybeOrganization) || !organizations.includes(maybeOrganization.value)) return { index, organizations };
    const maybeCatalog = e.Option.fromUndefinedOr(connectors.get(maybeOrganization.value));
    const maybeWorkflows = e.Option.fromUndefinedOr(workflows.get(maybeOrganization.value));
    return {
      index,
      organizations,
      ...(e.Option.isSome(maybeCatalog) && current(maybeCatalog.value, now) ? { catalog: maybeCatalog.value.value } : {}),
      ...(e.Option.isSome(maybeWorkflows) && current(maybeWorkflows.value, now) ? { workflows: maybeWorkflows.value.value } : {}),
    };
  }

  *sessionChanged(): EffectGen<void> {
    yield* e.Ref.set(this.directory, e.Option.none());
    yield* this.changed.open;
  }

  *watch(): EffectGen<never> {
    // Independent loops: a slow organization never holds up the public index, or vice versa.
    return yield* e.pipe(
      e.Effect.all([e.Effect.gen(() => this.watchPublic()), e.Effect.gen(() => this.watchOrganizations())], { concurrency: "unbounded" }),
      e.Effect.andThen(e.Effect.never),
    );
  }

  private *watchPublic(): EffectGen<never> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const paths = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    const file = paths.completionIndexFile;
    const maybeSaved = yield* e.Effect.option(fs.readFileString(file));
    let maybePersisted = e.Option.flatMap(maybeSaved, decode);
    yield* e.Ref.set(
      this.index,
      e.Option.getOrElse(maybePersisted, () => emptyIndex),
    );

    while (true) {
      yield* e.pipe(
        e.Effect.gen({ self: this }, function* () {
          const next = yield* e.Effect.timeout(
            e.Effect.gen(() => this.dependencies.jiveServer.completionIndex()),
            deadline,
          );
          yield* e.Ref.set(this.index, next);
          if (e.Option.contains(maybePersisted, next)) return;
          yield* fs.makeDirectory(paths.jiveHome, { recursive: true, mode: 0o700 });
          const temp = yield* fs.makeTempFileScoped({ directory: paths.jiveHome, prefix: "completion-" });
          yield* fs.writeFileString(temp, encode(next));
          yield* fs.rename(temp, file);
          maybePersisted = e.Option.some(next);
        }),
        e.Effect.scoped,
        e.Effect.catchCause(() => e.Effect.logWarning("The package completion index could not be refreshed or saved. Jive will retry in five minutes.")),
      );
      yield* e.Effect.sleep(interval);
    }
  }

  private *watchOrganizations(): EffectGen<never> {
    while (true) {
      yield* this.changed.close;
      yield* e.pipe(
        e.Effect.raceFirst(
          e.Effect.gen(() => this.refreshOrganizations()),
          this.changed.await,
        ),
        e.Effect.catchCause(() => e.Effect.logWarning("Could not refresh organization completions. Jive will retry in five minutes.")),
      );
      yield* e.Effect.timeoutOption(this.changed.await, interval);
    }
  }

  private *refreshOrganizations(): EffectGen<void> {
    const { session, jiveServer } = this.dependencies;
    const maybeUser = yield* session.currentUser();
    const now = yield* e.Clock.currentTimeMillis;
    if (e.Option.isNone(maybeUser) || maybeUser.value.expiresAt <= now) return yield* e.Ref.set(this.directory, e.Option.none());
    const user = maybeUser.value;
    const owner = ownerOf(user);
    const maybeCached = yield* e.Ref.get(this.directory);
    const maybePrevious = e.Option.filter(maybeCached, (directory) => directory.owner === owner && current(directory.names, now));
    yield* e.Ref.set(this.directory, maybePrevious);
    // A successful membership query confirms this session, without renewing it. A refusal invalidates every private row.
    const result = yield* e.Effect.result(
      e.Effect.timeout(
        e.Effect.gen(() => jiveServer.listOrganizations(user)),
        deadline,
      ),
    );
    if (e.Result.isFailure(result)) {
      if (result.failure._tag === "JiveServerRefused") yield* e.Ref.set(this.directory, e.Option.none());
      return;
    }
    if (!e.Schema.is(OrganizationNames)(result.success)) return yield* e.Ref.set(this.directory, e.Option.none());
    if (!e.Option.exists(yield* session.currentUser(), (active) => ownerOf(active) === owner)) return yield* e.Ref.set(this.directory, e.Option.none());

    // Drop removed memberships before asking any org server. Failed reads retain only unexpired samples for this user.
    const names = [...new Set(result.success)].sort();
    const directory: Directory = {
      owner,
      names: { value: names, validUntil: now + staleAfter },
      connectors: new Map(),
      workflows: new Map(),
    };
    if (e.Option.isSome(maybePrevious)) {
      for (const name of names) {
        const maybeCatalog = e.Option.fromUndefinedOr(maybePrevious.value.connectors.get(name));
        if (e.Option.isSome(maybeCatalog) && current(maybeCatalog.value, now)) directory.connectors.set(name, maybeCatalog.value);
        const maybeWorkflows = e.Option.fromUndefinedOr(maybePrevious.value.workflows.get(name));
        if (e.Option.isSome(maybeWorkflows) && current(maybeWorkflows.value, now)) directory.workflows.set(name, maybeWorkflows.value);
      }
    }
    yield* e.Ref.set(this.directory, e.Option.some(directory));
    yield* e.Effect.forEach(
      names,
      (organization) => {
        const request = { session: user, organization };
        return e.Effect.all(
          [
            e.Effect.gen(() =>
              this.refreshRow(directory.connectors, organization, function* () {
                const answer = yield* jiveServer.discoverOrganizationConnectors(request);
                return answer.status === "discovered" && answer.organization === organization ? e.Option.some(answer) : e.Option.none<DiscoveredCatalog>();
              }),
            ),
            e.Effect.gen(() =>
              this.refreshRow(directory.workflows, organization, function* () {
                return e.Option.some(yield* jiveServer.listOrganizationWorkflows(request));
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
      },
      { concurrency: 4, discard: true },
    );
  }

  /** Each successful row gets its own expiry. A transport failure cannot prolong it, and a refusal always removes it. */
  private *refreshRow<A>(rows: Map<string, Sample<A>>, name: string, fetch: () => EffectGen<e.Option.Option<A>, JiveServerError>): EffectGen<void> {
    const result = yield* e.Effect.result(e.Effect.timeout(e.Effect.gen(fetch), deadline));
    if (e.Result.isFailure(result)) {
      if (result.failure._tag === "JiveServerRefused") rows.delete(name);
      return;
    }
    if (e.Option.isNone(result.success)) rows.delete(name);
    else rows.set(name, { value: result.success.value, validUntil: (yield* e.Clock.currentTimeMillis) + staleAfter });
  }
}
