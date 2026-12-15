import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { v } from "convex/values";
import * as e from "effect";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import { objectStore, type ListObjectsResult } from "jive-abstract-resource-provider-object-store";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import { Groups } from "@/modules/git/registered-repositories";
import { ModulesLayer } from "@/modules/runtime";
import { installedJive, organizationJive } from "@/program";
import type { ObservedConnection, RepositoryRead } from "./repository-read";
import { resourceCommands } from "./resource-commands";
import { installedResourceProviders, ResourceIndex, type IResourceDirectory } from "./resource-directory";
import type { ResourceTarget } from "./resource-input";
import { ResourceCall, ResourceResult, resourceResult } from "./resource-protocol";

const name = "acme";
const connection = "forge:second";
const site = {
  name: "site", provider: gitHost.kind, type: "repository", instance: "team/web", connection,
  repository: { immutableId: "42", ownerImmutableId: "17" },
};
const observation: ObservedConnection = {
  ...site.repository, organization: name, repository: { owner: "Team", name: "Web" },
  connectionId: connection, label: connection, observationId: "a".repeat(64),
};
const account = {
  connectionId: connection, accountName: "private-label",
  enabled: [{ provider: gitHost.kind, resourceType: site.type }],
};
const other = { ...account, connectionId: "forge:first" };
const mount = { mount: "forge", system: "example", resourceTypes: ["repository"], connections: [other, account] };
const groupsFor = (connectors: ReadonlyArray<typeof mount>) => e.Schema.decodeUnknownSync(Groups)({
  categories: [{ kind: gitHost.kind, connectors }],
});
const index: ResourceIndex = { organization: name, bindings: [site], groups: groupsFor([mount]) };

class Directory implements IResourceDirectory {
  providers: IResourceDirectory["providers"] = [gitHost];
  readonly queries: string[] = [];
  readonly requested: Array<ResourceTarget & { organization: string }> = [];
  current = index;
  candidate = observation;
  member = true;
  available = true;

  *index(organization: string): ReturnType<IResourceDirectory["index"]> {
    this.queries.push(organization);
    if (!this.available) return yield* e.Effect.fail("unavailable" as const);
    return this.current;
  }

  *observedRepository(target: ResourceTarget & { organization: string }): ReturnType<IResourceDirectory["observedRepository"]> {
    this.requested.push(target);
    return this.candidate;
  }
}

