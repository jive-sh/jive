import { expect, test } from "bun:test";
import * as e from "effect";
import { TestClock } from "effect/testing";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, type Session } from "@/modules/jive-server/interface";
import type { CompletionIndex } from "@/modules/jive-server/completion";
import type { DiscoveredCatalog } from "@/modules/jive-server/organization-connectors";
import { SessionImpl } from "@/modules/session/impl";
import { platformWithHome } from "@/test-platform";
import { CompletionCacheImpl } from "./impl";

const index: CompletionIndex = {
  format: 1,
  packages: [
    { kind: "abstraction", name: "jive-abstract-library", version: "1.2.3", inputs: [{ name: "language", input: { _tag: "Choice", options: ["ts"] } }] },
  ],
};
const empty = { index: { format: 1 as const, packages: [] }, organizations: [] };
const acme = { organization: "acme" };
const catalog: DiscoveredCatalog = { status: "discovered", organization: "acme", canManage: true, connectors: [], defaults: {}, bindings: [] };
const workflows = [{ name: "release", packageName: "jive-agentic-workflow-release", version: "2.0.0" }];
const user = { sessionToken: "private-session", expiresAt: 4_102_444_800_000 };
const offline = new JiveServerUnreachable({ call: "lookup", url: "https://example.com", transportFailure: "TransportError" });

// An in-memory filesystem keeps every step on the TestClock, including the public index restore on daemon restart.
function fixture() {
  const state = {
    maybeUser: e.Option.some<Session>(user),
    stored: "malformed",
    temporary: "",
    requests: e.Array.empty<string>(),
    names: ["studio", "acme"],
    offline: false,
    stalled: false,
    rejected: false,
    blockDirectory: false,
    replaceWhileReading: false,
  };
  const layer = e.pipe(
    CompletionCacheImpl.Layer,
    e.Layer.provideMerge(
      SessionImpl.mockLayer({
        *currentUser() {
          return state.maybeUser;
        },
      }),
    ),
    e.Layer.provideMerge(
      JiveServerImpl.mockLayer({
        *completionIndex() {
          state.requests.push("index");
          if (state.offline) return yield* offline;
          return index;
        },
        *listOrganizations() {
          state.requests.push("directory");
          if (state.blockDirectory) return yield* new JiveServerRefused({ call: "directory", reason: "access denied" });
          if (state.offline) return yield* offline;
          if (state.replaceWhileReading) state.maybeUser = e.Option.some({ ...user, sessionToken: "different" });
          return state.names;
        },
        *discoverOrganizationConnectors({ organization }) {
          state.requests.push("connectors:" + organization);
          if (state.rejected) return { status: "refused" as const, reason: "access denied" };
          if (state.stalled) return yield* e.Effect.never;
          // A server answering with another organization's name must never supply data under this one.
          return catalog;
        },
        *listOrganizationWorkflows({ organization }) {
          state.requests.push("workflows:" + organization);
          if (organization === "studio") return yield* offline;
          return workflows;
        },
      }),
    ),
    e.Layer.provideMerge(platformWithHome("/home")),
    e.Layer.provideMerge(
      e.FileSystem.layerNoop({
        readFileString: () => e.Effect.succeed(state.stored),
        makeDirectory: () => e.Effect.void,
        makeTempFileScoped: () => e.Effect.succeed("/home/temp"),
        writeFileString: (_, content) =>
          e.Effect.sync(() => {
            state.temporary = content;
          }),
        rename: () =>
          e.Effect.sync(() => {
            state.stored = state.temporary;
          }),
      }),
    ),
    e.Layer.provideMerge(TestClock.layer()),
  );
  return { state, layer };
}

const start = e.Effect.gen(function* () {
  const cache = yield* modules.completionCache;
  yield* e.Effect.forkChild(e.Effect.gen(() => cache.watch()));
  yield* TestClock.adjust(1);
  return cache;
});

test("Tab never refreshes, scopes rows by session and organization, and writes only public data", async () => {
  const { state, layer } = fixture();
  await e.Effect.runPromise(
    e.Effect.gen(function* () {
      const cold = yield* modules.completionCache;
      expect(yield* cold.snapshot(acme)).toEqual(empty);
      expect(state.requests).toEqual([]);
      const cache = yield* start;
      const organizations = ["acme", "studio"];
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations, catalog, workflows });
      expect(yield* cache.snapshot({ organization: "studio" })).toEqual({ index, organizations });
      expect(yield* cache.snapshot({ organization: "unknown" })).toEqual({ index, organizations });
      expect(yield* cache.snapshot({})).toEqual({ index, organizations });
      expect(state.stored).toBe(JSON.stringify(index));
      state.maybeUser = e.Option.some({ ...user, sessionToken: "replacement" });
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
      state.maybeUser = e.Option.some({ ...user, expiresAt: 0 });
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
      state.maybeUser = e.Option.none();
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
      expect(state.requests.sort()).toEqual(["connectors:acme", "connectors:studio", "directory", "index", "workflows:acme", "workflows:studio"]);
    }).pipe(e.Effect.provide(layer)),
  );
});

test("offline restart restores public completions, ignores malformed files and never restores org data", async () => {
  for (const stored of [JSON.stringify(index), "malformed"]) {
    const { state, layer } = fixture();
    state.stored = stored;
    state.offline = true;
    await e.Effect.runPromise(
      e.Effect.gen(function* () {
        const cache = yield* start;
        expect(yield* cache.snapshot(acme)).toEqual(stored === "malformed" ? empty : { index, organizations: [] });
      }).pipe(e.Effect.provide(layer)),
    );
  }
});

test("an in-flight account change discards the directory, and sign-in wakes the private refresh without another public fetch", async () => {
  const { state, layer } = fixture();
  state.replaceWhileReading = true;
  await e.Effect.runPromise(
    e.Effect.gen(function* () {
      const cache = yield* start;
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
      expect(state.requests.sort()).toEqual(["directory", "index"]);
      state.replaceWhileReading = false;
      state.names = ["acme"];
      yield* cache.sessionChanged();
      yield* TestClock.adjust(1);
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: ["acme"], catalog, workflows });
      expect(state.requests.filter((request) => request === "index")).toHaveLength(1);
      state.maybeUser = e.Option.none();
      yield* cache.sessionChanged();
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
    }).pipe(e.Effect.provide(layer)),
  );
});

test("a stalled org does not block other reads, and a lost permission or membership removes private data immediately", async () => {
  const { state, layer } = fixture();
  await e.Effect.runPromise(
    e.Effect.gen(function* () {
      const cache = yield* start;
      state.stalled = true;
      state.names = ["acme"];
      yield* TestClock.adjust("5 minutes");
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: ["acme"], catalog, workflows });
      state.stalled = false;
      state.rejected = true;
      yield* TestClock.adjust("6 minutes");
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: ["acme"], workflows });
      state.blockDirectory = true;
      yield* TestClock.adjust("5 minutes");
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
    }).pipe(e.Effect.provide(layer)),
  );
});

test("temporary outage preserves previous data without extending private cache lifetime", async () => {
  const { state, layer } = fixture();
  await e.Effect.runPromise(
    e.Effect.gen(function* () {
      const cache = yield* start;
      state.offline = true;
      yield* TestClock.adjust("5 minutes");
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: ["acme", "studio"], catalog, workflows });
      yield* TestClock.adjust("10 minutes");
      expect(yield* cache.snapshot(acme)).toEqual({ index, organizations: [] });
    }).pipe(e.Effect.provide(layer)),
  );
});
