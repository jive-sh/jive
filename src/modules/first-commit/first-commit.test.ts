import { expect, test } from "bun:test";
import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { FirstCommitPlan, FirstCommitRequest } from "@/modules/git/first-commit";
import { GitImpl } from "@/modules/git/impl";
import { LoadOutcome } from "@/modules/git/interface";
import { InitialRepositoryImpl } from "@/modules/initial-repository/impl";
import type { Committed, InitialRepositoryAnswer, Preparation } from "@/modules/initial-repository/interface";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { OrgConnectorFailed } from "@/modules/org-connectors/interface";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { SessionImpl } from "@/modules/session/impl";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { FirstCommitImpl } from "./impl";
import type { FirstCommitOutcome, FirstCommitSelection } from "./interface";

const repo = new RepoIdentifier("Acme", "Studio");
const selection: FirstCommitSelection = { repo, packageName: "@dance/client", branch: "release", visibility: "private" };
const user = { sessionToken: "fake-person", expiresAt: 12345 };
const organization = "dance-studio";
const organizationUuid = "00000000-0000-4000-8000-000000000001";
const request: FirstCommitRequest = {
  organization,
  organizationUuid,
  owner: repo.org,
  repository: repo.repo,
  packageName: selection.packageName,
  branch: selection.branch,
  visibility: selection.visibility,
};
const creation = { packageName: selection.packageName, identity: "original directory" };
const target = {
  owner: repo.org,
  repository: repo.repo,
  organization,
  organizationUuid,
  branch: selection.branch,
  visibility: selection.visibility,
  ownerId: "426",
  repositoryId: "125",
};
const commit = "a".repeat(40);
const other = "b".repeat(40);
const pinned: FirstCommitPlan = { target, creation, maybeSignedRoot: e.Option.none() };
const signed: FirstCommitPlan = { ...pinned, maybeSignedRoot: e.Option.some(commit) };
const fresh: typeof Preparation.Type = { _tag: "New", repo, organization, organizationUuid, defaultBranch: selection.branch, visibility: selection.visibility };
const retry: typeof Preparation.Type = { ...fresh, _tag: "Pinned", immutableId: target.repositoryId, ownerImmutableId: target.ownerId };
const committed: typeof Committed.Type = { ...retry, _tag: "Committed", commit };
const repository = {
  immutableId: target.repositoryId,
  ownerImmutableId: target.ownerId,
  id: "acme/studio",
  organization: repo.org,
  name: repo.repo,
  url: "https://github.com/Acme/Studio",
  visibility: selection.visibility,
  defaultBranch: selection.branch,
};
const waiting: Extract<InitialRepositoryAnswer, { status: "awaitingInitialCommit" }> = {
  status: "awaitingInitialCommit",
  repository: { ...repository, initialDefaultBranch: "main" },
};
const incomplete: Extract<InitialRepositoryAnswer, { status: "incompleteProtection" }> = {
  status: "incompleteProtection",
  repository: waiting.repository,
  protected: true,
  requireSignedCommits: false,
  reason: "Signing is not required yet",
};
const ready: Extract<InitialRepositoryAnswer, { status: "ready" }> = {
  status: "ready",
  resource: { ...repository, protected: true, requireSignedCommits: true },
  commit,
};
const gitIdentity = { name: "Sam", email: "sam@example.test" };
const key = { organization, publicKey: "fake public key", publicKeyFile: "/fake/public" };
const submodule = {
  packageName: selection.packageName,
  location: { absolutePath: "/work/packages/@dance/client", relativePath: "packages/@dance/client" },
  outcome: LoadOutcome.Adopted(),
};
const loaded = e.Result.succeed({ status: "loaded", submodule } satisfies FirstCommitOutcome);

type Pause = "preparation reply" | "pin" | "sign" | "adopt" | "push reply" | "completion reply" | "before push" | "none";

