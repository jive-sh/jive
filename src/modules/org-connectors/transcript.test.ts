import { afterAll, beforeAll, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { convexUrl } from "@jive-sh/server-client";
import * as e from "effect";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { CompletionSnapshot } from "@/modules/completion-cache/schema";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DiscoveredCatalog, type SerializedObjectField, type SerializedResourceType } from "@/modules/jive-server/organization-connectors";
import { deriveOrgSessionToken } from "@/modules/jive-server/org-session-token";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { SessionImpl } from "@/modules/session/impl";
import { jive } from "@/program";
import { convexCall, convexSuccess, fakeServers, type FakeRequest } from "@/test-servers";
import { OrgConnectorsImpl } from "./impl";

/**
 * What `jive org acme …` prints, exits with and sends, one snapshot per command line. The CLI, its parsing and its server
 * client are the real ones. The servers are fakes answering over HTTP with test user and job sessions.
 */

const deployment = "https://acme-org.convex.cloud";
const jobToken = "the-job-session";
const catalog = readFileSync(path.join(import.meta.dir, "transcript.catalog.json"), "utf8");

const cachedCatalog = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(DiscoveredCatalog))(catalog);

const scratch = mkdtempSync(path.join(tmpdir(), "jive-org-transcript-"));
beforeAll(() => {
  writeFileSync(path.join(scratch, "spec.json"), '{ "name": "from a file", "size": 2 }');
  writeFileSync(path.join(scratch, "tags.json"), '["a", "b"]');
  writeFileSync(path.join(scratch, "note.txt"), "true\n");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Caller = "user" | "user whose session ended" | "user of another organization" | "job" | "job not signed in" | "nobody";
/** Personal sessions that receive a different response. */
const SESSION_TOKENS: Readonly<Record<string, string>> = {
  "user whose session ended": "an-ended-session",
  "user of another organization": "another-session",
};
interface Run {
  readonly as: Caller;
  readonly stdin: string;
  readonly args: ReadonlyArray<string>;
}

/** Each connector name connects its own way. */
const waiting = (rest: string) =>
  `{ "status": "waiting", "connector": "device", "mount": "device", "id": "default", "ref": "device.default", "requestId": "r1", "step": { "kind": "device-code", "verificationUrl": "https://device.example", "userCode": "ABCD", ${rest} } }`;
const CONNECT_ANSWERS: Readonly<Record<string, string>> = {
  installing:
    '{ "status": "installing", "connector": "installing", "package": "jive-connector-installing", "version": "1.0.0", "commit": "abc", "repository": "acme/org", "alreadyPending": false }',
  pending:
    '{ "status": "installing", "connector": "pending", "package": "jive-connector-pending", "version": "1.0.0", "commit": "abc", "repository": "acme/org", "alreadyPending": true }',
  device: waiting('"expiresAt": 9000000000000, "pollAfterMs": 1'),
  complete: waiting('"verificationUrlComplete": "https://device.example?code=ABCD", "expiresAt": 9000000000000, "pollAfterMs": 1'),
  expired: waiting('"expiresAt": 1, "pollAfterMs": 1'),
  "no-host": '{ "status": "needsGitHost", "reason": "Connect a git host first" }',
  refusing: '{ "status": "refused", "reason": "No such connector" }',
};
const CONNECTED =
  '{ "status": "connected", "connector": "demo", "mount": "demoMount", "id": "default", "ref": "demo.default", "connectionId": "demoMount:c3", "account": { "id": "a3", "name": "Acme" } }';

const FAR = "9000000000000";
const ANOTHER_ORG_TOKEN = await deriveOrgSessionToken("another-session", "acme");

const success = (value: string) => new Response(`{ "status": "success", "value": ${value} }`);

function answerOf(request: FakeRequest): Response {
  const { url } = request;
  if (!url.startsWith(`${convexUrl}/api/`) && !url.startsWith(`${deployment}/api/`)) throw new Error(`Unexpected request: ${url}`);
  const { path: name, args } = convexCall(request);
  switch (name) {
    case "organizations:list":
      if (args["sessionToken"] === "an-ended-session")
        return new Response('{ "status": "error", "errorMessage": "Uncaught ConvexError", "errorData": "The session token opens no live session." }');
      return success(`[{ "name": "acme", "convexServer": { "hosting": "managed", "url": "${deployment}" } }, { "name": "unhosted" }]`);
    case "connectors:discover":
      return success(args["sessionToken"] === ANOTHER_ORG_TOKEN ? '{ "status": "refused", "reason": "Only members see its connectors" }' : catalog);
    case "connectors:connect":
      return success(e.Option.getOrElse(e.Record.get(CONNECT_ANSWERS, String(args["connector"])), () => CONNECTED));
    case "connectors:pollConnect":
      return success(CONNECTED);
    case "connectors:disconnect":
      if (args["connection"] === "demo.gone") return success('{ "status": "refused", "reason": "No such connection" }');
      return success(
        args["connection"] === "demo.prod"
          ? '{ "status": "disconnected", "connectionId": "demoMount:c1", "ref": "demo.prod" }'
          : '{ "status": "disconnected", "connectionId": "demoMount:c2" }',
      );
    case "connectors:on":
      if (args["sessionToken"] === jobToken) {
        return args["action"] === "poke"
          ? success('{ "status": "refused", "reason": "This repository may not poke" }')
          : success(
              '{ "status": "answered", "connection": { "ref": "demo.prod", "connector": "demo", "id": "prod", "mount": "demoMount", "connectionId": "demoMount:c1", "source": "binding" }, "result": null }',
            );
      }
      if (args["action"] === "remove") return success('{ "status": "refused", "reason": "It is still in use" }');
      return success(
        `{ "status": "answered", "connection": { "ref": "demo.prod", "connector": "demo", "id": "prod", "mount": "demoMount", "connectionId": "demoMount:c1", "source": "default" }, "result": { "id": "t1", "parent": null, "tags": [], "size": 1.5 } }`,
      );
    default:
      throw new Error(`Unexpected call: ${name}`);
  }
}

async function transcript(
  { as, stdin, args }: Run,
  answer: (request: FakeRequest) => Response = answerOf,
  completionCatalog: DiscoveredCatalog = cachedCatalog,
): Promise<string> {
  const lines: Array<string> = [];
  let requests = 0;
  const servers = fakeServers((request) => {
    requests += 1;
    const { method, url, maybeAuthorization, text } = request;
    // A job must use its session's deployment directly. Include every request it makes.
    if (as.startsWith("job") || !text.includes('"path":"organizations:')) {
      lines.push(`sent ${method} ${url} as ${e.Option.getOrElse(maybeAuthorization, () => "nobody")}: ${text}`);
    }
    return answer(request);
  });

  const session = {
    sessionToken: e.Option.getOrElse(e.Record.get(SESSION_TOKENS, as), () => "the-session"),
    expiresAt: Number(FAR),
  };
  const host = e.Layer.effect(
    OSPlatform,
    e.Effect.map(
      e.Effect.gen(function* () {
        return yield* OSPlatform;
      }),
      (real) =>
        new Proxy(real, {
          get: (target, name) =>
            name === "readEnv"
              ? function* (variable: string) {
                  return as.startsWith("job") && variable === "GITHUB_ACTIONS" ? e.Option.some("true") : e.Option.none();
                }
              : Reflect.get(target, name, target),
        }),
    ),
  );
  const printed = (kind: string) => () =>
    e.Sink.forEach((chunk: string | Uint8Array) =>
      e.Effect.sync(() => {
        lines.push(`${kind} ${typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)}`);
      }),
    );
  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      // As the entrypoint reports them.
      e.Effect.catchTags({
        BadArgumentError: (error) => error.report(),
        BadPreconditionsError: (error) => error.report(),
        NotLoggedInError: (error) => error.report(),
      }),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message, logLevel }) => {
            lines.push(`${logLevel} ${(Array.isArray(message) ? message : [message]).map(String).join(" ")}`);
          }),
        ]),
      ),
      e.Effect.provide(
        e.pipe(
          OrgConnectorsImpl.Layer,
          e.Layer.provideMerge(
            SessionImpl.mockLayer({
              *currentUser() {
                return as.startsWith("user") ? e.Option.some(session) : e.Option.none();
              },
              *currentCiJob(organization) {
                return as === "job" && organization === "acme"
                  ? e.Option.some({ organization, url: deployment, sessionToken: jobToken, expiresAt: Number(FAR) })
                  : e.Option.none();
              },
              *currentPipeline() {
                return e.Option.none();
              },
              *checkWithServer(checked) {
                return as === "user whose session ended" ? e.Option.none() : e.Option.some({ username: "someone", session: checked });
              },
            }),
          ),
          e.Layer.provideMerge(JiveServerImpl.Layer),
          e.Layer.provideMerge(servers.layer),
          e.Layer.provideMerge(
            TerminalPromptImpl.mockLayer({
              *isInteractive() {
                return false;
              },
              *ask() {
                return yield* new NoTerminalToAsk();
              },
              *askSecret() {
                return yield* new NoTerminalToAsk();
              },
              *choose() {
                return yield* new NoTerminalToAsk();
              },
            }),
          ),
        ),
      ),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *completions(request) {
            const snapshot: CompletionSnapshot = { index: { format: 1, packages: [] }, organizations: as === "user" ? ["acme", "unhosted"] : [] };
            return as === "user" && e.Option.contains(e.Option.fromUndefinedOr(request.organization), "acme")
              ? { ...snapshot, catalog: completionCatalog }
              : snapshot;
          },
        }),
      ),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(e.pipe(host, e.Layer.provide(OSPlatformImpl.Layer))),
      e.Effect.provide(
        e.Stdio.layerTest({
          args: e.Effect.succeed(args.map((word) => word.replace("$scratch", scratch))),
          stdin: e.Stream.make(new TextEncoder().encode(stdin)),
          stdout: printed("stdout"),
          stderr: printed("stderr"),
        }),
      ),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );
  if (e.Option.contains(e.Array.head(args), "--compgen")) expect(requests).toBe(0);
  const outcome = e.Exit.match(exit, {
    onSuccess: () => "exit 0",
    onFailure: (cause) =>
      e.Option.match(e.Cause.findErrorOption(cause), {
        onNone: () => `died: ${e.Cause.pretty(cause)}`,
        onSome: (error) => (error instanceof Cli.CliError ? `exit ${error.exitCode}` : `failed: ${String(error)}`),
      }),
  });
  return [...lines, outcome].join("\n").replaceAll(scratch, "$scratch");
}