async function run(input: {
  readonly words: ReadonlyArray<string>;
  readonly organization?: string;
  readonly complete?: boolean;
  readonly directory?: Directory;
  readonly deny?: boolean;
  readonly changedReceipt?: boolean;
  readonly duringRead?: (directory: Directory) => void;
}) {
  const directory = input.directory ?? new Directory();
  const reads: RepositoryRead[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sink = (lines: string[]) => e.Sink.forEach((chunk: string | Uint8Array) =>
    e.Effect.sync(() => { lines.push(String(chunk)); }));
  const cli = Cli.make("resource-fixture", {
    org: Cli.choose({
      *choices() { return [name]; },
      next: (organization) => ({ resource: resourceCommands({ name: organization, directory }) }),
    }),
  });
  const args = [...(input.complete ? ["--compgen"] : []), "org", input.organization ?? name, "resource", ...input.words];
  const result = await e.Effect.runPromise(e.pipe(
    Cli.run(cli, { version: "0.0.0-test" }),
    e.Effect.provide(DaemonClientImpl.mockLayer({
      *memberOrganizations() {
        if (!directory.member) return yield* new DaemonRefused({ message: "private-session" });
        return [{ name, codeRepositories: [observation.repository] }];
      },
      *readRegisteredRepositories(read) {
        reads.push(read);
        input.duringRead?.(directory);
        if (input.deny || read._tag !== "Recheck") return yield* new DaemonRefused({ message: "private-credential" });
        return { _tag: "Recheck", observationId: input.changedReceipt ? "b".repeat(64) : read.candidate.observationId };
      },
    })),
    e.Effect.provide(e.Stdio.layerTest({
      args: e.Effect.succeed(args), stdout: () => sink(stdout), stderr: () => sink(stderr),
    })),
    e.Effect.result,
  ));
  return { result, directory, reads, stdout: stdout.join(""), stderr: stderr.join("") };
}

type Call = NonNullable<IResourceDirectory["call"]>;
const bucket = { provider: "test-store", name: "artifacts", type: "bucket", instance: "assets", connection };
const word = bucket.provider + "." + bucket.name;

class CallingDirectory extends Directory {
  readonly calls: Array<Parameters<Call>[0]> = [];
  result: ResourceResult = { status: "ready", resource: { id: bucket.instance } };
  failure?: "refused" | "unavailable" | "unsupported";

  readonly probes: string[] = [];

  *supports({ command }: { readonly command: string }) {
    this.probes.push(command);
    return true;
  }

  constructor({ idempotent = true, provisionAtParent = false } = {}) {
    super();
    const atParent = { authorizeAt: "createdIn" as const };
    const inspect = { requires: "read", args: {}, returns: v.object({ status: v.literal("found") }) };
    const provision = {
      idempotent, requires: "administer", args: { region: v.string() },
      returns: v.object({ status: v.literal("ready"), resource: v.object({ id: v.string() }) }),
    };
    this.providers = [{
      kind: bucket.provider, resourceTypes: { bucket: {
        ...gitHost.resourceTypes.organization, module: "buckets", operations: {
          provision: provisionAtParent ? { ...provision, ...atParent } : provision,
          inspect, inspectParent: { ...inspect, ...atParent },
        },
      } },
    }];
    this.current = {
      organization: name, bindings: [bucket], groups: { categories: [{ kind: bucket.provider, connectors: [{
        mount: mount.mount, resourceTypes: [bucket.type], connections: [{
          connectionId: connection, enabled: [{ provider: bucket.provider, resourceType: bucket.type }],
        }],
      }] }] },
    };
  }

  *call(input: Parameters<Call>[0]): ReturnType<Call> {
    this.calls.push(input);
    if (this.failure) return yield* e.Effect.fail(this.failure);
    return this.result;
  }
}

const provisionWords = [word, "provision", "--input", '{"region":"west"}'];

const artifacts = {
  provider: objectStore.kind, name: "build-artifacts", type: "bucket", instance: "acme/default/assets", connection,
};
const artifactsWord = "object-store.build-artifacts";

test.each([
  { tree: "installed", program: installedJive },
  { tree: "organization", program: organizationJive },
])("the $tree tree explains named resources while signed out without contacting the daemon", ({ program }) => {
  const calls: string[] = [];
  return e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const cli = yield* program;
    const help = function* (words: readonly string[]) {
      const output: string[] = [];
      yield* e.pipe(Cli.run(cli, { version: "0.0.0-test" }), e.Effect.provide(e.Stdio.layerTest({
        args: e.Effect.succeed(["org", name, "resource", ...words]),
        stdout: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => { output.push(String(chunk)); })),
      })));
      return output.join("");
    };
    for (const flag of ["--help", "-h"]) {
      const choices = yield* help(["git-host.site", flag]);
      expect(choices).toEndWith("Choices:\n  get\n");
      expect(choices).not.toContain("provision");
      expect(choices).toContain("common to all git-host resource types");
      const get = yield* help(["git-host.site", "get", flag]);
      expect(get).toStartWith("Usage: jive org acme resource git-host.site get [flags]");
      expect(get).toContain("No input is required");
      const create = yield* help(["git-host.site", "create", flag]);
      expect(create).toContain("For resource type organization\n");
      expect(create).not.toContain("For resource type repository");
      expect(create).toContain("spec (required object {name (required string)})");
      expect(create).not.toContain("defaultBranch");
      expect(yield* help([artifactsWord, flag])).toEndWith("Choices:\n  listObjects\n");
      const list = yield* help([artifactsWord, "listObjects", flag]);
      expect(list).toContain("Pass one JSON object with --input <json>");
      expect(list).toContain("prefix (required string)");
      expect(list).toContain("cursor (optional string)");
      expect(list).toContain(`--input '{"prefix":"dist/"}'`);
      for (const words of [
        ["git-host.site", "provision"], ["git-host.site", "checkRuns"], [artifactsWord, "getObject"],
        [artifactsWord, "get"], ["static-site-host.docs", "publish"], ["static-site-host.docs", "publication"],
      ]) {
        const denied = yield* help([...words, flag]);
        expect(denied).toContain("does not support that operation");
        expect(denied).not.toContain("--input <json>");
      }
    }
    expect(calls).toEqual([]);
  }), e.Effect.provide(DaemonClientImpl.mockLayer({
    *memberOrganizations() {
      calls.push("memberOrganizations");
      return yield* new DaemonRefused({ message: "signed out" });
    },
    *operate(request) {
      calls.push(request._tag);
      return { _tag: "Failure", reason: "refused" } as const;
    },
  })), e.Effect.provide(ModulesLayer),
  e.Effect.provide(OSPlatformImpl.mockLayer({ *getExecutablePath() { return "/fixture/jive"; } })),
  e.Effect.provide(BunServices.layer)));
});

