import { afterAll, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { HttpClient, HttpClientResponse } from "effect/http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { modules } from "@/modules";
import { AbstractsImpl, NPM_REGISTRY_URL } from "./impl";
import { renderTemplateAssets } from "./template-files";

/** Fetching an abstract from a workspace's build of it on disk, and from npm through a fake registry. */

const scratch = path.join(import.meta.dir, "..", "..", "..", "node_modules", ".cache", "abstracts-test");
mkdirSync(scratch, { recursive: true });
const workspaceRoot = mkdtempSync(path.join(scratch, "workspace-"));
afterAll(() => rmSync(workspaceRoot, { recursive: true, force: true }));

const published = { name: "jive-abstract-widget", version: "1.2.0", jive: { abstract: { replacements: { "example-widget": "packageName" } } } };
const templateFiles = [
  { path: "package.json.ejs", contents: '{ "name": "<%= packageName %>" }' },
  { path: "src/bom.txt.ejs", contents: "\uFEFF<%= packageName %>\n" },
  { path: "src/icon.png", contents: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },
  { path: "src/index.ts.ejs", contents: "export {};\n" },
  { path: "src/invalid.ejs", contents: new Uint8Array([0xc3, 0x28]) },
  { path: "src/literal.txt", contents: new TextEncoder().encode("<%= packageName %>") },
  { path: "src/nul.ejs", contents: new Uint8Array([65, 0, 66]) },
  { path: "src/view.ejs.ejs", contents: "\uFEFF<%= packageName %>\n" },
  { path: "z-assets/{packageName}/icon.png", contents: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },
  { path: "z-assets/{packageName}/invalid.ejs", contents: new Uint8Array([0xc3, 0x28]) },
  { path: "z-assets/{packageName}/nul.ejs", contents: new Uint8Array([65, 0, 66]) },
];
const expectedRenderedTemplateFiles = [
  { path: "package.json", contents: '{ "name": "gear" }' },
  { path: "src/bom.txt", contents: "\uFEFFgear\n" },
  { path: "src/icon.png", contents: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },
  { path: "src/index.ts", contents: "export {};\n" },
  { path: "src/invalid.ejs", contents: new Uint8Array([0xc3, 0x28]) },
  { path: "src/literal.txt", contents: new TextEncoder().encode("<%= packageName %>") },
  { path: "src/nul.ejs", contents: new Uint8Array([65, 0, 66]) },
  { path: "src/view.ejs", contents: "\uFEFFgear\n" },
  { path: "z-assets/gear/icon.png", contents: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) },
  { path: "z-assets/gear/invalid.ejs", contents: new Uint8Array([0xc3, 0x28]) },
  { path: "z-assets/gear/nul.ejs", contents: new Uint8Array([65, 0, 66]) },
];

/** A fake registry: each URL it knows answers its body, everything else 404, and every request is recorded. */
function fakeRegistry(routes: { readonly [url: string]: { readonly status: number; readonly body: string | Uint8Array } }) {
  const requests: Array<string> = [];
  const client = HttpClient.make((request) => {
    requests.push(request.url);
    const { body, status } = e.Option.getOrElse(e.Record.get(routes, request.url), () => ({ body: "not found", status: 404 }));
    return e.Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status })));
  });
  return { requests, layer: e.Layer.succeed(HttpClient.HttpClient, client) };
}

function get(name: string, registry: ReturnType<typeof fakeRegistry>) {
  return e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.abstracts).get({ name, workspaceRoot });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(AbstractsImpl.Layer, e.Layer.provideMerge(registry.layer), e.Layer.provideMerge(BunFileSystem.layer))),
    ),
  );
}