const on = (...args: ReadonlyArray<string>) => ["org", "acme", "on", ...args];
const create = (...args: ReadonlyArray<string>) => on("things.thing", "create", "--name", "n", ...args);
const tab = (...args: ReadonlyArray<string>) => ["--compgen", "org", "acme", ...args];

// These are slices of provider inputs. Keep the raw wire data independent of the CLI
// encoder so dropping cli or setup during decoding fails the round-trip tests.
type Fields = Readonly<Record<string, SerializedObjectField>>;
type ResourceFixture = typeof SerializedResourceType.Encoded;

const object = (value: Fields) => ({ type: "object", value });
const stringField = { fieldType: { type: "string" }, optional: false };
const optionalString = { ...stringField, optional: true };
const optionalNumber = { fieldType: { type: "number" }, optional: true };
const booleanField = { fieldType: { type: "boolean" }, optional: false };
const strings = { fieldType: { type: "array", value: stringField.fieldType }, optional: false };
const choices = (...values: ReadonlyArray<string>) => ({
  fieldType: { type: "union", value: values.map((value) => ({ type: "literal", value })) },
  optional: false,
});
const nullableString = { fieldType: { type: "union", value: [stringField.fieldType, { type: "null" }] }, optional: true };
const objectList = (fields: Fields) => ({ fieldType: { type: "array", value: object(fields) }, optional: false });
const idArgs = { id: "id" };
const byId = { get: { name: "get", args: idArgs }, remove: { name: "remove", args: idArgs } };
const recordFields = { zone: stringField, name: stringField, type: stringField, values: strings };
const recordSet: ResourceFixture = {
  name: "recordSet",
  module: "recordSets",
  label: "DNS record sets",
  description: "DNS record sets in each zone, addressed by zone, relative owner name, and record type",
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  idParts: ["zone", "name", "type"],
  spec: object({ ...recordFields, ttlSeconds: optionalNumber }),
  resource: object({
    id: stringField,
    ...recordFields,
    ttlSeconds: { fieldType: { type: "union", value: [{ type: "number" }, { type: "null" }] }, optional: false },
  }),
  changes: object({ values: { ...strings, optional: true }, ttlSeconds: optionalNumber }),
  parent: object({ zone: stringField }),
  operations: [],
  cli: {
    name: "record-set",
    actions: {
      ...byId,
      create: { name: "create", args: { zone: "zone", name: "name", type: "type", values: "values", ttlSeconds: "ttl-seconds" } },
      list: { name: "list", args: { zone: "zone" } },
      update: { name: "update", args: { ...idArgs, values: "values", ttlSeconds: "ttl-seconds" } },
    },
  },
};

const pullRequest: ResourceFixture = {
  name: "pullRequest",
  module: "pullRequests",
  label: "Pull requests",
  description: "Proposals to merge one branch of a repository into another, and the commit their checks run on",
  permissions: ["read", "write-source", "comment", "merge"],
  requires: { create: "write-source", get: "read", list: "read", update: "write-source", remove: "write-source" },
  idParts: ["organization", "repository", "number"],
  spec: object({
    organization: stringField,
    repository: stringField,
    head: stringField,
    base: stringField,
    title: stringField,
    body: stringField,
    draft: booleanField,
  }),
  resource: object({ id: stringField }),
  changes: object({ title: optionalString, body: optionalString, state: { ...choices("open", "closed"), optional: true } }),
  parent: object({ organization: stringField, repository: stringField, head: optionalString }),
  operations: [],
  cli: {
    name: "pull-request",
    actions: {
      ...byId,
      create: {
        name: "create",
        args: { organization: "organization", repository: "repository", head: "head", base: "base", title: "title", body: "body", draft: "draft" },
      },
      list: { name: "list", args: { organization: "organization", repository: "repository", head: "head" } },
      update: { name: "update", args: { ...idArgs, title: "title", body: "body", state: "state" } },
    },
  },
};
const visibility = choices("public", "private");
const onlyTrue = { fieldType: { type: "literal", value: true }, optional: true };
const repository: ResourceFixture = {
  name: "repository",
  module: "repositories",
  label: "Repositories",
  description: "Git repositories with a protected default branch and an optional requirement for signed commits on push",
  permissions: ["read", "provision", "administer", "write-source"],
  requires: { create: "provision", get: "read", list: "read", update: "administer", remove: "administer" },
  idParts: ["organization", "name"],
  spec: object({
    organization: stringField,
    name: stringField,
    visibility,
    defaultBranch: stringField,
    requireSignedCommits: { ...booleanField, optional: true },
  }),
  resource: object({ id: stringField, immutableId: stringField, ownerImmutableId: stringField }),
  changes: object({ name: optionalString, visibility: { ...visibility, optional: true }, protected: onlyTrue, requireSignedCommits: onlyTrue }),
  parent: object({ organization: stringField }),
  operations: [
    {
      name: "sourceWriteAccess",
      requires: "read",
      idArguments: [],
      args: { repositoryImmutableId: stringField, ownerImmutableId: stringField },
      returns: object({ writable: booleanField }),
    },
  ],
  cli: {
    name: "repository",
    actions: {
      ...byId,
      create: {
        name: "create",
        args: {
          organization: "organization",
          name: "name",
          visibility: "visibility",
          defaultBranch: "default-branch",
          requireSignedCommits: "require-signed-commits",
        },
      },
      list: { name: "list", args: { organization: "organization" } },
      update: {
        name: "update",
        args: { ...idArgs, name: "name", visibility: "visibility", protected: "protected", requireSignedCommits: "require-signed-commits" },
      },
      sourceWriteAccess: {
        name: "source-write-access",
        args: { ...idArgs, repositoryImmutableId: "repository-immutable-id", ownerImmutableId: "owner-immutable-id" },
      },
    },
  },
};

const linkedRepository = {
  requires: "administer",
  resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
  returns: { type: "any" },
};
const files = objectList({ path: stringField, contentBase64: stringField });
const manifest = objectList({ path: stringField, sha: stringField });
const publish = { idArguments: [], requires: "publish", returns: { type: "any" } };
const previewOperation = { ...publish, requires: "preview" };
const publishedFiles = { ...publish, name: "publishedFiles", args: {} };
const ownerAndName = { fieldType: object({ owner: stringField, name: stringField }), optional: false };
const access = choices("public", "restricted");
const publishers = objectList({ repository: ownerAndName, workflowFile: stringField, environment: stringField });
const taskRequirements = {
  fieldType: object({
    workflow: optionalString,
    model: { fieldType: object({ provider: stringField, model: stringField }), optional: true },
    tools: { ...strings, optional: true },
    labels: { fieldType: { type: "record", keys: stringField.fieldType, values: stringField }, optional: true },
  }),
  optional: true,
};
const task: ResourceFixture = {
  name: "task",
  module: "tasks",
  label: "Tasks",
  description: "Queued and assigned workflow tasks dispatched reactively to eligible registered machines",
  permissions: ["enqueue", "work", "read", "administer"],
  requires: { create: "enqueue", get: "read", list: "read", update: "administer", remove: "administer" },
  idParts: ["pool", "taskId"],
  spec: object({
    pool: stringField,
    taskId: stringField,
    workflow: stringField,
    step: stringField,
    flowId: stringField,
    payload: optionalString,
    requirements: taskRequirements,
    affinityKey: optionalString,
    priority: optionalNumber,
    maxAttempts: optionalNumber,
    claimTimeoutMs: optionalNumber,
    leaseMs: optionalNumber,
  }),
  resource: object({ id: stringField, workflow: stringField }),
  changes: object({ priority: optionalNumber, requirements: taskRequirements }),
  parent: object({
    pool: stringField,
    status: { ...choices("queued", "assigned", "running", "completed", "failed", "cancelled"), optional: true },
    limit: optionalNumber,
  }),
  operations: [],
  cli: {
    name: "task",
    actions: {
      ...byId,
      create: {
        name: "create",
        // spec.workflow is required in JSON. Only the routing selector can own --workflow.
        args: {
          pool: "pool",
          taskId: "task-id",
          step: "step",
          flowId: "flow-id",
          payload: "payload",
          requirements: "requirements",
          affinityKey: "affinity-key",
          priority: "priority",
          maxAttempts: "max-attempts",
          claimTimeoutMs: "claim-timeout-ms",
          leaseMs: "lease-ms",
        },
      },
      list: { name: "list", args: { pool: "pool", status: "status", limit: "limit" } },
      update: { name: "update", args: { ...idArgs, priority: "priority", requirements: "requirements" } },
    },
  },
};

const base = e.Schema.encodeSync(DiscoveredCatalog)(cachedCatalog);
const demo = e.Option.getOrThrow(e.Array.head(base.connectors));
const account = e.Option.getOrThrow(e.Array.head(demo.connections));