test("an alias cannot select one of several input schemas or disambiguate duplicate providers", async () => {
  const directory = new Directory();
  const provider = { ...gitHost, kind: bucket.provider };
  directory.providers = [provider];
  const words = [bucket.provider + ".repository", "create", "--help"];
  const help = await run({ directory, words });
  expect(help.stdout).toContain("For resource type organization\n");
  expect(help.stdout).toContain("For resource type repository\n");
  expect(help.stdout).toContain('visibility (required "public" or "private")');
  directory.providers = [provider, provider];
  const ambiguous = await run({ directory, words });
  expect(ambiguous.stdout).toContain("could not identify a unique provider");
  expect(ambiguous.stdout).not.toContain("spec");
  expect(directory.queries).toEqual([]);
});

test("offline help follows injected argument definitions and exposes only repeatable instance provisioning", async () => {
  const directory = new CallingDirectory();
  directory.member = false;
  const help = await run({ directory, words: [word, "provision", "--help"] });
  expect(help.stdout).toContain("region (required string)");
  expect((await run({ directory, words: [word, "-h"] })).stdout).toContain("  provision\n");
  expect(directory.queries).toEqual([]);
  expect(directory.probes).toEqual([]);
  expect(directory.calls).toEqual([]);
  for (const restricted of [new CallingDirectory({ idempotent: false }), new CallingDirectory({ provisionAtParent: true })]) {
    expect((await run({ directory: restricted, words: [word, "--help"] })).stdout).not.toContain("provision");
    for (const operation of ["provision", "list", "inspectParent"]) {
      const denied = await run({ directory: restricted, words: [word, operation, "-h"] });
      expect(denied.stdout).toContain("does not support that operation");
      expect(denied.stdout).not.toContain("region");
    }
    expect(restricted.queries).toEqual([]);
    expect(restricted.probes).toEqual([]);
    expect(restricted.calls).toEqual([]);
  }
});

const listing = {
  _tag: "Operation", binding: artifacts, operation: "listObjects", input: { prefix: "releases/" },
} as const satisfies ResourceCall;
const firstPage = {
  status: "listed", objects: [{ key: "releases/cli.zip", size: 0 }, { key: "releases/cli.tar", size: 4096 }],
  cursor: 'v2/+== "next"\\page雪',
} satisfies ListObjectsResult;

function objectStoreDirectory() {
  const directory = new CallingDirectory();
  directory.providers = installedResourceProviders;
  directory.current = {
    organization: name, bindings: [artifacts], groups: { categories: [{ kind: artifacts.provider, connectors: [{
      mount: mount.mount, resourceTypes: [artifacts.type], connections: [{
        connectionId: connection, enabled: [{ provider: artifacts.provider, resourceType: artifacts.type }],
      }],
    }] }] },
  };
  directory.result = firstPage;
  return directory;
}

test("the published object store lists one page and accepts its opaque cursor through --input", async () => {
  const directory = objectStoreDirectory();
  const complete = { words: [artifactsWord, ""], complete: true };
  expect((await run({ directory, ...complete })).stdout).toBe("listObjects\n");
  expect(directory.probes).toEqual(["Operation"]);
  const legacy = new Directory();
  legacy.providers = directory.providers;
  legacy.current = directory.current;
  expect((await run({ directory: legacy, ...complete })).stdout).toBe("listObjects\n");
  expect(directory.calls).toEqual([]);

  const words = [artifactsWord, "listObjects", "--input"];
  const first = await run({ directory, words: [...words, '{"prefix":"releases/"}'] });
  expect(first.result).toEqual(e.Result.succeed(undefined));
  expect(first.stdout).toBe(JSON.stringify(firstPage) + "\n");
  expect(first.stderr).toBe("");
  const wire = e.Schema.fromJsonString(ResourceResult);
  const page = e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(firstPage));
  expect(page).toEqual(firstPage);
  if (!("objects" in page)) throw new Error("Missing objects");
  const input = { ...listing.input, cursor: page.cursor };
  directory.result = { status: "listed", objects: [], cursor: null };
  const last = await run({ directory, words: [...words, JSON.stringify(input)] });
  expect(last.result).toEqual(e.Result.succeed(undefined));
  expect(last.stdout).toBe('{"status":"listed","objects":[],"cursor":null}\n');
  expect(directory.calls).toEqual([
    { organization: name, request: listing },
    { organization: name, request: { ...listing, input: { ...listing.input, cursor: firstPage.cursor } } },
  ]);
  expect(directory.requested).toEqual([]);
});