describe("from npm", () => {
  const documentUrl = `${NPM_REGISTRY_URL}/jive-abstract-widget`;
  const tarballUrl = `${NPM_REGISTRY_URL}/jive-abstract-widget/-/jive-abstract-widget-1.2.0.tgz`;
  const document = JSON.stringify({ "dist-tags": { latest: "1.2.0" }, versions: { "1.2.0": { dist: { tarball: tarballUrl } } } });

  test("downloads the latest version's tarball, reads its template and replacements, and keeps the tarball", async () => {
    const tarball = await new Bun.Archive(
      {
        "package/package.json": JSON.stringify(published),
        "package/README.md": "# jive-abstract-widget",
        ...Object.fromEntries(templateFiles.map((file) => [`package/template/${file.path}`, file.contents])),
      },
      { compress: "gzip" },
    ).bytes();
    const registry = fakeRegistry({ [documentUrl]: { status: 200, body: document }, [tarballUrl]: { status: 200, body: tarball } });

    const result = await get("jive-abstract-widget", registry);
    expect(e.Result.isSuccess(result) && result.success).toEqual({
      name: "jive-abstract-widget",
      version: "1.2.0",
      replacements: { "example-widget": "packageName" },
      templateFiles,
      hasEntrypoint: false,
      source: expect.objectContaining({ _tag: "Registry", tarballUrl, tarball }),
    });
    expect(registry.requests).toEqual([documentUrl, tarballUrl]);
    if (e.Result.isFailure(result)) throw result.failure;
    const rendered = await e.Effect.runPromise(renderTemplateAssets({ files: result.success.templateFiles, inputs: { packageName: "gear" } }));
    expect(rendered).toEqual(expectedRenderedTemplateFiles);
  });

  test("says npm has no such package when the registry answers 404", async () => {
    const result = await get("jive-abstract-widget", fakeRegistry({}));
    expect(e.Result.isFailure(result) && result.failure.reason).toBe("npm has no package named jive-abstract-widget");
  });

  test("refuses a package built without a template", async () => {
    const tarball = await new Bun.Archive(
      { "package/package.json": JSON.stringify({ name: "jive-abstract-widget", version: "1.2.0" }) },
      { compress: "gzip" },
    ).bytes();
    const result = await get(
      "jive-abstract-widget",
      fakeRegistry({ [documentUrl]: { status: 200, body: document }, [tarballUrl]: { status: 200, body: tarball } }),
    );
    expect(e.Result.isFailure(result) && result.failure.reason).toContain("was not built with jive-abstract-abstraction");
  });
});

describe("what npm's document says of a release", () => {
  const url = `${NPM_REGISTRY_URL}/jive-abstract-widget/latest`;
  const releaseOf = (document: Readonly<Record<string, unknown>>) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.abstracts).release({ name: "jive-abstract-widget", maybeVersion: e.Option.none() });
        }),
        e.Effect.result,
        e.Effect.provide(
          e.pipe(
            AbstractsImpl.Layer,
            e.Layer.provideMerge(fakeRegistry({ [url]: { status: 200, body: JSON.stringify(document) } }).layer),
            e.Layer.provideMerge(BunFileSystem.layer),
          ),
        ),
      ),
    );

  test.each([
    { name: "an account", npmUser: '{ "name": "mallory" }', maybePublisher: e.Option.some("mallory") },
    {
      name: "a trusted publisher under an account's name",
      npmUser: '{ "name": "mallory", "trustedPublisher": { "id": "github" } }',
      maybePublisher: e.Option.none(),
    },
    { name: "a trusted publisher written as null", npmUser: '{ "name": "mallory", "trustedPublisher": null }', maybePublisher: e.Option.none() },
    { name: "a name no account can have", npmUser: '{ "name": "GitHub Actions" }', maybePublisher: e.Option.none() },
  ])("$name publishes it", async ({ npmUser, maybePublisher }) => {
    const { version, jive } = published;
    expect(await releaseOf({ version, jive, _npmUser: JSON.parse(npmUser) })).toEqual(
      e.Result.succeed({
        name: "jive-abstract-widget",
        version,
        maybePublisher,
        maybeReplacements: e.Option.some({ "example-widget": "packageName" }),
      }),
    );
  });

  test("names no publisher and no inputs when the document names none", async () => {
    expect(await releaseOf({ version: "1.2.0" })).toEqual(
      e.Result.succeed({ name: "jive-abstract-widget", version: "1.2.0", maybePublisher: e.Option.none(), maybeReplacements: e.Option.none() }),
    );
  });

  test("refuses one npm marks deprecated, even with no message", async () => {
    const refusals = await Promise.all(
      ["use another", ""].map(async (deprecated) =>
        e.Result.mapError(await releaseOf({ version: "1.2.0", deprecated }), ({ _tag, reason }) => `${_tag}: ${reason}`),
      ),
    );
    expect(refusals).toEqual([
      e.Result.fail("NotAnAbstract: npm marks jive-abstract-widget 1.2.0 deprecated: use another"),
      e.Result.fail("NotAnAbstract: npm marks jive-abstract-widget 1.2.0 deprecated: "),
    ]);
  });
});