type CatalogKind = "generated" | "legacy" | "resource" | "action" | "flag" | "setup";
function discoveryForNames(kind: CatalogKind) {
  // Malformed catalogs deliberately claim the very spelling another entry exposes.
  const sites: ResourceFixture = {
    name: "site",
    module: "sites",
    label: "Sites",
    description: "Static sites the host serves from a repository's built files",
    permissions: ["preview", "publish", "administer"],
    requires: { create: "administer", get: "publish", list: "administer", update: "administer", remove: "administer" },
    idParts: ["owner", "name"],
    spec: object({ repository: ownerAndName, domain: optionalString }),
    resource: object({ id: stringField, url: stringField, domain: { ...nullableString, optional: false }, revision: { ...nullableString, optional: false } }),
    changes: object({ domain: nullableString }),
    parent: object({ owner: stringField }),
    setup: { ...linkedRepository, args: { domain: nullableString } },
    operations: [
      publishedFiles,
      ...(kind === "action" ? [{ ...publishedFiles, name: "published-files" }] : []),
      { ...publish, name: "stageFiles", args: { files } },
      {
        ...publish,
        name: "publish",
        args: { files: manifest, message: stringField, expectedHeadSha: nullableString, ...(kind === "flag" ? { "expected-head-sha": nullableString } : {}) },
      },
      { ...publish, name: "publication", args: { revision: stringField } },
      { ...previewOperation, name: "stagePreviewFiles", args: { files } },
      { ...previewOperation, name: "publishPreview", args: { branch: stringField, files: manifest, message: stringField } },
      { ...previewOperation, name: "previewPublication", args: { revision: stringField } },
    ],
    cli: {
      name: "site",
      actions: {
        ...byId,
        create: { name: "create", args: { repository: "repository", domain: "domain" } },
        list: { name: "list", args: { owner: "owner" } },
        update: { name: "update", args: { ...idArgs, domain: "domain" } },
        setup: { name: "setup", args: { ...idArgs, repository: "repository", domain: "domain" } },
        publishedFiles: { name: "published-files", args: idArgs },
        ...(kind === "action" ? { "published-files": { name: "published-files", args: idArgs } } : {}),
        stageFiles: { name: "stage-files", args: { ...idArgs, files: "files" } },
        publish: {
          name: "publish",
          args: {
            ...idArgs,
            files: "files",
            message: "message",
            expectedHeadSha: "expected-head-sha",
            ...(kind === "flag" ? { "expected-head-sha": "expected-head-sha" } : {}),
          },
        },
        publication: { name: "publication", args: { ...idArgs, revision: "revision" } },
        stagePreviewFiles: { name: "stage-preview-files", args: { ...idArgs, files: "files" } },
        publishPreview: { name: "publish-preview", args: { ...idArgs, branch: "branch", files: "files", message: "message" } },
        previewPublication: { name: "preview-publication", args: { ...idArgs, revision: "revision" } },
      },
    },
  };
  const packages: ResourceFixture = {
    name: "package",
    module: "packages",
    label: "Packages",
    description: "Packages on the registry, and the CI workflows allowed to publish them",
    permissions: ["publish", "administer"],
    requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
    spec: object({ name: stringField, access, publishers }),
    resource: object({ id: stringField, name: stringField, access }),
    changes: object({ access: { ...access, optional: true }, publishers: { ...publishers, optional: true } }),
    parent: object({ scope: stringField }),
    setup: {
      ...linkedRepository,
      args: {
        access: { ...access, optional: true },
        workflowFile: optionalString,
        environment: optionalString,
      },
    },
    // Even a stray operation declaration cannot expose a deployment hook to callers.
    operations:
      kind === "setup"
        ? [
            {
              ...publish,
              name: "setup",
              args: { repository: stringField, access: { ...access, optional: true }, workflowFile: optionalString, environment: optionalString },
            },
          ]
        : [],
    cli: {
      name: "package",
      actions: {
        ...byId,
        create: { name: "create", args: { name: "name", access: "access", publishers: "publishers" } },
        list: { name: "list", args: { scope: "scope" } },
        update: { name: "update", args: { ...idArgs, access: "access", publishers: "publishers" } },
        setup: {
          name: "setup",
          args: {
            ...idArgs,
            repository: "repository",
            access: "access",
            workflowFile: "workflow-file",
            environment: "environment",
          },
        },
      },
    },
  };
  const reviews = kind === "resource" ? [{ ...pullRequest, name: "pull-request", module: "reviews" }] : [];
  const entries = [
    { provider: "domain-host", resourceTypes: [recordSet] },
    { provider: "git-host", resourceTypes: [pullRequest, ...reviews, repository] },
    { provider: "static-site-host", resourceTypes: [sites] },
    { provider: "package-registry", resourceTypes: [packages] },
    { provider: "workpool", resourceTypes: [task] },
  ];
  const providers = entries.map(({ provider, resourceTypes }) => ({
    provider,
    resourceTypes: kind === "legacy" ? resourceTypes.map(({ cli: _cli, ...wire }) => wire) : resourceTypes,
  }));
  const enabled = entries.flatMap(({ provider, resourceTypes }) => resourceTypes.map(({ name }) => ({ provider, resourceType: name })));
  return {
    ...base,
    connectors: [{ ...demo, providers, connections: [{ ...account, enabled }] }],
    defaults: {},
    bindings: [{ scopeKind: "workflow", scopeId: "dispatch", provider: "workpool", resource: "task", ref: account.ref, connectionId: account.connectionId }],
  } satisfies typeof DiscoveredCatalog.Encoded;
}

const generated = discoveryForNames("generated");
const legacy = discoveryForNames("legacy");
const sessionToken = await deriveOrgSessionToken("the-session", "acme");
const connectDemo = ["org", "acme", "connect", "demo", "--input", "region=us", "--input", "label=demo", "--resource"];
const setup = on("package-registry.package", "setup", "--id", "widgets", "--repository", "acme/widgets");

const generatedConnector = e.Option.getOrThrow(e.Array.head(generated.connectors));
const generatedAccount = e.Option.getOrThrow(e.Array.head(generatedConnector.connections));
const jobDiscovery = {
  ...generated,
  canManage: false,
  bindings: generatedAccount.enabled.map(({ provider, resourceType }) => ({
    scopeKind: "repository" as const,
    scopeId: "421",
    provider,
    resource: resourceType,
    ref: account.ref,
    connectionId: account.connectionId,
  })),
};

const callers = [
  { as: "user", token: sessionToken },
  { as: "job", token: jobToken },
] satisfies Array<{ as: "user" | "job"; token: string }>;

async function namedRun(
  args: Run["args"],
  as: "user" | "job" = "user",
  discovery: typeof DiscoveredCatalog.Encoded = as === "job" ? jobDiscovery : generated,
  outcome: "success" | "refused" = "success",
) {
  const requests: Array<FakeRequest> = [];
  const completionCatalog = e.Schema.decodeUnknownSync(DiscoveredCatalog)(discovery);
  const answer = (request: FakeRequest) => {
    requests.push(request);
    const { path } = convexCall(request);
    if (path === "connectors:discover") return convexSuccess(discovery);
    if (path === "connectors:on" && outcome === "refused") return convexSuccess({ status: "refused", reason: "This repository cannot read the pull request" });
    return answerOf(request);
  };
  const output = await transcript({ as, stdin: "", args }, answer, completionCatalog);
  if (e.Option.contains(e.Array.head(args), "--compgen") || args.includes("--help")) {
    expect(requests).toEqual([]);
    return { output, actions: [] };
  }

  // Check every request. A second discovery, a login attempt or a fallback to the directory must be visible.
  const directory = as === "user" ? [{ url: `${convexUrl}/api/query`, path: "organizations:list", args: { sessionToken: "the-session" } }] : [];
  const queries = [
    ...directory,
    { url: `${deployment}/api/query`, path: "connectors:discover", args: { sessionToken: as === "job" ? jobToken : sessionToken } },
  ];
  expect(requests.slice(0, queries.length).map((request) => ({ url: request.url, ...convexCall(request) }))).toEqual(queries);
  for (const request of requests) {
    expect(request.method).toBe("POST");
    expect(request.maybeAuthorization).toEqual(e.Option.none());
    expect(request.redirect).toBe("error");
    expect(request.body).toEqual({ format: "convex_encoded_json", ...convexCall(request) });
  }
  const actions = requests.slice(queries.length);
  for (const request of actions) expect(request.url).toBe(`${deployment}/api/action`);
  return { output, actions: actions.map(convexCall) };
}

const namedCommand = (...args: ReadonlyArray<string>) => namedRun(args);
const complete = async (...words: ReadonlyArray<string>) => (await namedCommand(...tab(...words))).output;
const decodeJson = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown));

test.each([
  { name: "generated", discovery: generated },
  { name: "legacy", discovery: legacy },
])("connector list --json and the daemon snapshot preserve the $name discovery response", async ({ discovery }) => {
  const snapshot = e.Schema.decodeUnknownSync(CompletionSnapshot)({ index: { format: 1, packages: [] }, organizations: ["acme"], catalog: discovery });
  const maybeCatalog = e.Option.fromUndefinedOr(e.Schema.encodeSync(CompletionSnapshot)(snapshot).catalog);
  expect(e.Option.getOrThrow(maybeCatalog)).toEqual(discovery);
  const { output, actions } = await namedRun(["org", "acme", "connector", "list", "--json"], "user", discovery);
  expect(actions).toEqual([]);
  expect(output).toEndWith("exit 0");
  const json = e.Option.getOrThrow(e.Array.last(output.split("stdout "))).replace(/\nexit 0$/, "");
  expect(decodeJson(json)).toEqual(discovery);
});

const record = "jive.sh/docs/cname";
const pull = "acme/widgets/42";
const update = { id: record, changes: { ttlSeconds: 300, values: ["cdn.example.org"] } };
const pin = { id: "acme/widgets", repositoryImmutableId: "00123", ownerImmutableId: "0042" };
const pullArgs = { provider: "git-host", resource: "pullRequest", action: "get", args: { id: pull } };
const calls = [
  {
    name: "wrapped DNS changes",
    words: on("domain-host.record-set", "update", "--id", record, "--ttl-seconds", "300", "--values", '["cdn.example.org"]'),
    original: on("domain-host.recordSet", "update", "--id", record, "--ttlSeconds", "300", "--values", '["cdn.example.org"]'),
    expected: { provider: "domain-host", resource: "recordSet", action: "update", args: update },
  },
  {
    name: "pull request",
    words: on("git-host.pull-request", "get", "--id", pull),
    original: on("git-host.pullRequest", "get", "--id", pull),
    expected: pullArgs,
  },
  {
    name: "repository access",
    words: on("git-host.repository", "source-write-access", "--id", pin.id, "--repository-immutable-id", "00123", "--owner-immutable-id=0042"),
    original: on("git-host.repository", "sourceWriteAccess", "--id", pin.id, "--repositoryImmutableId", "00123", "--ownerImmutableId=0042"),
    expected: { provider: "git-host", resource: "repository", action: "sourceWriteAccess", args: pin },
  },
];

