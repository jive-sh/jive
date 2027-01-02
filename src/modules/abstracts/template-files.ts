import * as e from "effect";
import { TEMPLATE_FILE_SUFFIX, renderTemplate } from "jive-abstract-abstraction";
import type { TemplateAsset } from "./interface";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const decodeText = e.Option.liftThrowable((bytes: Uint8Array) => utf8.decode(bytes));

/**
 * Classifies one file read from a built template (`template/`): only a `.ejs` file that is valid UTF-8 with no NUL
 * byte is decoded as a text template (preserving any leading BOM). Non-`.ejs` files, NUL-containing `.ejs` files, and
 * invalid UTF-8 `.ejs` files remain exact bytes so neither their contents nor their `.ejs` suffix are altered.
 */
export function builtTemplateFile(input: { readonly path: string; readonly bytes: Uint8Array }): TemplateAsset {
  if (!input.path.endsWith(TEMPLATE_FILE_SUFFIX) || input.bytes.includes(0)) return { path: input.path, contents: input.bytes };
  return { path: input.path, contents: e.Option.getOrElse(decodeText(input.bytes), () => input.bytes) };
}

/**
 * Renders a built template's text and binary entries with the caller's inputs.
 *
 * Text entries (`string` contents) delegate directly to `jive-abstract-abstraction`'s `renderTemplate`, which strips
 * only the final `.ejs` suffix and renders EJS tags while preserving any leading BOM. Binary entries (`Uint8Array`
 * contents) reuse `renderTemplate` for `{input}` path substitution and path-segment validation while preserving their
 * exact path suffix and bytes until `jive-abstract-abstraction#5` publishes native binary `renderTemplate` support.
 */
export function renderTemplateAssets(input: {
  readonly files: ReadonlyArray<TemplateAsset>;
  readonly inputs: { readonly [inputName: string]: string };
}): e.Effect.Effect<ReadonlyArray<TemplateAsset>, string> {
  return e.Effect.forEach(input.files, (file) =>
    e.Effect.gen(function* () {
      if (typeof file.contents === "string") {
        const rendered = yield* renderTemplate({ files: [{ path: file.path, contents: file.contents }], inputs: input.inputs });
        const maybeFirst = e.Array.head(rendered);
        if (e.Option.isNone(maybeFirst)) return yield* e.Effect.fail(`Cannot render ${file.path}: template renderer returned no output`);
        return maybeFirst.value;
      }
      const syntheticPath = `${file.path}${TEMPLATE_FILE_SUFFIX}`;
      const renderedPathFiles = yield* e.pipe(
        renderTemplate({ files: [{ path: syntheticPath, contents: "" }], inputs: input.inputs }),
        e.Effect.mapError((error) => stripSyntheticSuffix({ error, syntheticPath, originalPath: file.path })),
      );
      const maybeFirst = e.Array.head(renderedPathFiles);
      if (e.Option.isNone(maybeFirst)) return yield* e.Effect.fail(`Cannot render ${file.path}: template renderer returned no output`);
      return { path: maybeFirst.value.path, contents: file.contents };
    }),
  );
}

function stripSyntheticSuffix(input: { readonly error: string; readonly syntheticPath: string; readonly originalPath: string }): string {
  const namePrefix = `Cannot render the name ${input.syntheticPath}:`;
  if (input.error.startsWith(namePrefix)) return `Cannot render the name ${input.originalPath}:${input.error.slice(namePrefix.length)}`;
  const renderPrefix = `${input.syntheticPath} renders to `;
  if (input.error.startsWith(renderPrefix)) return `${input.originalPath} renders to ${input.error.slice(renderPrefix.length)}`;
  return input.error;
}