test.each([
  { operation: "create", input: { spec: { account: "acme", location: "default", name: "assets" } } },
  { operation: "update", input: { changes: {} } },
  { operation: "remove", input: {} },
  { operation: "get", input: {} },
  { operation: "getObject", input: { key: "releases/cli.zip" } },
  { operation: "list", input: { parent: {} } },
  { operation: "provision", input: {} },
  { operation: "listObjects", input: {} },
  { operation: "listObjects", input: { prefix: 42 } },
  { operation: "listObjects", input: { prefix: "releases/", cursor: null } },
  { operation: "listObjects", input: { prefix: "releases/", cursor: 1 } },
  { operation: "listObjects", input: { prefix: "releases/", cursor: " " } },
  { operation: "listObjects", input: { prefix: "releases/\n" } },
  { operation: "listObjects", input: { prefix: "releases/", bucket: "other" } },
])("blocks object-store $operation with $input before dispatch", async ({ operation, input }) => {
  const directory = objectStoreDirectory();
  const answer = await run({ directory, words: [artifactsWord, operation, "--input", JSON.stringify(input)] });
  expect(e.Result.isFailure(answer.result)).toBe(true);
  expect(answer.stdout).toBe("");
  expect(directory.calls).toEqual([]);
});

test("listObjects requires a canonical bucket ID on the enabled connection", async () => {
  const directory = objectStoreDirectory();
  for (const binding of [
    { ...artifacts, instance: "assets" },
    { ...artifacts, instance: "acme/default/*" },
    { ...artifacts, connection: "forge:first" },
  ]) {
    directory.current = { ...directory.current, bindings: [binding] };
    const answer = await run({ directory, words: [artifactsWord, listing.operation, "--input", JSON.stringify(listing.input)] });
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.stdout).toBe("");
  }
  expect(directory.calls).toEqual([]);
});

test("listObjects withholds the entire page on foreign results, leaks or invalid items", async () => {
  const directory = objectStoreDirectory();
  const words = [artifactsWord, listing.operation, "--input", JSON.stringify(listing.input)];
  for (const result of [
    { status: "listed" }, { status: "found" }, { status: "missing" }, { status: "removed" },
    { status: "inProgress", retryAfterSeconds: 1 },
    { status: "ready", url: "https://private-url", expiresAt: 1234 },
    { ...firstPage, token: "private-token" },
    { ...firstPage, objects: [...firstPage.objects, { key: "other/private-file", size: 1 }] },
    { ...firstPage, objects: [...firstPage.objects, { key: "releases/private-file", size: 1, url: "private-url" }] },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((size) => ({
      ...firstPage, objects: [...firstPage.objects, { key: "releases/private-file", size }],
    })),
  ] as const) {
    directory.result = result;
    const answer = await run({ directory, words });
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.stdout).toBe("");
    expect(JSON.stringify(answer.result) + answer.stderr).not.toContain("private-");
  }
});

test("only a complete bucket listing matches the listObjects request", () => {
  const continuation = { ...listing, input: { ...listing.input, cursor: firstPage.cursor } };
  expect(resourceResult({ request: continuation, value: firstPage })).toEqual(e.Option.none());
  for (const value of [
    { ...firstPage, cursor: " " }, { ...firstPage, cursor: "https://private-download.invalid/" },
    { ...firstPage, objects: [{ key: "releases/https://private-download.invalid/", size: 1 }] },
    { ...firstPage, objects: [{ key: "releases/\n", size: 1 }] },
    { status: "listed", objects: [] }, { status: "listed", cursor: null },
    { ...firstPage, cursor: 1 }, { ...firstPage, objects: [{ key: "releases/a" }] },
    { ...firstPage, objects: [{ key: 1, size: 0 }] }, { ...firstPage, objects: [{ key: "releases/a", size: "1" }] },
  ]) expect(resourceResult({ request: listing, value })).toEqual(e.Option.none());
  for (const request of [
    { ...listing, binding: bucket }, { ...listing, binding: { ...artifacts, type: "other" } },
    { ...listing, operation: "getObject" },
  ]) expect(resourceResult({ request, value: firstPage })).toEqual(e.Option.none());
});

