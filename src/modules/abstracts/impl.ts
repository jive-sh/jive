import * as e from "effect";
import * as path from "node:path";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { PublishedAbstractManifest, TEMPLATE_DIRECTORY, type TemplateFile } from "jive-abstract-abstraction";
import { modules } from "@/modules";
import { isBuildOfCheckout, packageRelativePath } from "@/modules/tool-state/workspace-layout";
import { PACKAGE_NAME } from "@/constants";
import { AbstractSource, AbstractUnavailable, NotAnAbstract, type Abstract, type AbstractRelease, type IAbstracts } from "./interface";
import { ABSTRACT_NAME_PREFIX, isAbstractName } from "./new-package";

export const NPM_REGISTRY_URL = "https://registry.npmjs.org";

/** npm's name-sorted listing of every package (its replication API, https://github.com/orgs/community/discussions/152515). */
export const NPM_LISTING_URL = "https://replicate.npmjs.com/registry/_all_docs";
/** Sorts after every character a package name can hold, so it ends the range of names starting with a prefix. */
const AFTER_EVERY_NAME = "\ufff0";
/** The most rows npm answers a listing page with. */
const LISTING_PAGE = 1_000;
/** The most abstracts read from npm's listing, and kept in the create cache: anyone can publish one. */
export const MOST_ABSTRACTS = 1_000;
/** The most bytes read of npm's document for one version, which its publisher wrote. */
const MOST_DOCUMENT_BYTES = 256 * 1024;

/** jive-abstract-library builds the package it publishes into `dist/base`. */
const BUILT_PACKAGE_DIRECTORY = path.join("dist", "base");
/** npm puts a package's files under `package/` in its tarball. */
const TARBALL_ROOT = "package/";

/** The parts of npm's abbreviated package document a download needs. */
const Packument = e.Schema.Struct({
  "dist-tags": e.Schema.Struct({ latest: e.Schema.String }),
  versions: e.Schema.Record(
    e.Schema.String,
    e.Schema.Struct({ dist: e.Schema.Struct({ tarball: e.Schema.String }), deprecated: e.Schema.OptionFromOptionalKey(e.Schema.String) }),
  ),
});

const ListingPage = e.Schema.Struct({ rows: e.Schema.Array(e.Schema.Struct({ id: e.Schema.String })) });

/**
 * npm's document for one version: who published it, and its package.json. A CI's trusted publisher (npm's OIDC
 * publishing) is named "GitHub Actions" for every package it publishes, so it is read as no account at all:
 * `trustedPublisher` marks it, and an account's name can't hold a space.
 */
const VersionDocument = e.Schema.Struct({
  version: e.Schema.NonEmptyString,
  deprecated: e.Schema.OptionFromOptionalKey(e.Schema.String),
  jive: e.Schema.OptionFromOptionalKey(e.Schema.Unknown),
  _npmUser: e.Schema.OptionFromOptionalKey(e.Schema.Struct({ name: e.Schema.String, trustedPublisher: e.Schema.OptionFromOptionalKey(e.Schema.Unknown) })),
});
const NPM_ACCOUNT = /^[a-z0-9][a-z0-9._-]*$/i;