test.each(calls)("generated and original spellings send identical authenticated $name requests", async ({ words, original, expected }) => {
  for (const { as, token } of callers) {
    for (const args of [words, original]) {
      const run = await namedRun(args, as);
      expect(run.output).toEndWith("exit 0");
      expect(run.actions).toEqual([{ path: "connectors:on", args: { sessionToken: token, ...expected } }]);
    }
  }
});

const pullTargets = [{ target: "git-host.pull-request" }, { target: "git-host.pullRequest" }];
test.each(pullTargets)("$target preserves an explicit connection ID for both session types", async ({ target }) => {
  for (const { as, token } of callers) {
    const run = await namedRun(on(target, "get", "--id", pull, "--connector", account.connectionId), as);
    expect(run.output).toEndWith("exit 0");
    expect(run.actions).toEqual([{ path: "connectors:on", args: { sessionToken: token, ...pullArgs, connector: account.connectionId } }]);
  }
});

test.each([
  { name: "unavailable despite an exact ID", connectionId: account.connectionId, unavailable: true as const },
  { name: "unavailable with a reused nickname", connectionId: "demoMount:gone", unavailable: true as const },
  { name: "disconnected with a reused nickname", connectionId: "demoMount:gone" },
])("neither spelling can bypass a repository binding that is $name", async ({ name: _name, ...binding }) => {
  const scope = { scopeKind: "repository", scopeId: "421", provider: "git-host", ref: account.ref } as const;
  const discovery = {
    ...jobDiscovery,
    bindings: [
      { ...scope, connectionId: account.connectionId },
      { ...scope, resource: "pullRequest", ...binding },
    ],
  };
  for (const { target } of pullTargets) {
    const run = await namedRun(on(target, "get", "--id", pull), "job", discovery);
    expect(run.output).toContain('bound connection "demo.prod" for repository "421" is not active on acme');
    expect(run.output).toEndWith("exit 1");
    expect(run.actions).toEqual([]);
  }
});

test.each(pullTargets)("$target cannot trigger a session exchange or personal fallback before CI login", async ({ target }) => {
  const requests: Array<FakeRequest> = [];
  const output = await transcript({ as: "job not signed in", stdin: "", args: on(target, "get", "--id", pull) }, (request) => {
    requests.push(request);
    return answerOf(request);
  });
  expect(output).toContain("no active CI session for the requested organization");
  expect(output).toEndWith("exit 1");
  expect(requests).toEqual([]);
});

test.each(pullTargets)("$target stops at a mismatched organization or a repository refusal without retrying", async ({ target }) => {
  const args = on(target, "get", "--id", pull);
  const mismatch = await namedRun(args, "job", { ...jobDiscovery, organization: "elsewhere" });
  expect(mismatch.output).toContain("different organization");
  expect(mismatch.output).toEndWith("exit 1");
  expect(mismatch.actions).toEqual([]);
  const refused = await namedRun(args, "job", jobDiscovery, "refused");
  expect(refused.output).toContain("This repository cannot read the pull request");
  expect(refused.output).toEndWith("exit 1");
  expect(refused.actions).toEqual([{ path: "connectors:on", args: { sessionToken: jobToken, ...pullArgs } }]);
});

test("JSON uses canonical keys inside wrappers and flat operations", async () => {
  for (const args of [
    on("domain-host.record-set", "update", "--input", JSON.stringify(update)),
    on("domain-host.recordSet", "update", "--id", record, "--changes", JSON.stringify(update.changes)),
  ]) {
    const run = await namedRun(args);
    expect(run.output).toEndWith("exit 0");
    expect(run.actions).toEqual([
      { path: "connectors:on", args: { sessionToken, provider: "domain-host", resource: "recordSet", action: "update", args: update } },
    ]);
  }
  const access = await namedCommand(...on("git-host.repository", "source-write-access", "--input", JSON.stringify(pin)));
  expect(access.output).toEndWith("exit 0");
  expect(access.actions).toEqual([
    { path: "connectors:on", args: { sessionToken, provider: "git-host", resource: "repository", action: "sourceWriteAccess", args: pin } },
  ]);
});

const site = { id: "acme/docs" };
const staged = { ...site, files: [{ path: "index.html", contentBase64: "SGk=" }] };
const publication = { ...site, message: "Publish docs", files: [{ path: "index.html", sha: "a".repeat(40) }] };
const pageActions = [
  { action: "publishedFiles", cli: "published-files", args: site },
  { action: "stageFiles", cli: "stage-files", args: staged },
  { action: "publish", cli: "publish", args: { ...publication, expectedHeadSha: "b".repeat(40) } },
  { action: "publication", cli: "publication", args: { ...site, revision: "r41" } },
  { action: "stagePreviewFiles", cli: "stage-preview-files", args: staged },
  { action: "publishPreview", cli: "publish-preview", args: { ...publication, branch: "pr-42", message: "Preview" } },
  { action: "previewPublication", cli: "preview-publication", args: { ...site, revision: "r42" } },
];

beforeAll(() => {
  for (const { action, args } of pageActions) writeFileSync(path.join(scratch, `${action}.json`), JSON.stringify(args));
});

test.each(pageActions)("Pages jobs preserve $action JSON for every spelling", async ({ action, cli, args }) => {
  for (const spelling of new Set([action, cli])) {
    const run = await namedRun(on("static-site-host.site", spelling, "--input", `@$scratch/${action}.json`), "job");
    expect(run.output).toEndWith("exit 0");
    expect(run.actions).toEqual([{ path: "connectors:on", args: { sessionToken: jobToken, provider: "static-site-host", resource: "site", action, args } }]);
  }
});

const setupCatalogs = [
  { name: "generated names", discovery: generated },
  { name: "wire names only", discovery: legacy },
  { name: "an erroneous setup operation", discovery: discoveryForNames("setup") },
];
test.each(setupCatalogs)("deployment setup stays out of commands, hints and Tab with $name", async ({ discovery }) => {
  const commands = [
    [...setup, "--workflowFile", "release.yml", "--environment", "Production"],
    [...setup, "--workflow-file", "release.yml", "--environment", "Production"],
    on("static-site-host.site", "setup", "--input", JSON.stringify({ ...site, repository: "acme/docs", domain: "docs.example.org" })),
  ];
  for (const { as } of callers) {
    for (const args of commands) {
      const run = await namedRun(args, as, discovery);
      expect(run.actions).toEqual([]);
      expect(run.output).toEndWith("exit 1");
      expect(run.output).toContain('unknown action "setup"');
      expect(run.output).toContain("available actions: create, get, list");
      expect(run.output).not.toMatch(/available actions: .*setup|workflow-file|workflowFile/);
    }
  }
  for (const target of ["package-registry.package", "static-site-host.site"]) {
    const actions = await namedRun(tab("on", target, ""), "user", discovery);
    expect(actions.output).toContain("stdout create\nget\nlist\n");
    expect(actions.output).not.toContain("setup");
    const flags = await namedRun(tab("on", target, "setup", "--"), "user", discovery);
    expect(flags.output).toBe("stdout --connector\n--input\n--workflow\n\nexit 0");
  }
});

const taskFields = { pool: "agents", taskId: "task-42", step: "draft", flowId: "flow-42" };
const taskSpec = { ...taskFields, workflow: "refine" };
const createTask = on("workpool.task", "create");
test.each([
  { flag: "--input", json: { spec: taskSpec } },
  { flag: "--spec", json: taskSpec },
])("workpool.task keeps the workflow in $flag separate from the routing selector", async ({ flag, json }) => {
  const run = await namedCommand(...createTask, "--workflow", "dispatch", flag, JSON.stringify(json));
  expect(run.output).toEndWith("exit 0");
  expect(run.actions).toEqual([
    { path: "connectors:on", args: { sessionToken, provider: "workpool", resource: "task", action: "create", workflow: "dispatch", args: { spec: taskSpec } } },
  ]);

  const job = await namedRun([...createTask, "--workflow", "dispatch", flag, JSON.stringify(json)], "job");
  expect(job.output).toContain("CI jobs may not pass --workflow");
  expect(job.output).toEndWith("exit 1");
  expect(job.actions).toEqual([]);
});

test.each(callers)("workpool.task JSON alone sets no routing selector for a $as session", async ({ as, token }) => {
  for (const { taskId, flowId } of [
    { taskId: "--task-id", flowId: "--flow-id" },
    { taskId: "--taskId", flowId: "--flowId" },
  ]) {
    const args = [...createTask, "--spec", JSON.stringify({ workflow: "refine" }), "--pool", "agents", taskId, "task-42", "--step", "draft", flowId, "flow-42"];
    const run = await namedRun(args, as);
    expect(run.output).toEndWith("exit 0");
    expect(run.actions).toEqual([
      { path: "connectors:on", args: { sessionToken: token, provider: "workpool", resource: "task", action: "create", args: { spec: taskSpec } } },
    ]);
  }
});

test("routing cannot supply spec.workflow and the CLI offers no substitute flag", async () => {
  const missing = await namedCommand(...createTask, "--workflow", "dispatch", "--spec", JSON.stringify(taskFields));
  expect(missing.actions).toEqual([]);
  expect(missing.output).toEndWith("exit 1");
  expect(missing.output).toContain("Missing spec.workflow");
  expect(missing.output).toContain("--spec JSON");
  expect(missing.output).toContain("--input JSON");
  expect(missing.output).not.toMatch(/missing required flag --workflow/);
  for (const flag of ["--spec-workflow", "--task-workflow", "--spec.workflow"]) {
    const run = await namedCommand(...createTask, "--spec", JSON.stringify(taskFields), flag, "refine");
    expect(run.actions).toEqual([]);
    expect(run.output).toEndWith("exit 1");
  }
  expect(await complete("on", "workpool.task", "create", "--workflow", "")).toBe("stdout dispatch\n\nexit 0");
  const remaining = await complete("on", "workpool.task", "create", "--workflow", "dispatch", "--");
  expect(remaining).toContain("--task-id");
  expect(remaining).toContain("--spec");
  expect(remaining).not.toContain("workflow");
});

