import * as e from "effect";
import * as path from "node:path";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { PublishedAbstractManifest, TEMPLATE_DIRECTORY, type TemplateFile } from "jive-abstract-abstraction";
import { modules } from "@/modules";
import { isBuildOfCheckout, packageRelativePath } from "@/modules/tool-state/workspace-layout";
import { AbstractSource, AbstractUnavailable, NotAnAbstract, type Abstract, type IAbstracts } from "./interface";

export const NPM_REGISTRY_URL = "https://registry.npmjs.org";

/** jive-abstract-library builds the package it publishes into `dist/base`. */
const BUILT_PACKAGE_DIRECTORY = path.join("dist", "base");
/** npm puts a package's files under `package/` in its tarball. */
const TARBALL_ROOT = "package/";

/** The parts of npm's abbreviated package document a download needs. */
const Packument = e.Schema.Struct({
  "dist-tags": e.Schema.Struct({ latest: e.Schema.String }),
  versions: e.Schema.Record(e.Schema.String, e.Schema.Struct({ dist: e.Schema.Struct({ tarball: e.Schema.String }) })),
});

const unreachable = (url: string) => (error: { readonly reason: { readonly _tag: string } }) =>
  new AbstractUnavailable({ reason: `could not reach ${url} (${error.reason._tag})` });

const CheckoutManifest = e.Schema.fromJsonString(e.Schema.Struct({ version: e.Schema.NonEmptyString }));
const PublishedManifest = e.Schema.fromJsonString(PublishedAbstractManifest);
/** Decodes only from a package.json whose `exports` names an entrypoint. */
const EntrypointExport = e.Schema.fromJsonString(e.Schema.Struct({ exports: e.Schema.Struct({ ".": e.Schema.Unknown }) }));
const hasEntrypoint = (manifestText: string) => e.Option.isSome(e.Schema.decodeUnknownOption(EntrypointExport)(manifestText));

export class AbstractsImpl extends implementing(modules.abstracts).uses(HttpClient.HttpClient, e.FileSystem.FileSystem) implements IAbstracts {
  *get({ name, workspaceRoot }: { readonly name: string; readonly workspaceRoot: string }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
    const maybeBuild = yield* this.getWorkspaceBuild({ name, workspaceRoot });
    if (e.Option.isSome(maybeBuild)) return maybeBuild.value;
    return yield* this.getPublished({ name, maybeVersion: e.Option.none() });
  }

  *getWorkspaceBuild({ name, workspaceRoot }: { readonly name: string; readonly workspaceRoot: string }): EffectGen<e.Option.Option<Abstract>, AbstractUnavailable | NotAnAbstract> {
    const checkout = path.join(workspaceRoot, packageRelativePath(name));
    const built = path.join(checkout, BUILT_PACKAGE_DIRECTORY);
    if (!(yield* this.exists(path.join(built, TEMPLATE_DIRECTORY)))) return e.Option.none();
    return e.Option.some(yield* this.fromWorkspace({ name, checkout, built }));
  }

  *getPublished({ name, maybeVersion }: { readonly name: string; readonly maybeVersion: e.Option.Option<string> }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
    const { documentUrl, document } = yield* this.packument(name);
    const version = e.Option.isSome(maybeVersion) ? maybeVersion.value : document["dist-tags"].latest;
    const published = document.versions[version];
    if (published === undefined) return yield* new NotAnAbstract({ reason: `${documentUrl} does not list version ${version}` });
    return yield* this.fromTarball({ name, version, tarballUrl: published.dist.tarball });
  }

  *latestPublishedVersion(name: string): EffectGen<string, AbstractUnavailable | NotAnAbstract> {
    return (yield* this.packument(name)).document["dist-tags"].latest;
  }

  private *fromWorkspace({ name, checkout, built }: { readonly name: string; readonly checkout: string; readonly built: string }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const read = (file: string) => e.pipe(fs.readFileString(file), e.Effect.mapError(({ message }) => new AbstractUnavailable({ reason: `cannot read ${file}: ${message}` })));
    const manifestText = yield* read(path.join(built, "package.json"));
    const manifest = yield* decode({ schema: PublishedManifest, text: manifestText, problem: `${built}/package.json ${NOT_AN_ABSTRACT}` });
    const { version } = yield* decode({ schema: CheckoutManifest, text: yield* read(path.join(checkout, "package.json")), problem: `${checkout}/package.json has no version` });
    if (manifest.name !== name || !isBuildOfCheckout({ builtVersion: manifest.version, checkoutVersion: version })) {
      return yield* new AbstractUnavailable({ reason: `the workspace's build of ${name} at ${built} is ${manifest.name} ${manifest.version}, not of its checkout's version ${version}; run \`bun run jive:cicd:build\` in ${checkout}` });
    }
    const templateDir = path.join(built, TEMPLATE_DIRECTORY);
    const entries = yield* e.pipe(fs.readDirectory(templateDir, { recursive: true }), e.Effect.mapError(({ message }) => new AbstractUnavailable({ reason: `cannot list ${templateDir}: ${message}` })));
    const templateFiles: Array<TemplateFile> = [];
    for (const entry of [...entries].sort()) {
      const file = path.join(templateDir, entry);
      const info = yield* e.pipe(fs.stat(file), e.Effect.mapError(({ message }) => new AbstractUnavailable({ reason: `cannot read ${file}: ${message}` })));
      if (info.type === "File") templateFiles.push({ path: entry.split(path.sep).join("/"), contents: yield* read(file) });
    }
    return { name, version, replacements: manifest.jive.abstract.replacements, templateFiles, hasEntrypoint: hasEntrypoint(manifestText), source: AbstractSource.Workspace({ directory: built }) };
  }