/** A version npm marks deprecated is no kind to create from: its publisher has said not to use it. */
const deprecatedReason = (input: { readonly name: string; readonly version: string; readonly message: string }) =>
  `npm marks ${input.name} ${input.version} deprecated: ${input.message}`;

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

  *getWorkspaceBuild({
    name,
    workspaceRoot,
  }: {
    readonly name: string;
    readonly workspaceRoot: string;
  }): EffectGen<e.Option.Option<Abstract>, AbstractUnavailable | NotAnAbstract> {
    const checkout = path.join(workspaceRoot, packageRelativePath(name));
    const built = path.join(checkout, BUILT_PACKAGE_DIRECTORY);
    if (!(yield* this.exists(path.join(built, TEMPLATE_DIRECTORY)))) return e.Option.none();
    return e.Option.some(yield* this.fromWorkspace({ name, checkout, built }));
  }

  *getPublished({
    name,
    maybeVersion,
  }: {
    readonly name: string;
    readonly maybeVersion: e.Option.Option<string>;
  }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
    const { documentUrl, document } = yield* this.packument(name);
    const version = e.Option.isSome(maybeVersion) ? maybeVersion.value : document["dist-tags"].latest;
    const maybePublished = e.Record.get(document.versions, version);
    if (e.Option.isNone(maybePublished)) return yield* new NotAnAbstract({ reason: `${documentUrl} does not list version ${version}` });
    const { deprecated: maybeDeprecation, dist } = maybePublished.value;
    if (e.Option.isSome(maybeDeprecation)) return yield* new NotAnAbstract({ reason: deprecatedReason({ name, version, message: maybeDeprecation.value }) });
    return yield* this.fromTarball({ name, version, tarballUrl: dist.tarball });
  }

  *publishedNames(): EffectGen<ReadonlyArray<string>, AbstractUnavailable> {
    const url = `${NPM_LISTING_URL}?${new URLSearchParams({ startkey: JSON.stringify(ABSTRACT_NAME_PREFIX), endkey: JSON.stringify(ABSTRACT_NAME_PREFIX + AFTER_EVERY_NAME), limit: String(LISTING_PAGE) })}`;
    const page = yield* e.pipe(
      this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(url)),
      e.Effect.flatMap(HttpClientResponse.filterStatusOk),
      e.Effect.flatMap(HttpClientResponse.schemaBodyJson(ListingPage)),
      e.Effect.mapError(() => new AbstractUnavailable({ reason: `could not read npm's listing at ${url}` })),
    );
    // The listing is npm's, but the names in it are anyone's: they reach Tab, logs, URLs and a folder's name.
    return [...new Set(page.rows.map(({ id }) => id).filter((name) => isAbstractName(name)))].sort().slice(0, MOST_ABSTRACTS);
  }

  *release({
    name,
    maybeVersion,
  }: {
    readonly name: string;
    readonly maybeVersion: e.Option.Option<string>;
  }): EffectGen<AbstractRelease, AbstractUnavailable | NotAnAbstract> {
    const url = `${NPM_REGISTRY_URL}/${name.replace("/", "%2f")}/${e.Option.getOrElse(maybeVersion, () => "latest")}`;
    const response = yield* e.pipe(this.getDependency(HttpClient.HttpClient).execute(HttpClientRequest.get(url)), e.Effect.mapError(unreachable(url)));
    if (response.status === 404) return yield* new NotAnAbstract({ reason: `npm has no package named ${name}` });
    const unreadable = (problem: string) => new AbstractUnavailable({ reason: `${url} ${problem}` });
    const ok = yield* e.pipe(
      HttpClientResponse.filterStatusOk(response),
      e.Effect.mapError(() => unreadable(`answered ${response.status}`)),
    );
    const body = yield* this.boundedBody({ response: ok, url });
    const document = yield* e.pipe(
      e.Schema.decodeUnknownEffect(e.Schema.fromJsonString(VersionDocument))(body),
      e.Effect.mapError(() => unreadable("answered in an unexpected shape")),
    );
    const { version, deprecated: maybeDeprecation, jive: maybeJive, _npmUser: maybePublisher } = document;
    if (e.Option.isSome(maybeDeprecation)) return yield* new NotAnAbstract({ reason: deprecatedReason({ name, version, message: maybeDeprecation.value }) });
    return {
      name,
      version,
      maybePublisher: e.pipe(
        maybePublisher,
        e.Option.filter((publisher) => e.Option.isNone(publisher.trustedPublisher) && NPM_ACCOUNT.test(publisher.name)),
        e.Option.map((publisher) => publisher.name),
      ),
      maybeReplacements: e.pipe(
        maybeJive,
        e.Option.flatMap((jive) => e.Schema.decodeUnknownOption(PublishedAbstractManifest)({ name, version, jive })),
        e.Option.map((manifest) => manifest.jive.abstract.replacements),
      ),
    };
  }

  *jivesPublisher(): EffectGen<e.Option.Option<string>, AbstractUnavailable> {
    const release = yield* e.Effect.result(e.Effect.gen(() => this.release({ name: PACKAGE_NAME, maybeVersion: e.Option.none() })));
    if (e.Result.isSuccess(release)) return release.success.maybePublisher;
    return yield* new AbstractUnavailable({ reason: `could not tell who publishes ${PACKAGE_NAME}: ${release.failure.reason}` });
  }

  /** The body as text, refused once it passes the limit, before the rest of it is read. */
  private *boundedBody({
    response,
    url,
  }: {
    readonly response: HttpClientResponse.HttpClientResponse;
    readonly url: string;
  }): EffectGen<string, AbstractUnavailable> {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    const failed = (problem: string) => new AbstractUnavailable({ reason: `${url} ${problem}` });
    yield* e.pipe(
      response.stream,
      e.Stream.mapError(() => failed("could not be read")),
      e.Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        if (size > MOST_DOCUMENT_BYTES) return e.Effect.fail(failed(`is longer than ${MOST_DOCUMENT_BYTES} bytes`));
        chunks.push(chunk);
        return e.Effect.void;
      }),
    );
    return Buffer.concat(chunks).toString("utf8");
  }

  private *fromWorkspace({
    name,
    checkout,
    built,
  }: {
    readonly name: string;
    readonly checkout: string;
    readonly built: string;
  }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const read = (file: string) =>
      e.pipe(
        fs.readFileString(file),
        e.Effect.mapError(({ message }) => new AbstractUnavailable({ reason: `cannot read ${file}: ${message}` })),
      );
    const manifestText = yield* read(path.join(built, "package.json"));
    const manifest = yield* decode({ schema: PublishedManifest, text: manifestText, problem: `${built}/package.json ${NOT_AN_ABSTRACT}` });
    const { version } = yield* decode({
      schema: CheckoutManifest,
      text: yield* read(path.join(checkout, "package.json")),
      problem: `${checkout}/package.json has no version`,
    });
    if (manifest.name !== name || !isBuildOfCheckout({ builtVersion: manifest.version, checkoutVersion: version })) {
      return yield* new AbstractUnavailable({
        reason: `the workspace's build of ${name} at ${built} is ${manifest.name} ${manifest.version}, not of its checkout's version ${version}; run \`bun run jive:cicd:build\` in ${checkout}`,
      });
    }
    const templateDir = path.join(built, TEMPLATE_DIRECTORY);
    const entries = yield* e.pipe(
      fs.readDirectory(templateDir, { recursive: true }),
      e.Effect.mapError(({ message }) => new AbstractUnavailable({ reason: `cannot list ${templateDir}: ${message}` })),
    );
    const templateFiles: Array<TemplateFile> = [];
    for (const entry of [...entries].sort()) {
      const file = path.join(templateDir, entry);
      const info = yield* e.pipe(
        fs.stat(file),
        e.Effect.mapError(({ message }) => new AbstractUnavailable({ reason: `cannot read ${file}: ${message}` })),
      );
      if (info.type === "File") templateFiles.push({ path: entry.split(path.sep).join("/"), contents: yield* read(file) });
    }
    return {
      name,
      version,
      replacements: manifest.jive.abstract.replacements,
      templateFiles,
      hasEntrypoint: hasEntrypoint(manifestText),
      source: AbstractSource.Workspace({ directory: built }),
    };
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
    if (!Object.hasOwn(document.versions, latest))
      return yield* new AbstractUnavailable({ reason: `${documentUrl} names ${latest} its latest version but does not list it` });
    return { documentUrl, document };
  }

  private *fromTarball({
    name,
    version,
    tarballUrl,
  }: {
    readonly name: string;
    readonly version: string;
    readonly tarballUrl: string;
  }): EffectGen<Abstract, AbstractUnavailable | NotAnAbstract> {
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

    const maybeManifestFile = e.Array.findFirst(files, (file) => file.path === `${TARBALL_ROOT}package.json`);
    if (e.Option.isNone(maybeManifestFile)) return yield* new NotAnAbstract({ reason: `${tarballUrl} holds no package.json` });
    const manifestText = maybeManifestFile.value.contents;
    const manifest = yield* decode({ schema: PublishedManifest, text: manifestText, problem: `${name}@${version}'s package.json ${NOT_AN_ABSTRACT}` });
    const templatePrefix = `${TARBALL_ROOT}${TEMPLATE_DIRECTORY}/`;
    const templateFiles = files
      .filter((file) => file.path.startsWith(templatePrefix))
      .map((file) => ({ path: file.path.slice(templatePrefix.length), contents: file.contents }))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (templateFiles.length === 0)
      return yield* new NotAnAbstract({ reason: `${name}@${version} has no ${TEMPLATE_DIRECTORY}/: it was not built with jive-abstract-abstraction` });
    return {
      name,
      version,
      replacements: manifest.jive.abstract.replacements,
      templateFiles,
      hasEntrypoint: hasEntrypoint(manifestText),
      source: AbstractSource.Registry({ tarballUrl, tarball }),
    };
  }

  private *exists(file: string): EffectGen<boolean> {
    return yield* e.pipe(
      this.getDependency(e.FileSystem.FileSystem).exists(file),
      e.Effect.catchTag("PlatformError", () => e.Effect.succeed(false)),
    );
  }
}

const NOT_AN_ABSTRACT = "lacks a name, a version or jive.abstract.replacements: the abstract was not built with jive-abstract-abstraction";

function decode<A>({ schema, text, problem }: { readonly schema: e.Schema.Codec<A, string>; readonly text: string; readonly problem: string }) {
  return e.pipe(
    e.Schema.decodeUnknownEffect(schema)(text),
    e.Effect.mapError(() => new NotAnAbstract({ reason: problem })),
  );
}