const originalConnect = [...connectDemo, "domain-host.recordSet", "--resource=git-host.pullRequest"];
const generatedConnect = [...connectDemo, "domain-host.record-set", "--resource=git-host.pull-request"];
const requested = [
  { provider: "domain-host", resourceType: "recordSet" },
  { provider: "git-host", resourceType: "pullRequest" },
];
const connectAction = { path: "connectors:connect", args: { sessionToken, connector: "demo", inputs: { region: "us", label: "demo" }, requested } };

test("connect resolves both resource spellings and human lists show only generated targets", async () => {
  for (const args of [generatedConnect, originalConnect]) {
    const run = await namedRun(args);
    expect(run.output).toEndWith("exit 0");
    expect(run.actions).toEqual([connectAction]);
  }
  for (const words of [["connectors"], ["connector", "list"]]) {
    const listed = await namedCommand("org", "acme", ...words);
    expect(listed.output).toEndWith("exit 0");
    expect(listed.output).toContain("domain-host.record-set");
    expect(listed.output).toContain("git-host.pull-request");
    expect(listed.output).not.toMatch(/recordSet|pullRequest/);
  }
});

test.each([{ command: "on" }, { command: "connect" }])("$command help describes kebab-case without a discovery request", async ({ command }) => {
  const { output } = await namedCommand("org", "acme", command, "--help");
  expect(output).toEndWith("exit 0");
  expect(output).toMatch(/kebab-case|domain-host\.record-set|git-host\.pull-request|published-files|stage-preview-files|source-write-access/);
  expect(output).not.toMatch(/recordSet|pullRequest|publishedFiles|stagePreviewFiles|sourceWriteAccess|sent POST/);
});

test.each([
  { name: "unknown provider target", words: on("domain-host.unknown", "get"), hints: ["domain-host.record-set", "git-host.pull-request"] },
  { name: "folded target", words: on("git-host.pullrequest", "get", "--id", pull), hints: ["domain-host.record-set", "git-host.pull-request"] },
  { name: "unknown action", words: on("git-host.repository", "bad-action"), hints: ["unknown action", "source-write-access"] },
  { name: "unknown flag", words: on("git-host.repository", "source-write-access", "--bad", "x"), hints: ["--owner-immutable-id", "--repository-immutable-id"] },
  { name: "invalid TTL", words: on("domain-host.record-set", "update", "--id", record, "--ttl-seconds", "never"), hints: ["ttl-seconds", "number"] },
  {
    name: "duplicate TTL",
    words: on("domain-host.record-set", "update", "--id", record, "--ttlSeconds", "300", "--ttl-seconds=300"),
    hints: ["--ttl-seconds"],
  },
  { name: "folded action", words: on("static-site-host.site", "publishedfiles", "--id", site.id), hints: ["published-files"] },
  { name: "folded flag", words: on("git-host.repository", "source-write-access", "--ownerimmutableid", "42"), hints: ["--owner-immutable-id"] },
  { name: "folded request", words: [...connectDemo, "git-host.pullrequest"], hints: ["git-host.pull-request"] },
  { name: "duplicate request", words: [...connectDemo, "git-host.pullRequest", "--resource=git-host.pull-request"], hints: ["git-host.pull-request"] },
])("$name gives CLI hints without dispatch", async ({ words, hints }) => {
  const { output, actions } = await namedCommand(...words);
  expect(output).toEndWith("exit 1");
  expect(actions).toEqual([]);
  for (const hint of hints) expect(output).toContain(hint);
  expect(output).not.toMatch(/recordSet|pullRequest|sourceWriteAccess|ownerImmutableId|repositoryImmutableId|ttlSeconds|publishedFiles|workflowFile/);
});

test.each([
  { name: "wrapped field", args: on("domain-host.record-set", "update", "--input", JSON.stringify({ id: record, changes: { "ttl-seconds": 300 } })) },
  { name: "changes field", args: on("domain-host.record-set", "update", "--id", record, "--changes", '{"ttl-seconds":300}') },
  { name: "flat field", args: on("git-host.repository", "source-write-access", "--input", JSON.stringify({ ...pin, "owner-immutable-id": "0042" })) },
  {
    name: "nested field",
    args: on("static-site-host.site", "stage-files", "--input", JSON.stringify({ ...site, files: [{ path: "index.html", "content-base64": "SGk=" }] })),
  },
])("CLI spellings are invalid JSON keys for a $name", async ({ args }) => {
  const run = await namedRun(args);
  expect(run.actions).toEqual([]);
  expect(run.output).toEndWith("exit 1");
});

test.each([
  { first: "--ownerImmutableId", second: "--owner-immutable-id" },
  { first: "--owner-immutable-id", second: "--ownerImmutableId" },
])("source access rejects $first followed by $second before dispatch", async ({ first, second }) => {
  const args = on("git-host.repository", "source-write-access", "--id", pin.id, "--repository-immutable-id", "00123", first, "0042", `${second}=other`);
  const run = await namedRun(args, "job");
  expect(run.actions).toEqual([]);
  expect(run.output).toEndWith("exit 1");
  expect(run.output).toContain("--owner-immutable-id");
  expect(run.output).toMatch(/more than once|duplicate/i);
  expect(run.output).not.toContain("ownerImmutableId");
});

test.each([
  { name: "resource", collision: "resource", args: on("git-host.pull-request", "get", "--id", pull) },
  { name: "requested resource", collision: "resource", args: [...connectDemo, "git-host.pull-request"] },
  { name: "operation", collision: "action", args: on("static-site-host.site", "published-files", "--id", site.id) },
  { name: "flag", collision: "flag", args: on("static-site-host.site", "publish", "--expected-head-sha", "abc") },
] satisfies Array<{ name: string; collision: CatalogKind; args: Run["args"] }>)(
  "rejects an ambiguous $name even when one declaration matches literally",
  async ({ args, collision }) => {
    const { output, actions } = await namedRun(args, "user", discoveryForNames(collision));
    expect(actions).toEqual([]);
    expect(output).toEndWith("exit 1");
    expect(output).toMatch(/ambiguous|more than one|multiple|colli[ds]/i);
    expect(output).not.toMatch(/pullRequest|publishedFiles|expectedHeadSha/);
  },
);

test("Tab shows generated spellings and recognizes flags already supplied by either spelling", async () => {
  const targets =
    "stdout domain-host.record-set\ngit-host.pull-request\ngit-host.repository\npackage-registry.package\nstatic-site-host.site\nworkpool.task\n\nexit 0";
  expect(await complete("on", "")).toBe(targets);
  expect(await complete("connect", "demo", "--resource", "")).toBe(targets);
  for (const target of ["git-host.pullRequest", "git-host.pull-request"]) {
    const remaining = await complete("connect", "demo", "--resource", target, "--resource", "");
    expect(remaining).toContain("domain-host.record-set");
    expect(remaining).not.toMatch(/pullRequest|pull-request/);
  }
  const siteCommands = await complete("on", "static-site-host.site", "");
  for (const { action, cli } of pageActions) {
    expect(siteCommands).toContain(`\n${cli}\n`);
    if (cli !== action) expect(siteCommands).not.toContain(action);
  }
  for (const flag of ["--ownerImmutableId", "--owner-immutable-id"]) {
    const remaining = await complete("on", "git-host.repository", "source-write-access", flag, "0042", "--");
    expect(remaining).toContain("--repository-immutable-id");
    expect(remaining).not.toMatch(/--ownerImmutableId|--owner-immutable-id/);
  }
  expect(await complete("on", "package-registry.package", "create", "--access", "")).toBe("stdout public\nrestricted\n\nexit 0");
  expect(await complete("on", "git-host.repository", "")).toBe("stdout create\nget\nlist\nremove\nsource-write-access\nupdate\n\nexit 0");
  const actionFlags = await complete("on", "git-host.repository", "source-write-access", "--");
  expect(actionFlags).toContain("--owner-immutable-id");
  expect(actionFlags).toContain("--repository-immutable-id");
  expect(actionFlags).not.toMatch(/ownerImmutableId|repositoryImmutableId/);
  expect(await complete("on", "git-host.repository", "sourceWriteAccess", "--")).toBe(actionFlags);
  const recordFlags = await complete("on", "domain-host.record-set", "update", "--");
  expect(recordFlags).toContain("--ttl-seconds");
  expect(recordFlags).not.toContain("ttlSeconds");
  expect(await complete("on", "domain-host.recordSet", "update", "--")).toBe(recordFlags);
  expect(await complete("on", "git-host.pull-request", "get", "--")).toContain("--id");
});

test.each(calls)("without metadata only the original $name command dispatches", async ({ words, original, expected }) => {
  const exact = await namedRun(original, "user", legacy);
  expect(exact.output).toEndWith("exit 0");
  expect(exact.actions).toEqual([{ path: "connectors:on", args: { sessionToken, ...expected } }]);
  const guessed = await namedRun(words, "user", legacy);
  expect(guessed.output).toEndWith("exit 1");
  expect(guessed.actions).toEqual([]);
});

test.each([
  { name: "flag", args: on("domain-host.recordSet", "update", "--id", record, "--ttl-seconds", "300") },
  { name: "action", args: on("static-site-host.site", "published-files", "--id", site.id) },
  { name: "requested resource", args: generatedConnect },
])("without metadata a guessed $name cannot dispatch even if all other inputs are exact", async ({ args }) => {
  const run = await namedRun(args, "user", legacy);
  expect(run.output).toEndWith("exit 1");
  expect(run.actions).toEqual([]);
});

test("without metadata connect, listing and cached suggestions retain exact catalog names", async () => {
  const exact = await namedRun(originalConnect, "user", legacy);
  expect(exact.output).toEndWith("exit 0");
  expect(exact.actions).toEqual([connectAction]);
  const oldOutput = async (...args: ReadonlyArray<string>) => (await namedRun(args, "user", legacy)).output;
  for (const args of [["org", "acme", "connectors"], tab("on", ""), tab("connect", "demo", "--resource", "")]) {
    const output = await oldOutput(...args);
    expect(output).toContain("domain-host.recordSet");
    expect(output).toContain("git-host.pullRequest");
    expect(output).not.toMatch(/record-set|pull-request/);
  }
  const actions = await oldOutput(...tab("on", "git-host.repository", ""));
  expect(actions).toContain("sourceWriteAccess");
  expect(actions).not.toContain("source-write-access");
  const flags = await oldOutput(...tab("on", "domain-host.recordSet", "update", "--"));
  expect(flags).toContain("--ttlSeconds");
  expect(flags).not.toContain("--ttl-seconds");
});