function fixture(pause: Pause = "none") {
  const events: string[] = [];
  const preparations: Array<typeof Preparation.Type> = [];
  const completions: Array<typeof Committed.Type> = [];
  const pushes: FirstCommitPlan[] = [];
  const state: {
    maybePlan: e.Option.Option<FirstCommitPlan>;
    prepare: Exclude<InitialRepositoryAnswer, { status: "missing" }>;
    complete: Exclude<InitialRepositoryAnswer, { status: "awaitingInitialCommit" | "inProgress" }>;
    afterSign: Exclude<InitialRepositoryAnswer, { status: "missing" }>;
    afterPin: (plan: FirstCommitPlan) => FirstCommitPlan;
    afterRead: (plan: FirstCommitPlan) => FirstCommitPlan;
    uuid: string;
    signedIn: boolean;
    changeAccountAfterSigning: boolean;
  } = {
    maybePlan: e.Option.none(),
    prepare: waiting,
    complete: ready,
    afterSign: waiting,
    afterPin: (plan) => plan,
    afterRead: (plan) => plan,
    uuid: organizationUuid,
    signedIn: true,
    changeAccountAfterSigning: false,
  };
  const stop = (at: Pause) => {
    if (pause !== at) return false;
    pause = "none";
    return true;
  };
  const layer = e.pipe(
    FirstCommitImpl.Layer,
    e.Layer.provide(
      SessionImpl.mockLayer({
        *currentUser() {
          return state.signedIn ? e.Option.some(user) : e.Option.none();
        },
      }),
    ),
    e.Layer.provide(
      DaemonClientImpl.mockLayer({
        *resolveGitHostOrganization(owner) {
          expect(owner).toBe(repo.org);
          return organization;
        },
      }),
    ),
    e.Layer.provide(
      JiveServerImpl.mockLayer({
        *listOrganizations(session) {
          expect(session).toEqual(user);
          return [organization];
        },
        *organizationIdentity(input) {
          expect(input).toEqual({ session: user, organization });
          return e.Option.some({ uuid: state.uuid, domain: `${state.uuid}.org.jive.sh` });
        },
      }),
    ),
    e.Layer.provide(
      ToolStateImpl.mockLayer({
        *assertInWorkspace() {
          return { workspaceRoot: "/work" };
        },
      }),
    ),
    e.Layer.provide(
      OrganizationKeyImpl.mockLayer({
        *ensureOrganization(name) {
          expect(name).toBe(organization);
          events.push("key");
          return key;
        },
      }),
    ),
    e.Layer.provide(
      InitialRepositoryImpl.mockLayer({
        *prepareInitialRepository(input, session) {
          expect(session).toEqual(user);
          events.push(input._tag);
          preparations.push(input);
          if (stop("preparation reply")) return yield* new OrgConnectorFailed({ reason: "Response lost", maybeFix: e.Option.none() });
          return state.prepare;
        },
        *completeInitialCommit(input, session) {
          expect(session).toEqual(user);
          events.push("complete");
          completions.push(input);
          if (stop("completion reply")) {
            return yield* new OrgConnectorFailed({ reason: "Response lost", maybeFix: e.Option.none() });
          }
          return state.complete;
        },
      }),
    ),
    e.Layer.provide(
      GitImpl.mockLayer({
        *firstCommitIntent(input) {
          events.push("intent");
          return { request: input, creation, maybePlan: state.maybePlan };
        },
        *pinFirstCommit({ intent, ownerId, repositoryId }) {
          events.push("pin");
          expect(intent).toEqual({ request, creation, maybePlan: state.maybePlan });
          expect({ ownerId, repositoryId }).toEqual({ ownerId: target.ownerId, repositoryId: target.repositoryId });
          const plan = e.Option.getOrElse(state.maybePlan, () => pinned);
          state.maybePlan = e.Option.some(plan);
          if (stop("pin")) return yield* e.Effect.interrupt;
          return state.afterPin(plan);
        },
        *localIdentity(directory) {
          expect(directory).toBe("/work");
          return e.Option.some(gitIdentity);
        },
        *signInitialCommit(plan, settings) {
          events.push("sign");
          expect(plan).toEqual(pinned);
          expect(state.maybePlan).toEqual(e.Option.some(plan));
          expect(settings).toEqual({ organizationKey: key, gitIdentity });
          state.maybePlan = e.Option.some(signed);
          state.prepare = state.afterSign;
          if (state.changeAccountAfterSigning) state.signedIn = false;
          if (stop("sign")) return yield* e.Effect.interrupt;
          return commit;
        },
        *firstCommitFor(input) {
          events.push("read");
          expect(input).toEqual(target);
          if (e.Option.isNone(state.maybePlan)) return yield* BadPreconditionsError.withoutFix("Missing saved plan");
          return state.afterRead(state.maybePlan.value);
        },
        *pushInitialCommit(plan) {
          events.push("push");
          pushes.push(plan);
          expect(plan).toEqual(signed);
          if (stop("before push")) return yield* BadPreconditionsError.withoutFix("Offline");
          state.prepare = ready;
          if (stop("push reply")) return yield* BadPreconditionsError.withoutFix("Response lost");
        },
        *loadAsSubmodule(input, name, maybeVerified) {
          events.push("adopt");
          expect(input).toEqual(repo);
          expect(name).toBe(organization);
          expect(maybeVerified).toEqual(e.Option.some({ target, verifiedRoot: commit, identity: creation.identity }));
          if (stop("adopt")) return yield* e.Effect.interrupt;
          return submodule;
        },
      }),
    ),
  );
  const attempt = (input: FirstCommitSelection = selection, identity = creation.identity) =>
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.firstCommit).loadCreatedPackage({ selection: input, identity });
      }),
      e.Effect.provide(layer),
      e.Effect.result,
    );
  const run = (input: FirstCommitSelection = selection) => e.Effect.runPromise(attempt(input));
  return { events, preparations, completions, pushes, state, attempt, run };
}