  /** npm's abbreviated document for `name`: its dist-tags and each version's tarball. */
  private *packument(name: string): EffectGen<{ readonly documentUrl: string; readonly document: typeof Packument.Type }, AbstractUnavailable | NotAnAbstract> {
    const client = this.getDependency(HttpClient.HttpClient);
    const documentUrl = `${NPM_REGISTRY_URL}/${name.replace("/", "%2f")}`;
    const response = yield* e.pipe(
      client.execute(e.pipe(HttpClientRequest.get(documentUrl), HttpClientRequest.setHeader("accept", "application/vnd.npm.install-v1+json"))),
      e.Effect.mapError(unreachable(documentUrl)),
    );
    if (response.status === 404) return yield* new NotAnAbstract({ reason: `npm has no package named ${name}` });
    const document = yield* e.pipe(
      HttpClientResponse.filterStatusOk(response),
      e.Effect.flatMap(HttpClientResponse.schemaBodyJson(Packument)),
      e.Effect.mapError(() => new AbstractUnavailable({ reason: `${documentUrl} answered ${response.status} in an unexpected shape` })),
    );
    const latest = document["dist-tags"].latest;
    if (document.versions[latest] === undefined) return yield* new AbstractUnavailable({ reason: `${documentUrl} names ${latest} its latest version but does not list it` });
    return { documentUrl, document };
  }

  private *fromTarball({ name, version, tarballUrl }: { readonly name: string; readonly version: string; readonly tarballUrl: string }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
    const client = this.getDependency(HttpClient.HttpClient);
    const tarball = yield* e.pipe(
      client.execute(HttpClientRequest.get(tarballUrl)),
      e.Effect.flatMap(HttpClientResponse.filterStatusOk),
      e.Effect.flatMap((ok) => ok.arrayBuffer),
      e.Effect.map((bytes) => new Uint8Array(bytes)),
      e.Effect.mapError(unreachable(tarballUrl)),
    );
    const files = yield* e.Effect.tryPromise({
      try: async () => {
        const entries = await new Bun.Archive(tarball).files();
        return Promise.all([...entries].map(async ([entry, file]) => ({ path: entry, contents: await file.text() })));
      },
      catch: (error) => new NotAnAbstract({ reason: `${tarballUrl} is not a package tarball: ${error instanceof Error ? error.message : String(error)}` }),
    });

    const manifestFile = files.find((file) => file.path === `${TARBALL_ROOT}package.json`);
    if (manifestFile === undefined) return yield* new NotAnAbstract({ reason: `${tarballUrl} holds no package.json` });
    const manifest = yield* decode({ schema: PublishedManifest, text: manifestFile.contents, problem: `${name}@${version}'s package.json ${NOT_AN_ABSTRACT}` });
    const templatePrefix = `${TARBALL_ROOT}${TEMPLATE_DIRECTORY}/`;
    const templateFiles = files
      .filter((file) => file.path.startsWith(templatePrefix))
      .map((file) => ({ path: file.path.slice(templatePrefix.length), contents: file.contents }))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (templateFiles.length === 0) return yield* new NotAnAbstract({ reason: `${name}@${version} has no ${TEMPLATE_DIRECTORY}/: it was not built with jive-abstract-abstraction` });
    return { name, version, replacements: manifest.jive.abstract.replacements, templateFiles, hasEntrypoint: hasEntrypoint(manifestFile.contents), source: AbstractSource.Registry({ tarballUrl, tarball }) };
  }

  private *exists(file: string): EffectGen<boolean> {
    return yield* e.pipe(this.getDependency(e.FileSystem.FileSystem).exists(file), e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)));
  }
}

const NOT_AN_ABSTRACT = "lacks a name, a version or jive.abstract.replacements: the abstract was not built with jive-abstract-abstraction";

function decode<A>({ schema, text, problem }: { readonly schema: e.Schema.Codec<A, string>; readonly text: string; readonly problem: string }) {
  return e.pipe(e.Schema.decodeUnknownEffect(schema)(text), e.Effect.mapError(() => new NotAnAbstract({ reason: problem })));
}