/** Each field of the made-up resource type, with values that fit it and values that don't. */
const FIELD_VALUES: Readonly<Record<string, ReadonlyArray<string>>> = {
  owner: ["o1", ""],
  size: ["1.5", " 2 ", "-3", "", "1e400", "abc"],
  count: ["12", "-7", "1.5", "99999999999999999999", ""],
  stamp: ["5", "x"],
  live: ["true", "FALSE", "1", "no", "maybe"],
  nothing: ["null", " null ", "nil"],
  kind: ["gear", "Gear"],
  level: ["3", "3.0", "4", "x"],
  exact: ["true", "yes", "false", "x"],
  void: ["null", "nil"],
  blob: ["AAEC"],
  tags: ['["a","b"]', "a", "[1]", "@$scratch/tags.json"],
  place: ['{"x":1}', '{"x":1,"note":null}', '{"x":1,"note":"n"}', '{"x":"1"}', '{"note":"n"}', '{"x":1,"y":2}', '{"x":null}', "[]", "{", "null"],
  labels: ['{"a":1,"b":2}', '{"a":"1"}', "{}", "[1]"],
  limit: ["5", "five", "null", "true"],
  severity: ["warn", "critical", "true", "info"],
  extra: ["5", "true", "null", '{"a":[null]}', "[1", '"text"', "plain", "-1.5e3", "007"],
  hook: ["function://x"],
  lists: ["null", "[1,2]", "7", "x"],
  unknown: ["anything"],
};