test("adopts only after the exact saved root is confirmed on the selected branch", async () => {
  const host = fixture();
  expect(await host.run()).toEqual(loaded);
  expect(host.events).toEqual(["intent", "New", "pin", "key", "sign", "read", "Pinned", "push", "complete", "read", "adopt"]);
  expect(host.preparations).toEqual([fresh, retry]);
  expect(host.pushes).toEqual([signed]);
  expect(host.completions).toEqual([committed]);
});

test("a lost first response cannot authorize a push or adoption by name", async () => {
  const host = fixture("preparation reply");
  expect(await host.run()).toEqual(e.Result.succeed({ status: "unconfirmedCreation" } satisfies FirstCommitOutcome));
  expect(host.events).toEqual(["intent", "New"]);
  expect(host.state.maybePlan).toEqual(e.Option.none());
  expect(host.pushes).toHaveLength(0);
});

test("replacing the creation during account resolution stops before preparation", async () => {
  const host = fixture();
  expect(e.Result.isFailure(await e.Effect.runPromise(host.attempt(selection, "superseded")))).toBe(true);
  expect(host.events).toEqual(["intent"]);
  expect(host.preparations).toEqual([]);
});

test("a protection failure pins both IDs before returning and resumes without creating again", async () => {
  const host = fixture();
  host.state.prepare = incomplete;
  expect(await host.run()).toEqual(e.Result.succeed(incomplete));
  expect(host.events).toEqual(["intent", "New", "pin"]);
  expect(host.state.maybePlan).toEqual(e.Option.some(pinned));
  host.state.prepare = waiting;
  expect(await host.run()).toEqual(loaded);
  expect(host.preparations).toEqual([fresh, retry, retry]);
});