test("the CLI sends the exact binding and distinct operation and provision requests", async () => {
  const directory = new CallingDirectory();
  expect((await run({ directory, words: [word, ""], complete: true })).stdout)
    .toBe("create\nget\ninspect\nprovision\nremove\nupdate\n");
  expect(directory.calls).toEqual([]);
  const ready = await run({ directory, words: provisionWords });
  expect(ready.result).toEqual(e.Result.succeed(undefined));
  expect(JSON.parse(ready.stdout)).toEqual({ status: "ready", resource: { id: bucket.instance } });
  directory.result = { status: "found" };
  const inspected = await run({ directory, words: [word, "inspect"] });
  expect(inspected.result).toEqual(e.Result.succeed(undefined));
  expect(inspected.stdout).toBe('{"status":"found"}\n');
  expect(directory.calls).toEqual([
    { organization: name, request: { _tag: "Provision", binding: bucket, input: { region: "west" } } },
    { organization: name, request: { _tag: "Operation", binding: bucket, operation: "inspect", input: {} } },
  ]);
  const wire = e.Schema.fromJsonString(ResourceCall);
  for (const { request } of directory.calls) {
    expect(e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(request))).toEqual(request);
  }
  expect(directory.requested).toEqual([]);
  expect(inspected.reads).toEqual([]);
});

test("a named instance neither advertises nor calls operations authorized at its creation parent", async () => {
  const directory = new CallingDirectory({ provisionAtParent: true });
  const complete = { words: [word, ""], complete: true };
  expect((await run({ directory, ...complete })).stdout).toBe("create\nget\ninspect\nremove\nupdate\n");
  expect(directory.probes).toEqual(["Operation"]);

  const legacy = new Directory();
  legacy.providers = directory.providers;
  legacy.current = directory.current;
  expect((await run({ directory: legacy, ...complete })).stdout).toBe("create\nget\ninspect\nlist\nremove\nupdate\n");

  for (const words of [[word, "inspectParent"], provisionWords]) {
    expect(e.Result.isFailure((await run({ directory, words })).result)).toBe(true);
  }
  expect(directory.calls).toEqual([]);
  directory.result = { status: "found" };
  expect((await run({ directory, words: [word, "inspect"] })).result).toEqual(e.Result.succeed(undefined));
  expect(directory.calls).toEqual([
    { organization: name, request: { _tag: "Operation", binding: bucket, operation: "inspect", input: {} } },
  ]);
});

test("the CLI never substitutes create, a parent-wide listing or another binding", async () => {
  const directory = new CallingDirectory({ idempotent: false });
  expect((await run({ directory, words: [word, "pro"], complete: true })).stdout).toBe("");
  for (const words of [provisionWords, [word, "list"], [word, "inspect", "--input", '{"connection":"forge:first"}']]) {
    const answer = await run({ directory, words });
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.stdout).toBe("");
  }
  expect(directory.calls).toEqual([]);
  const changed = new CallingDirectory();
  changed.result = { status: "ready", resource: { id: "other" } };
  const wrong = await run({ directory: changed, words: provisionWords });
  expect(e.Result.isFailure(wrong.result)).toBe(true);
  expect(wrong.stdout).toBe("");
  const extra = { status: "ready" as const, resource: { id: bucket.instance }, token: "private-credential" };
  changed.result = extra;
  const leaked = await run({ directory: changed, words: provisionWords });
  expect(e.Result.isFailure(leaked.result)).toBe(true);
  expect(leaked.stdout).toBe("");
  expect(JSON.stringify(leaked.result) + leaked.stderr).not.toContain("private-credential");
});

test.each([{ reason: "refused" }, { reason: "unavailable" }, { reason: "unsupported" }] as const)(
  "a $reason provisioning request is never retried or sent to a repository fallback", async ({ reason }) => {
    const directory = new CallingDirectory();
    directory.failure = reason;
    const answer = await run({ directory, words: provisionWords });
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.stdout).toBe("");
    expect(answer.reads).toEqual([]);
    expect(directory.calls).toHaveLength(1);
  },
);

test("the organization index round-trips without connection credentials", () => {
  const wire = e.Schema.fromJsonString(ResourceIndex);
  expect(e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(index))).toEqual(index);
});