const inputJson = (input: string, ...args: ReadonlyArray<string>) => [...on("things.thing", "create", "--input", input), ...args];
const COMMAND_LINES: ReadonlyArray<ReadonlyArray<string>> = [
  ["org", "acme", "connector", "list"],
  ["org", "acme", "connector", "list", "--json"],
  ["org", "nowhere", "connector", "list"],
  ["org", "unhosted", "connector", "list"],

  // ---- connect
  ...[
    [],
    ["demo"],
    ["demo", "prod"],
    ["demo", "prod", "extra"],
    ["demo", "-bad"],
    ["demo", "bad id"],
    [
      "demo",
      "--input",
      "region=us",
      "--input=label=a=b",
      "--resource",
      "things.thing",
      "--resource=things.metric",
      "--reach",
      "a",
      "--reach=b",
      "--blob",
      "secret-blob",
    ],
    ["demo", "--input"],
    ["demo", "--input", "--resource"],
    ["demo", "--input", "region"],
    ["demo", "--input", "=us"],
    ["demo", "--input", "region="],
    ["demo", "--input", "region=us", "--input", "region=eu"],
    ["demo", "--resource"],
    ["demo", "--resource", "things"],
    ["demo", "--resource=Things.thing"],
    ["demo", "--resource", "a.b.c"],
    ["demo", "--resource", "things."],
    ["demo", "--blob", "a", "--blob", "b"],
    ["demo", "--blob"],
    ["demo", "--blob="],
    ["demo", "--reach"],
    ["demo", "--other", "x"],
    ["demo", "--other=x"],
    ["demo", "-x"],
    ["demo", "--"],
    ["installing"],
    ["pending"],
    ["device"],
    ["complete", "main"],
    ["expired"],
    ["expired", "main"],
    ["no-host"],
    ["refusing"],
  ].map((args) => ["org", "acme", "connect", ...args]),

  // ---- disconnect
  ...[
    [],
    ["demo.prod"],
    ["demo.staging", "--forget-unreadable"],
    ["demo.prod", "--forget-unreadable", "--forget-unreadable"],
    ["demo.prod", "--other"],
    ["demo.prod", "more"],
    ["demo.gone"],
    ["demo"],
    ["other"],
    ["OTHER"],
    ["jive-connector-other"],
    ["idle"],
    ["missing"],
    ["demoMount"],
    ["a.b.c"],
    ["demoMount:c2"],
    ["a:"],
    [" other "],
  ].map((args) => ["org", "acme", "disconnect", ...args]),

  // ---- on: the target, the action and the flags jive keeps for itself
  ...[
    [],
    ["things.thing"],
    ["--name", "x"],
    ["things", "get"],
    ["things.thing", "--id"],
    ["things.thing", "bad--action"],
    ["things.thing", "vanish"],
    ["nothing.here", "get", "--id", "1"],
    ["things.nothing", "get"],
    ["things.thing", "get", "--id", "t1"],
    ["things.thing", "get", "--id=t1"],
    ["things.thing", "get", "--id="],
    ["things.thing", "get", "--id"],
    ["things.thing", "get"],
    ["things.thing", "get", "--id", "a", "--id", "b"],
    ["things.thing", "get", "t1"],
    ["things.thing", "get", "--", "t1"],
    ["things.thing", "get", "--id", "t1", "--connection", "x"],
    ["things.thing", "get", "--id", "t1", "--caller=x"],
    ["things.thing", "get", "--id", "t1", "--other", "x"],
    ["things.thing", "remove", "--id", "t1"],
    ["things.thing", "poke", "--id", "t1"],
    ["things.thing", "poke", "--id", "t1", "--force"],
    ["things.thing", "poke", "--id", "t1", "--no-force", "--target", "t2"],
    ["things.thing", "poke", "--id", "t1", "--no-force=x"],
    ["things.thing", "poke", "--id", "t1", "--force", "false"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo.staging"],
    ["things.thing", "get", "--id", "t1", "--connector=demoMount:c2"],
    ["things.thing", "get", "--id", "t1", "--connector", "DEMO.staging"],
    ["things.thing", "spin", "--id", "t1", "--connector", "other.default"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo.missing"],
    ["sleep.nap", "get", "--id", "1", "--connector", "demo.prod"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo"],
    ["things.thing", "get", "--id", "t1", "--connector"],
    ["things.thing", "get", "--id", "t1", "--connector", "demo.prod", "--connector", "demo.prod"],
    ["things.thing", "get", "--id", "t1", "--workflow", "deploy"],
    ["things.thing", "get", "--id", "t1", "--workflow=deploy", "--workflow", "deploy"],
    ["things.thing", "get", "--id", "t1", "--workflow"],
    ["things.thing", "get", "--input", "{}", "--input", "{}"],
    ["things.thing", "get", "--input"],
    ["sleep.nap", "create", "--minutes", "20"],
    ["ancient.relic", "get", "--id", "1"],
    ["ancient.relic", "get", "--id", "1", "--connector", "old.default"],
  ].map((args) => on(...args)),

  // ---- on: each kind of field
  ...Object.entries(FIELD_VALUES).flatMap(([field, values]) => values.map((value) => create(`--${field}=${value}`))),
  ...Object.entries(FIELD_VALUES).map(([field]) => create(`--${field}`)),
  create("--tags", "a", "--tags", "b"),
  create("--tags", "a", "--tags"),
  create("--lists", "1", "--lists", "2"),
  create("--lists", "1", "--lists", "x"),
  create("--size", "1", "--size", "2"),
  create("--live"),
  create("--no-live"),
  create("--no-live", "true"),
  create("--no-size"),
  create("--no-op"),
  create("--no-no-op"),
  create("--live", "--no-live"),
  create("--name", "again"),
  create("--extra", "@$scratch/note.txt"),
  create("--owner", "@$scratch/note.txt"),
  create("--live", "@$scratch/note.txt"),
  create("--owner", "@$scratch/missing.txt"),
  create("--owner", "@"),
  create("--owner", "@-"),
  create("--owner", "@-", "--extra", "@-"),
  on("things.thing", "create"),
  on("things.thing", "create", "--spec", '{"name":"n"}'),
  on("things.thing", "create", "--spec", '{"name":"n"}', "--name", "m", "--size", "2"),
  on("things.thing", "create", "--spec", "{"),
  on("things.thing", "create", "--spec", "[]"),
  on("things.thing", "create", "--spec"),
  on("things.thing", "create", "--spec", "{}", "--spec", "{}"),
  on("things.thing", "create", "--spec", '{"name":null}'),

  // ---- on: --input
  inputJson('{"name":"n","size":1}'),
  inputJson('{"spec":{"name":"n"}}'),
  inputJson('{"spec":{"name":"n"}}', "--size", "4"),
  inputJson('{"spec":{"name":"n"},"size":1}'),
  inputJson('{"spec":[]}'),
  inputJson("[]"),
  inputJson("null"),
  inputJson("{"),
  inputJson('{"name":"n","connection":"x"}'),
  inputJson('{"name":"n","caller":"x"}'),
  inputJson('{"spec":{"connection":"x"}}'),
  inputJson(
    '{"name":"n","nothing":null,"void":null,"count":2,"stamp":3,"live":true,"level":3,"exact":true,"kind":"gear","blob":"AA","tags":[],"labels":{},"limit":null,"severity":false,"extra":null,"hook":"h","lists":[1],"unknown":1}',
  ),
  ...[
    '"nothing":1',
    '"void":1',
    '"count":1.5',
    '"size":"1"',
    '"live":1',
    '"level":4',
    '"exact":false',
    '"kind":3',
    '"blob":1',
    '"tags":[1]',
    '"tags":{}',
    '"labels":[]',
    '"labels":{"a":"b"}',
    '"limit":true',
    '"hook":1',
    '"place":{"x":1,"y":1}',
    '"place":{}',
    '"other":1',
    '"owner":null',
  ].map((field) => inputJson(`{"name":"n",${field}}`)),
  inputJson("-"),
  inputJson("@-"),
  inputJson("-", "--owner", "@-"),
  inputJson("@$scratch/spec.json"),
  inputJson("@$scratch/spec.json", "--size", "3"),
  inputJson("@$scratch/missing.json"),

  // ---- on: list, update, and what has no object to wrap
  on("things.thing", "list"),
  on("things.thing", "list", "--region", "eu"),
  on("things.thing", "list", "--parent", '{"region":"eu"}'),
  on("things.thing", "list", "--input", '{"parent":{"region":"eu"}}'),
  on("things.metric", "list"),
  on("things.metric", "list", "--parent", "null"),
  on("things.metric", "list", "--parent"),
  on("things.metric", "list", "--parent", "x"),
  on("things.metric", "list", "--other", "x"),
  on("things.metric", "list", "--input", '{"parent":null}'),
  on("things.metric", "list", "--input", '{"parent":1}'),
  on("things.metric", "list", "--input", '{"other":null}'),
  on("things.metric", "list", "--input", "{}"),
  on("things.loose", "list", "--parent", "p"),
  on("things.loose", "list"),
  on("things.metric", "create", "--spec", "s"),
  on("things.metric", "update", "--id", "m", "--changes", "null"),
  on("things.metric", "update", "--id", "m", "--changes", '{"a":1}'),
  on("things.metric", "update", "--id", "m"),
  on("things.thing", "update", "--id", "t1", "--size", "2"),
  on("things.thing", "update", "--size", "2"),
  on("things.thing", "update", "--id", "--size", "2"),
  on("things.thing", "update", "--id", "a", "--id", "b"),
  on("things.thing", "update", "--id=", "--size", "2"),
  on("things.thing", "update", "--id", "t1", "--note", "null"),
  on("things.thing", "update", "--id", "t1"),
  on("things.thing", "update", "--id", "t1", "--changes", '{"size":3}', "--note", "n"),
  on("things.thing", "update", "--input", '{"id":"t1","size":2}'),
  on("things.thing", "update", "--input", '{"id":"t1","changes":{"size":2}}'),
  on("things.thing", "update", "--input", '{"id":"t1","changes":{"size":2}}', "--id", "t2"),
  on("things.thing", "update", "--input", '{"id":null,"changes":{}}'),
  on("things.thing", "update", "--input", '{"id":5,"size":2}'),
  on("things.thing", "update", "--input", '{"size":2}'),
  on("things.loose", "create", "--spec", "s"),
  on("things.loose", "update", "--id", "l"),
  on("things.loose", "update", "--input", '{"id":"l"}'),

  // ---- Tab
  ["--compgen", "org", ""],
  ...[
    ["on", ""],
    ["on", "things.thing", ""],
    ["on", "things", ""],
    ["on", "nothing.here", ""],
    ["on", "ancient.relic", ""],
    ["on", "things.thing", "create", "--"],
    ["on", "things.thing", "create", "--name", "n", "--size=1", "--connector", "demo.prod", "--"],
    ["on", "things.thing", "update", "--"],
    ["on", "things.metric", "list", "--"],
    ["on", "things.thing", "vanish", "--"],
    ["on", "nothing.here", "get", "--"],
    ["on", "things.thing", "create", "--connector", ""],
    ["on", "things.thing", "create", "--workflow", ""],
    ["on", "things.thing", "create", "--input", ""],
    ["on", "things.thing", "create", "--connector", "other.default", "--"],
    ["on", "things.thing", "create", "--connector=other.default", "--"],
    ["on", "things.thing", "create", "--connector=other:c1", "--"],
    ["on", "things.thing", "create", "--connector=missing.x", "--"],
    ["on", "sleep.nap", "create", "--minutes", ""],
    ["on", "nothing.here", "create", "--minutes", ""],
    ["on", "things.metric", "list", "--parent", ""],
    ["on", "things.thing", "update", "--id", ""],
    ["on", "things.thing", "create", "--other", ""],
    ["on", "things.thing", "create", "stray", "--live", "--kind", ""],
    ...Object.keys(FIELD_VALUES).map((field) => ["on", "things.thing", "create", `--${field}`, ""]),
    ["connect", ""],
    ["connect", "demo", ""],
    ["connect", "demo", "--resource", ""],
    ["connect", "demoMount", "--resource", ""],
    ["connect", "other", "--resource", ""],
    ["connect", "missing", "--resource", ""],
    ["connect", "demo", "--input", ""],
    ["connect", "other", "--input", ""],
    ["connect", "missing", "--input", ""],
    ["connect", "idle", "--input", ""],
    ["disconnect", ""],
    ["disconnect", "demo.prod", ""],
    ["disconnect", "demo.prod", "--forget-unreadable", ""],
  ].map((args) => tab(...args)),
];

const show = (args: ReadonlyArray<string>) => args.map((word) => JSON.stringify(word)).join(" ");

test.each(COMMAND_LINES.map((args) => ({ name: show(args), args })))("$name", async ({ args }) => {
  expect(await transcript({ as: "user", stdin: '{"name":"from stdin"}', args })).toMatchSnapshot();
});

const browserRefusalReason = "This connector signs in through a redirect back to Jive, which organization servers don't take yet.";
const decodedGenerated = e.Schema.decodeUnknownSync(DiscoveredCatalog)(generated);
const decodedGeneratedConnector = e.Option.getOrThrow(e.Array.head(decodedGenerated.connectors));
const newOrgBrowserCatalog = e.Schema.encodeSync(DiscoveredCatalog)({
  ...decodedGenerated,
  connectors: [
    {
      ...decodedGeneratedConnector,
      connect: e.Option.none(),
      connections: [],
      connectOptions: e.Option.some([
        { id: "device", label: "Device", description: "Use a device code.", inputs: [], steps: [{ kind: "device-code" }] },
        { id: "browser", label: "Browser", description: "Sign in through a browser.", inputs: [], steps: [{ kind: "oauth-pkce" }] },
      ]),
    },
  ],
  defaults: {},
  bindings: [],
  declaredResources: [
    { provider: "git-host", resourceType: "organization", connectorMount: "github", id: "acme", immutableId: e.Option.none(), name: e.Option.none() },
  ],
});

const legacyBrowserCatalog = {
  ...base,
  connectors: [
    {
      ...demo,
      connect: { inputs: [], steps: [{ kind: "oauth-pkce" }] },
      connections: [],
    },
  ],
  defaults: {},
  bindings: [],
} satisfies typeof DiscoveredCatalog.Encoded;

const browserRefusalCases: ReadonlyArray<{
  readonly name: string;
  readonly discovery: typeof DiscoveredCatalog.Encoded;
  readonly args: ReadonlyArray<string>;
  readonly connectArgs: Readonly<Record<string, string>>;
}> = [
  {
    name: "a multi-option organization",
    discovery: newOrgBrowserCatalog,
    args: ["org", "acme", "connect", "demo", "--method", "browser"],
    connectArgs: { sessionToken, connector: "demo", method: "browser" },
  },
  {
    name: "a legacy single-connect organization",
    discovery: legacyBrowserCatalog,
    args: ["org", "acme", "connect", "demo"],
    connectArgs: { sessionToken, connector: "demo" },
  },
];

test.each(browserRefusalCases)(
  "an installed connector on $name refuses browser sign-in without installing, polling or following a redirect",
  async ({ discovery, args, connectArgs }) => {
    const requests: Array<FakeRequest> = [];
    const result = await transcript({ as: "user", stdin: "", args }, (request) => {
      requests.push(request);
      const { path } = convexCall(request);
      if (path === "connectors:discover") return convexSuccess(discovery);
      if (path === "connectors:connect") return convexSuccess({ status: "refused", reason: browserRefusalReason });
      return answerOf(request);
    });

    expect(requests.map((request) => ({ url: request.url, ...convexCall(request) }))).toEqual([
      { url: `${convexUrl}/api/query`, path: "organizations:list", args: { sessionToken: "the-session" } },
      { url: `${deployment}/api/query`, path: "connectors:discover", args: { sessionToken } },
      { url: `${deployment}/api/action`, path: "connectors:connect", args: connectArgs },
    ]);
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.maybeAuthorization).toEqual(e.Option.none());
      expect(request.redirect).toBe("error");
      expect(request.body).toEqual({ format: "convex_encoded_json", ...convexCall(request) });
    }

    // Only the two organization requests appear in the transcript. Match them exactly so no output can be hidden.
    const sent = requests.slice(1).map(({ method, url, text }) => `sent ${method} ${url} as nobody: ${text}`);
    expect(result).toBe([...sent, `Error ${browserRefusalReason}`, "exit 1"].join("\n"));
  },
);

const missingInstall = {
  status: "installing",
  connector: "missing",
  package: "jive-connector-missing",
  version: "1.0.0",
  commit: "abc",
  repository: "acme/org",
};
const deployHint = "Wait for the organization deploy to finish, then run connect again.";

test.each([
  { name: "an old organization", discovery: legacy },
  { name: "a new organization", discovery: newOrgBrowserCatalog },
])("connect preserves pending, already pending, git-host and refusal states on $name", async ({ discovery }) => {
  const cases = [
    {
      canManage: true,
      reply: { ...missingInstall, alreadyPending: false },
      line: `Info Queued installation of connector missing (jive-connector-missing@1.0.0) in acme/org (commit abc). ${deployHint}`,
      exit: 0,
    },
    {
      canManage: true,
      reply: { ...missingInstall, alreadyPending: true },
      line: `Info Connector missing (jive-connector-missing@1.0.0) install is already pending in acme/org (commit abc). ${deployHint}`,
      exit: 0,
    },
    {
      canManage: true,
      reply: { status: "needsGitHost", reason: "Connect a git host first." },
      line: "Error Connect a git host first.",
      exit: 1,
    },
    {
      canManage: false,
      reply: { status: "refused", reason: "Only an owner of this organization may manage connectors." },
      line: "Error Only an owner of this organization may manage connectors.",
      exit: 1,
    },
    {
      canManage: true,
      reply: {
        status: "refused",
        reason: "Connector jive-connector-missing is not installed and automatic connector installation is not enabled on this organization.",
      },
      line: "Error Connector jive-connector-missing is not installed and automatic connector installation is not enabled on this organization.",
      exit: 1,
    },
  ];
  for (const { canManage, reply, line, exit } of cases) {
    const requests: Array<FakeRequest> = [];
    const result = await transcript({ as: "user", stdin: "", args: ["org", "acme", "connect", "missing"] }, (request) => {
      requests.push(request);
      const { path } = convexCall(request);
      if (path === "connectors:discover") return convexSuccess({ ...discovery, canManage });
      if (path === "connectors:connect") return convexSuccess(reply);
      return answerOf(request);
    });
    expect(requests.map((request) => ({ url: request.url, ...convexCall(request) }))).toEqual([
      { url: `${convexUrl}/api/query`, path: "organizations:list", args: { sessionToken: "the-session" } },
      { url: `${deployment}/api/query`, path: "connectors:discover", args: { sessionToken } },
      { url: `${deployment}/api/action`, path: "connectors:connect", args: { sessionToken, connector: "missing" } },
    ]);
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.maybeAuthorization).toEqual(e.Option.none());
      expect(request.redirect).toBe("error");
      expect(request.body).toEqual({ format: "convex_encoded_json", ...convexCall(request) });
    }
    const sent = requests.slice(1).map(({ method, url, text }) => `sent ${method} ${url} as nobody: ${text}`);
    expect(result).toBe([...sent, line, `exit ${exit}`].join("\n"));
  }
});