test.each([{ pause: "push reply" }, { pause: "completion reply" }] satisfies Array<{ pause: Pause }>)(
  "lost $pause reconciles the saved commit without signing or pushing twice",
  async ({ pause }) => {
    const host = fixture(pause);
    expect(e.Result.isFailure(await host.run())).toBe(true);
    expect(host.events).not.toContain("adopt");
    expect(host.completions).toEqual(pause === "push reply" ? [] : [committed]);
    expect(await host.run()).toEqual(loaded);
    expect(host.preparations).toEqual([fresh, retry, committed]);
    expect(host.pushes).toEqual([signed]);
    expect(host.events.filter((event) => event === "sign")).toHaveLength(1);
    expect(host.events.slice(-4)).toEqual(["intent", "Committed", "read", "adopt"]);
  },
);

test.each([{ pause: "pin" }, { pause: "sign" }, { pause: "adopt" }] satisfies Array<{ pause: Pause }>)(
  "an interruption after $pause resumes at the last saved transition",
  async ({ pause }) => {
    const host = fixture(pause);
    expect(e.Exit.isFailure(await e.Effect.runPromiseExit(host.attempt()))).toBe(true);
    expect(host.state.maybePlan).toEqual(e.Option.some(pause === "pin" ? pinned : signed));
    const next = host.preparations.length;
    expect(await host.run()).toEqual(loaded);
    expect(e.Option.getOrThrow(e.Array.get(host.preparations, next))).toEqual(pause === "pin" ? retry : committed);
    expect(host.events.filter((event) => event === "sign")).toHaveLength(1);
    expect(host.pushes).toEqual([signed]);
    expect(host.completions).toEqual([committed]);
  },
);

test("a push that did not reach the host reuses the saved object only after another awaiting response", async () => {
  const host = fixture("before push");
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(await host.run()).toEqual(loaded);
  expect(host.pushes).toEqual([signed, signed]);
  expect(host.events.filter((event) => event === "sign")).toHaveLength(1);
  expect(host.preparations).toEqual([fresh, retry, committed]);
});

test("an unsolicited ready result before the first push cannot authorize adoption", async () => {
  const host = fixture();
  host.state.afterSign = ready;
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(host.events).not.toContain("adopt");
  expect(host.pushes).toHaveLength(0);
  expect(host.completions).toHaveLength(0);
});

test("no session, unsolicited readiness or a changed organization cannot authorize adoption", async () => {
  const host = fixture();
  host.state.signedIn = false;
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(host.events).toEqual([]);
  host.state.signedIn = true;
  host.state.prepare = ready;
  expect(e.Result.isFailure(await host.run())).toBe(true);
  host.state.maybePlan = e.Option.some(signed);
  host.state.uuid = "00000000-0000-4000-8000-000000000002";
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(host.events).toEqual(["intent", "New", "intent"]);
});

test("a session change during signing stops before another host operation", async () => {
  const host = fixture();
  host.state.changeAccountAfterSigning = true;
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(host.preparations).toEqual([fresh]);
  expect(host.pushes).toHaveLength(0);
});

test.each([
  { name: "lost root", plan: pinned },
  { name: "different root", plan: { ...signed, maybeSignedRoot: e.Option.some(other) } },
  { name: "replaced directory", plan: { ...signed, creation: { ...creation, identity: "replacement" } } },
  { name: "changed owner ID", plan: { ...signed, target: { ...target, ownerId: "7" } } },
  { name: "changed repository ID", plan: { ...signed, target: { ...target, repositoryId: "7" } } },
])("a $name on reread prevents both push and adoption", async ({ plan }) => {
  for (const alreadyReady of [false, true]) {
    const host = fixture();
    if (alreadyReady) {
      host.state.maybePlan = e.Option.some(signed);
      host.state.prepare = ready;
    }
    host.state.afterRead = () => plan;
    expect(e.Result.isFailure(await host.run())).toBe(true);
    expect(host.pushes).toHaveLength(0);
    expect(host.events).not.toContain("adopt");
  }
});