test("a different provider supplies both operation names and input schemas without enabling calls", async () => {
  const directory = new Directory();
  const provider = "test-store";
  const type = "bucket";
  const name = "build-artifacts";
  const word = provider + "." + name;
  const listObjects = {
    args: { prefix: v.string(), filters: v.optional(v.record(v.string(), v.array(v.boolean()))) },
    requires: "read", returns: v.array(v.string()),
  };
  directory.providers = [{
    kind: provider,
    resourceTypes: {
      bucket: {
        ...gitHost.resourceTypes.organization, module: "buckets",
        operations: {
          listObjects,
          provision: { args: { region: v.string() }, requires: "administer", returns: v.null() },
          unoffered: { ...listObjects, requires: "absent" },
          "nested.operation": listObjects,
          toString: listObjects,
        },
      },
    },
  }];
  directory.current = {
    ...index, bindings: [{ provider, type, name, instance: "assets", connection }],
    groups: { categories: [{ kind: provider, connectors: [{
      mount: mount.mount, resourceTypes: [type],
      connections: [{ connectionId: connection, enabled: [{ provider, resourceType: type }] }],
    }] }] },
  };
  const choices = await run({ directory, words: [word, ""], complete: true });
  expect(choices.stdout).toBe("create\nget\nlist\nlistObjects\nprovision\nremove\nupdate\n");
  const help = await run({ directory, words: [word, "listObjects", "--help"] });
  expect(help.stdout).toContain("prefix (required string)");
  expect(help.stdout).toContain("filters (optional object with string keys and array of boolean values)");
  expect(help.stdout).not.toContain("cursor");
  expect((await run({ directory, words: [word, "unoffered", "-h"] })).stdout).toContain("does not support that operation");
  for (const { operation, value, expected } of [
    { operation: "listObjects", value: '{"prefix":"releases/"}', expected: "BadPreconditionsError" },
    { operation: "listObjects", value: '{"prefix":"a","filters":{"x":[true]}}', expected: "BadPreconditionsError" },
    { operation: "listObjects", value: '{"prefix":"a","filters":{"x":[1]}}', expected: "UsageError" },
    { operation: "listObjects", value: '{"prefix":5}', expected: "UsageError" },
    { operation: "provision", value: '{}', expected: "UsageError" },
    { operation: "provision", value: '{"region":"west"}', expected: "BadPreconditionsError" },
    { operation: "get", value: '{}', expected: "BadPreconditionsError" },
  ] as const) {
    const answer = await run({ words: [word, operation, "--input", value], directory });
    expect(e.Result.isFailure(answer.result) && answer.result.failure._tag).toBe(expected);
    expect(answer.stdout).toBe("");
    expect(answer.reads).toEqual([]);
  }
  expect(directory.requested).toEqual([]);
});

test.each([
  { words: [""], expected: "git-host.site\n" },
  { words: ["git-host.site", "check"], expected: "checkRuns\n" },
  { words: ["git-host.site", "pro"], expected: "provision\n" },
  { words: ["git-host.site", "ge"], expected: "get\n" },
  { words: ["git-host.site", "get", "--in"], expected: "--input\n" },
  { words: ["git-host.site", "get", "--input", ""], expected: "" },
  { words: ["git-host.elsewhere", ""], expected: "" },
  { words: ["git-host.repository.site", ""], expected: "" },
])("completes $words without observing or invoking any resource", async ({ words, expected }) => {
  const answer = await run({ words, complete: true });
  expect(answer.stdout).toBe(expected);
  expect(answer.directory.requested).toEqual([]);
  expect(answer.reads).toEqual([]);
});

test("get rechecks only the explicitly bound connection on every use and projects repository identity", async () => {
  const directory = new Directory();
  for (const words of [["git-host.site", "get"], ["git-host.site", "get", "--input", "{}"]]) {
    const answer = await run({ words, directory });
    expect(answer.result).toEqual(e.Result.succeed(undefined));
    expect(answer.reads).toEqual([{ _tag: "Recheck", candidate: observation }]);
    expect(answer.stdout).toBe('{"id":"team/web","organization":"Team","name":"Web","immutableId":"42","ownerImmutableId":"17"}\n');
    expect(answer.stderr).toBe("");
  }
  expect(directory.requested).toEqual(Array(2).fill({ organization: name, provider: "git-host", name: "site" }));
  expect(directory.queries).toEqual([name, name, name, name]);
});

test("typed package provisioning requires an explicit binding and never uses the legacy package fallback", async () => {
  const answer = await run({ words: ["package-registry.widget", "provision"] });
  expect(e.Result.isFailure(answer.result) && answer.result.failure._tag).toBe("BadPreconditionsError");
  expect(answer.directory.queries).toEqual([name]);
  expect(answer.directory.requested).toEqual([]);
  expect(answer.reads).toEqual([]);
  expect(answer.stdout).toBe("");
});