test("an installed connector on a new multi-option organization completes device-code polling", async () => {
  const requests: Array<FakeRequest> = [];
  const result = await transcript({ as: "user", stdin: "", args: ["org", "acme", "connect", "demo", "--method", "device"] }, (request) => {
    requests.push(request);
    const { path } = convexCall(request);
    if (path === "connectors:discover") return convexSuccess(newOrgBrowserCatalog);
    if (path === "connectors:connect") {
      return convexSuccess({
        status: "waiting",
        connector: "demo",
        mount: "demoMount",
        id: "default",
        ref: "demo.default",
        requestId: "r1",
        step: { kind: "device-code", verificationUrl: "https://device.example", userCode: "ABCD", expiresAt: Number(FAR), pollAfterMs: 1 },
      });
    }
    return answerOf(request);
  });
  expect(requests.map((request) => ({ url: request.url, ...convexCall(request) }))).toEqual([
    { url: `${convexUrl}/api/query`, path: "organizations:list", args: { sessionToken: "the-session" } },
    { url: `${deployment}/api/query`, path: "connectors:discover", args: { sessionToken } },
    { url: `${deployment}/api/action`, path: "connectors:connect", args: { sessionToken, connector: "demo", method: "device" } },
    { url: `${deployment}/api/action`, path: "connectors:pollConnect", args: { sessionToken, connector: "demo", id: "default", requestId: "r1" } },
  ]);
  for (const request of requests) {
    expect(request.method).toBe("POST");
    expect(request.maybeAuthorization).toEqual(e.Option.none());
    expect(request.redirect).toBe("error");
    expect(request.body).toEqual({ format: "convex_encoded_json", ...convexCall(request) });
  }
  expect(result).toContain("Info Open https://device.example and enter code ABCD to finish connecting demo.default.");
  expect(result).toEndWith("Info Connected demo.default (Acme).\nexit 0");
});

test("a CI job cannot install or connect a missing connector and makes no requests", async () => {
  const requests: Array<FakeRequest> = [];
  const result = await transcript({ as: "job", stdin: "", args: ["org", "acme", "connect", "missing"] }, (request) => {
    requests.push(request);
    return answerOf(request);
  });
  expect(requests).toEqual([]);
  expect(result).toBe(
    [
      "Error Connecting connectors requires a signed-in organization owner, not a CI job.",
      "Fix: Run this command interactively after `jive user login` as an organization owner.",
      "exit 1",
    ].join("\n"),
  );
});

test.each([
  { name: "the action failed", canManage: true, reason: "The installation request failed.", threw: true },
  { name: "installation failed", canManage: true, reason: "Could not install jive-connector-missing.", threw: false },
  { name: "a member cannot install", canManage: false, reason: "Only an owner of this organization may manage connectors.", threw: false },
  {
    name: "automatic installation is unavailable",
    canManage: true,
    reason: "Connector jive-connector-missing is not installed and automatic connector installation is not enabled on this organization.",
    threw: false,
  },
])("connect reports why $name without retrying or polling", async ({ canManage, reason, threw }) => {
  const actions: Array<FakeRequest> = [];
  const result = await transcript({ as: "user", stdin: "", args: ["org", "acme", "connect", "missing"] }, (request) => {
    if (request.url.endsWith("/api/action")) actions.push(request);
    const { path } = convexCall(request);
    if (path === "connectors:discover") return convexSuccess({ ...base, canManage });
    if (path !== "connectors:connect") return answerOf(request);
    if (threw) return Response.json({ status: "error", errorMessage: "Uncaught ConvexError", errorData: reason });
    return convexSuccess({ status: "refused", reason });
  });
  expect(actions.map(convexCall)).toEqual([{ path: "connectors:connect", args: { sessionToken, connector: "missing" } }]);
  expect(result).toEndWith(`Error ${reason}\nexit 1`);
  expect(result).not.toMatch(/Connected |Queued installation|already pending/);
});

// The CLI accepts the same result union from connect and pollConnect, including installation replies.
const deviceInstall = {
  status: "installing",
  connector: "device",
  package: "jive-connector-device",
  version: "1.0.0",
  commit: "abc",
  repository: "acme/org",
};
const wrongOwner = "This connect request belongs to another owner.";

test.each([
  { name: "queued installation", reply: { ...deviceInstall, alreadyPending: false }, message: "Queued installation of connector device", exit: 0 },
  { name: "pending installation", reply: { ...deviceInstall, alreadyPending: true }, message: "install is already pending", exit: 0 },
  { name: "git host requirement", reply: { status: "needsGitHost", reason: "Connect a git host first." }, message: "Connect a git host first.", exit: 1 },
  { name: "owner refusal", reply: { status: "refused", reason: wrongOwner }, message: wrongOwner, exit: 1 },
])("connect stops polling on $name", async ({ reply, message, exit }) => {
  const actions: Array<FakeRequest> = [];
  const result = await transcript({ as: "user", stdin: "", args: ["org", "acme", "connect", "device"] }, (request) => {
    if (request.url.endsWith("/api/action")) actions.push(request);
    if (convexCall(request).path === "connectors:pollConnect" && actions.length === 2) return convexSuccess(reply);
    return answerOf(request);
  });
  expect(actions.map(convexCall)).toEqual([
    { path: "connectors:connect", args: { sessionToken, connector: "device" } },
    { path: "connectors:pollConnect", args: { sessionToken, connector: "device", id: "default", requestId: "r1" } },
  ]);
  expect(result).toContain(message);
  expect(result).toEndWith(`exit ${exit}`);
  expect(result).not.toContain("Connected ");
});

test("CI validates against the repository's resource binding without overriding the server's connection choice", async () => {
  // Only other.default offers spin. Both the provider-wide binding and the organization default select demo.prod.
  const scope = { scopeKind: "repository", scopeId: "421", provider: "things" };
  const requests: Array<FakeRequest> = [];
  const result = await transcript({ as: "job", stdin: "", args: on("things.thing", "spin", "--id", "t1") }, (request) => {
    requests.push(request);
    if (convexCall(request).path === "connectors:discover") {
      return convexSuccess({
        ...e.Schema.encodeSync(DiscoveredCatalog)(cachedCatalog),
        canManage: false,
        bindings: [
          { ...scope, ref: "demo.prod", connectionId: "demoMount:c1" },
          { ...scope, resource: "thing", ref: "other.default", connectionId: "other:c1" },
        ],
      });
    }
    return success(
      '{ "status": "answered", "connection": { "ref": "other.default", "connector": "other", "id": "default", "mount": "other", "connectionId": "other:c1", "source": "binding" }, "result": null }',
    );
  });
  expect(result).toMatch(/exit 0$/);
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/query`, `${deployment}/api/action`]);
  expect(requests.map(convexCall)).toEqual([
    { path: "connectors:discover", args: { sessionToken: jobToken } },
    { path: "connectors:on", args: { sessionToken: jobToken, provider: "things", resource: "thing", action: "spin", args: { id: "t1" } } },
  ]);
});

test.each([
  { ref: "demoMount:gone", connectionId: "demoMount:gone", unavailable: true },
  { ref: "other:c1", connectionId: "other:c1", unavailable: true },
  { ref: "other.default", connectionId: "other:gone" },
])("CI rejects the inactive repository binding $connectionId before validating against another account", async (binding) => {
  // The default lacks spin, while the live account that reused other.default offers it. Neither can replace the bound account.
  const requests: Array<FakeRequest> = [];
  const result = await transcript({ as: "job", stdin: "", args: on("things.thing", "spin", "--id", "t1") }, (request) => {
    requests.push(request);
    if (convexCall(request).path !== "connectors:discover") return answerOf(request);
    return convexSuccess({
      ...e.Schema.encodeSync(DiscoveredCatalog)(cachedCatalog),
      canManage: false,
      bindings: [{ scopeKind: "repository", scopeId: "421", provider: "things", resource: "thing", ...binding }],
    });
  });
  expect(result).toContain("is not active");
  expect(result).toMatch(/exit 1$/);
  expect(requests.map(({ url }) => url)).toEqual([`${deployment}/api/query`]);
  expect(requests.map(convexCall)).toEqual([{ path: "connectors:discover", args: { sessionToken: jobToken } }]);
});

const AS_OTHERS: ReadonlyArray<ReadonlyArray<string>> = [
  ["org", "acme", "connector", "list"],
  ["org", "nowhere", "connector", "list"],
  ["org", "acme", "connect", "demo"],
  ["org", "acme", "disconnect", "demo.prod"],
  ["org", "acme", "disconnect", "demo"],
  on("things.thing", "get", "--id", "t1"),
  on("things.thing", "get", "--id", "t1", "--connector", "demo.staging"),
  on("things.thing", "get", "--id", "t1", "--workflow", "deploy"),
  on("things.thing", "poke", "--id", "t1"),
  on("things.metric", "list"),
  ["--compgen", "org", ""],
  tab("on", ""),
];
test.each(["user whose session ended", "user of another organization", "job", "job not signed in", "nobody"] satisfies ReadonlyArray<Caller>)(
  "as %s",
  async (as) => {
    for (const args of AS_OTHERS) expect(`${show(args)}\n${await transcript({ as, stdin: "", args })}`).toMatchSnapshot();
  },
);