describe("a version npm's list of them can't give", () => {
  const documentUrl = `${NPM_REGISTRY_URL}/jive-abstract-widget`;
  const dist = { tarball: `${documentUrl}/-/jive-abstract-widget-1.2.0.tgz` };
  const refusalOf = async (input: { readonly maybeVersion: e.Option.Option<string>; readonly document: Readonly<Record<string, unknown>> }) => {
    const registry = fakeRegistry({ [documentUrl]: { status: 200, body: JSON.stringify(input.document) } });
    const result = await e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.abstracts).getPublished({ name: "jive-abstract-widget", maybeVersion: input.maybeVersion });
        }),
        e.Effect.result,
        e.Effect.provide(e.pipe(AbstractsImpl.Layer, e.Layer.provideMerge(registry.layer), e.Layer.provideMerge(BunFileSystem.layer))),
      ),
    );
    expect(registry.requests).toEqual([documentUrl]);
    return e.Result.mapError(result, ({ _tag, reason }) => `${_tag}: ${reason}`);
  };

  test("a version it doesn't list, a latest it doesn't list, and a deprecated one are each refused before a download", async () => {
    const listed = { "dist-tags": { latest: "1.2.0" }, versions: { "1.2.0": { dist } } };
    expect(await refusalOf({ maybeVersion: e.Option.some("9.9.9"), document: listed })).toEqual(
      e.Result.fail(`NotAnAbstract: ${documentUrl} does not list version 9.9.9`),
    );
    expect(await refusalOf({ maybeVersion: e.Option.some("toString"), document: listed })).toEqual(
      e.Result.fail(`NotAnAbstract: ${documentUrl} does not list version toString`),
    );
    expect(await refusalOf({ maybeVersion: e.Option.none(), document: { ...listed, "dist-tags": { latest: "2.0.0" } } })).toEqual(
      e.Result.fail(`AbstractUnavailable: ${documentUrl} names 2.0.0 its latest version but does not list it`),
    );
    expect(await refusalOf({ maybeVersion: e.Option.none(), document: { ...listed, versions: { "1.2.0": { dist, deprecated: "use another" } } } })).toEqual(
      e.Result.fail("NotAnAbstract: npm marks jive-abstract-widget 1.2.0 deprecated: use another"),
    );
  });
});

test("takes the workspace's build of the abstract over npm, with the checkout's version and whether it exports an entrypoint", async () => {
  const checkout = path.join(workspaceRoot, "packages", "jive-abstract-widget");
  const built = path.join(checkout, "dist", "base");
  mkdirSync(path.join(built, "template"), { recursive: true });
  writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "jive-abstract-widget", version: "1.3.0" }));
  writeFileSync(path.join(built, "package.json"), JSON.stringify({ ...published, version: "1.3.0-local", exports: { ".": { import: "./dist/index.js" } } }));
  for (const file of templateFiles) {
    const target = path.join(built, "template", ...file.path.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, file.contents);
  }
  const registry = fakeRegistry({});

  const result = await get("jive-abstract-widget", registry);
  expect(e.Result.isSuccess(result) && result.success).toEqual({
    name: "jive-abstract-widget",
    version: "1.3.0",
    replacements: { "example-widget": "packageName" },
    templateFiles,
    hasEntrypoint: true,
    source: expect.objectContaining({ _tag: "Workspace", directory: built }),
  });
  expect(registry.requests).toEqual([]);
  if (e.Result.isFailure(result)) throw result.failure;
  const rendered = await e.Effect.runPromise(renderTemplateAssets({ files: result.success.templateFiles, inputs: { packageName: "gear" } }));
  expect(rendered).toEqual(expectedRenderedTemplateFiles);
  rmSync(checkout, { recursive: true });
});

test("refuses a workspace build of another version than its checkout, naming the rebuild", async () => {
  const checkout = path.join(workspaceRoot, "packages", "jive-abstract-widget");
  const built = path.join(checkout, "dist", "base");
  mkdirSync(path.join(built, "template"), { recursive: true });
  writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "jive-abstract-widget", version: "1.4.0" }));
  writeFileSync(path.join(built, "package.json"), JSON.stringify({ ...published, version: "1.3.0-local" }));

  const result = await get("jive-abstract-widget", fakeRegistry({}));
  expect(e.Result.isFailure(result) && result.failure.reason).toContain(
    "is jive-abstract-widget 1.3.0-local, not of its checkout's version 1.4.0; run `bun run jive:cicd:build`",
  );
  rmSync(checkout, { recursive: true });
});