test.each([
  { words: ["git-host.site", "provision"] },
  { words: ["git-host.site", "provision", "--input", '{"visibility":"private"}'] },
  { words: ["git-host.site", "remove"] },
  { words: ["git-host.site", "update", "--input", '{"changes":{"visibility":"public"}}'] },
  { words: ["git-host.site", "checkRuns", "--input", '{"ref":"main"}'] },
  { words: ["git-host.site", "archiveLink", "--input", '{"ref":"private-credential"}'] },
])("accepts the syntax of $words without executing a change or an unapproved read", async ({ words }) => {
  const answer = await run({ words });
  expect(e.Result.isFailure(answer.result) && answer.result.failure._tag).toBe("BadPreconditionsError");
  expect(answer.directory.requested).toEqual([]);
  expect(answer.reads).toEqual([]);
  expect(answer.stdout).toBe("");
  expect(JSON.stringify(answer.result) + answer.stderr).not.toContain("private-credential");
});

test.each([
  { words: ["site", "get"] },
  { words: ["git-host.repository.site", "get"] },
  { words: ["jive-abstract-resource-provider-git-host.site", "get"] },
  { words: ["jive-resource-provider-git-host.site", "get"] },
  { words: ["resource-provider-git-host.site", "get"] },
  { words: ["git-host.", "get"] },
  { words: ["git-host.site", "repositories.get"] },
  { words: ["git-host.site", "get", "trailing"] },
  { words: ["git-host.site", "get", "--input"] },
  { words: ["git-host.site", "get", "--input", "{}", "--input", "{}"] },
  { words: ["git-host.site", "get", "--connection", "forge:first"] },
  ...['{"bad":"private-credential"', "null", "[]", "false", "1", '"private-credential"', '{"bad":1e999}',
    '{"id":"elsewhere"}', '{"caller":{}}', '{"connection":"forge:first"}', '{"token":"private-credential"}',
    '{"__proto__":{"caller":{}}}', '{"function":"remove"}'].map((value) => ({
    words: ["git-host.site", "provision", "--input", value],
  })),
])("rejects malformed syntax or reserved input before lookup for $words", async ({ words }) => {
  const answer = await run({ words });
  expect(e.Result.isFailure(answer.result)).toBe(true);
  expect(answer.directory.queries).toEqual([]);
  expect(answer.reads).toEqual([]);
  expect(answer.stdout).toBe("");
  expect(JSON.stringify(answer.result) + answer.stderr).not.toContain("private-credential");
});

test.each([
  { operation: "get", value: '{"unexpected":true}' },
  { operation: "allow", value: "{}" },
  { operation: "constructor", value: "{}" },
  { operation: "toString", value: "{}" },
  { operation: "checkRuns", value: "{}" },
  { operation: "checkRuns", value: '{"ref":1}' },
  { operation: "checkRuns", value: '{"ref":"main","pin":null}' },
  { operation: "checkRuns", value: '{"ref":"main","pin":{"repositoryImmutableId":"1"}}' },
  { operation: "update", value: '{"changes":{"visibility":"other"}}' },
])("refuses an unknown operation or invalid $operation arguments", async ({ operation, value }) => {
  const answer = await run({ words: ["git-host.site", operation, "--input", value] });
  expect(e.Result.isFailure(answer.result) && answer.result.failure._tag).toBe("UsageError");
  expect(answer.directory.requested).toEqual([]);
  expect(answer.reads).toEqual([]);
  expect(answer.stdout).toBe("");
});

test.each([
  { reason: "no named binding despite an eligible connection", current: { ...index, bindings: [] } },
  { reason: "another organization", current: { ...index, organization: "other" } },
  { reason: "another provider", current: { ...index, bindings: [{ ...site, provider: "other" }] } },
  { reason: "missing repository pins", current: { ...index, bindings: [
    { name: site.name, provider: site.provider, type: site.type, instance: site.instance, connection },
  ] } },
  { reason: "a wildcard", current: { ...index, bindings: [{ ...site, instance: "*" }] } },
  { reason: "an invalid provider ID", current: { ...index, bindings: [{ ...site, instance: "team/../web" }] } },
  { reason: "a stale connection", current: { ...index, groups: groupsFor([{ ...mount, connections: [other] }]) } },
  { reason: "a disabled type", current: { ...index, groups: groupsFor([{ ...mount, connections: [other, { ...account, enabled: [] }] }]) } },
  { reason: "a missing type", current: { ...index, groups: groupsFor([{ ...mount, resourceTypes: [] }]) } },
  { reason: "duplicate names", current: { ...index, bindings: [site, { ...site, connection: other.connectionId }] } },
  { reason: "duplicate mounts", current: { ...index, groups: groupsFor([mount, mount]) } },
  { reason: "duplicate connections", current: { ...index, groups: groupsFor([{ ...mount, connections: [account, account] }]) } },
  { reason: "duplicate enabled types", current: { ...index, groups: groupsFor([{ ...mount, connections: [
    { ...account, enabled: [...account.enabled, ...account.enabled] },
  ] }]) } },
])("does not guess a connection for $reason", async ({ current }) => {
  const directory = new Directory();
  directory.current = current;
  expect((await run({ words: [""], directory, complete: true })).stdout).toBe("");
  const answer = await run({ words: ["git-host.site", "get"], directory });
  expect(e.Result.isFailure(answer.result)).toBe(true);
  expect(answer.stdout).toBe("");
  expect(directory.requested).toEqual([]);
  expect(answer.reads).toEqual([]);
});