test.each([
  { name: "wrong commit", answer: { ...ready, commit: other } },
  { name: "wrong branch", answer: { ...ready, resource: { ...ready.resource, defaultBranch: "main" } } },
  { name: "wrong owner", answer: { ...ready, resource: { ...ready.resource, ownerImmutableId: "9" } } },
  { name: "wrong repository", answer: { ...ready, resource: { ...ready.resource, immutableId: "9" } } },
])("a $name in either confirmation path prevents adoption", async ({ answer }) => {
  for (const duringRetry of [false, true]) {
    const host = fixture();
    if (duringRetry) {
      host.state.maybePlan = e.Option.some(signed);
      host.state.prepare = answer;
    } else {
      host.state.complete = answer;
    }
    expect(e.Result.isFailure(await host.run())).toBe(true);
    expect(host.events).not.toContain("adopt");
    expect(host.pushes).toHaveLength(duringRetry ? 0 : 1);
  }
});

test("pending creation, missing repository and incomplete protection are never reported as loaded", async () => {
  const host = fixture();
  host.state.prepare = { status: "inProgress", retryAfterSeconds: 3 };
  expect(await host.run()).toEqual(e.Result.succeed(host.state.prepare));
  expect(host.events).toEqual(["intent", "New"]);
  for (const answer of [incomplete, { status: "missing" } satisfies InitialRepositoryAnswer]) {
    const next = fixture();
    next.state.complete = answer;
    expect(await next.run()).toEqual(e.Result.succeed(answer));
    expect(next.state.maybePlan).toEqual(e.Option.some(signed));
    expect(next.events).not.toContain("adopt");
  }
});

test("a pushed root waits for verified protection without signing or pushing again", async () => {
  const host = fixture();
  host.state.complete = incomplete;
  expect(await host.run()).toEqual(e.Result.succeed(incomplete));
  expect(host.state.maybePlan).toEqual(e.Option.some(signed));
  host.state.prepare = incomplete;
  expect(await host.run()).toEqual(e.Result.succeed(incomplete));
  expect(host.state.maybePlan).toEqual(e.Option.some(signed));
  expect(host.events).not.toContain("adopt");

  host.state.prepare = ready;
  expect(await host.run()).toEqual(loaded);
  expect(host.preparations).toEqual([fresh, retry, committed, committed]);
  expect(host.completions).toEqual([committed]);
  expect(host.pushes).toEqual([signed]);
  expect(host.events.filter((event) => event === "sign")).toHaveLength(1);
  expect(host.events.slice(-4)).toEqual(["intent", "Committed", "read", "adopt"]);
});

test("a concurrent signature during preparation requires a new host lookup with the saved root", async () => {
  const host = fixture();
  host.state.afterPin = () => signed;
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(host.events).toEqual(["intent", "New", "pin"]);
});

test("a retry cannot change the branch, visibility or package of a saved creation", async () => {
  const host = fixture();
  host.state.maybePlan = e.Option.some(signed);
  for (const input of [
    { ...selection, branch: "main" },
    { ...selection, visibility: "public" } satisfies FirstCommitSelection,
    { ...selection, packageName: "@dance/replacement" },
  ]) {
    expect(e.Result.isFailure(await host.run(input))).toBe(true);
  }
  expect(host.preparations).toHaveLength(0);
});

test("a changed repository or lost protection while signing stops before push", async () => {
  const host = fixture();
  host.state.afterSign = { ...waiting, repository: { ...waiting.repository, immutableId: "8" } };
  expect(e.Result.isFailure(await host.run())).toBe(true);
  expect(host.pushes).toHaveLength(0);
  const unprotected = fixture();
  unprotected.state.afterSign = incomplete;
  expect(await unprotected.run()).toEqual(e.Result.succeed(incomplete));
  expect(unprotected.state.maybePlan).toEqual(e.Option.some(signed));
  expect(unprotected.pushes).toHaveLength(0);
});