test("ambiguous providers, ambiguous modules and an overridden get cannot select a repository read", async () => {
  const repository = gitHost.resourceTypes.repository;
  const duplicateModule = { ...gitHost, resourceTypes: { repository, mirror: repository } };
  const override = {
    ...gitHost, resourceTypes: {
      repository: { ...repository, operations: { get: { args: {}, requires: "read", returns: v.null() } } },
    },
  };
  for (const providers of [[], [gitHost, gitHost], [duplicateModule], [override]]) {
    const directory = new Directory();
    directory.providers = providers;
    const choices = await run({ directory, words: ["git-host.site", "ge"], complete: true });
    expect(choices.stdout).toBe("");
    const answer = await run({ directory, words: ["git-host.site", "get"] });
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.stdout).toBe("");
    expect(directory.requested).toEqual([]);
    expect(answer.reads).toEqual([]);
  }
});

test("unrecognized fields in a member projection or observation never reach output or the daemon", async () => {
  const directory = new Directory();
  const extra = { ...site, token: "private-credential" };
  directory.current = { ...index, bindings: [extra] };
  const words = ["git-host.site", "get"];
  const invalidIndex = await run({ directory, words });
  expect(directory.requested).toEqual([]);
  directory.current = index;
  const extraObservation = { ...observation, token: "private-credential" };
  directory.candidate = extraObservation;
  const invalidObservation = await run({ directory, words });
  for (const answer of [invalidIndex, invalidObservation]) {
    expect(e.Result.isFailure(answer.result)).toBe(true);
    expect(answer.stdout).toBe("");
    expect(JSON.stringify(answer.result) + answer.stderr).not.toContain("private-credential");
    expect(answer.reads).toEqual([]);
  }
});

test("typed names, sign-out and lookup failure cannot reuse a completion", async () => {
  const directory = new Directory();
  expect((await run({ words: [""], directory, complete: true })).stdout).toBe("git-host.site\n");
  const words = ["git-host.site", "get"];
  const foreign = await run({ words, directory, organization: "other" });
  expect(e.Result.isFailure(foreign.result)).toBe(true);
  directory.member = false;
  const ended = await run({ words, directory });
  expect(e.Result.isFailure(ended.result)).toBe(true);
  expect(JSON.stringify(ended.result) + ended.stderr + ended.stdout).not.toContain("private-session");
  expect(directory.queries).toEqual([name]);
  directory.member = true;
  directory.available = false;
  expect((await run({ words: [""], directory, complete: true })).stdout).toBe("");
  expect(e.Result.isFailure((await run({ words, directory })).result)).toBe(true);
  expect(directory.requested).toEqual([]);
});

test.each([
  { change: { organization: "other" } },
  { change: { connectionId: other.connectionId } },
  { change: { repository: { owner: "Team", name: "Other" } } },
  { change: { immutableId: "43" } },
  { change: { ownerImmutableId: "18" } },
  { change: { observationId: "" } },
])("rejects mismatched observation $change before recheck", async ({ change }) => {
  const directory = new Directory();
  directory.candidate = { ...observation, ...change };
  const answer = await run({ words: ["git-host.site", "get"], directory });
  expect(e.Result.isFailure(answer.result)).toBe(true);
  expect(answer.reads).toEqual([]);
  expect(answer.stdout).toBe("");
});

test.each([
  { reason: "denied grant", deny: true },
  { reason: "different receipt", changedReceipt: true },
  { reason: "lost membership", duringRead: (directory: Directory) => { directory.member = false; } },
  { reason: "rebound resource", duringRead: (directory: Directory) => {
    directory.current = { ...index, bindings: [{ ...site, connection: other.connectionId }] };
  } },
])("withholds the entire result on $reason", async (change) => {
  const answer = await run({ words: ["git-host.site", "get"], ...change });
  expect(e.Result.isFailure(answer.result)).toBe(true);
  expect(answer.reads).toEqual([{ _tag: "Recheck", candidate: observation }]);
  expect(answer.stdout).toBe("");
  expect(JSON.stringify(answer.result) + answer.stderr).not.toContain("private-credential");
});
