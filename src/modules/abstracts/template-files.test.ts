import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { builtTemplateFile, renderTemplateAssets } from "./template-files";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const NUL_EJS = new Uint8Array([65, 0, 66]);
const INVALID_UTF8 = new Uint8Array([0xc3, 0x28]);
const LITERAL_EJS_TEXT = new TextEncoder().encode("<%= packageName %>");

describe("builtTemplateFile", () => {
  test("decodes valid UTF-8 .ejs files without NUL bytes and preserves a leading BOM", () => {
    const indexBytes = new TextEncoder().encode("export {};\n");
    const bomBytes = new TextEncoder().encode("\uFEFF<%= packageName %>\n");
    expect(builtTemplateFile({ path: "src/index.ts.ejs", bytes: indexBytes })).toEqual({ path: "src/index.ts.ejs", contents: "export {};\n" });
    expect(builtTemplateFile({ path: "src/bom.txt.ejs", bytes: bomBytes })).toEqual({ path: "src/bom.txt.ejs", contents: "\uFEFF<%= packageName %>\n" });
    expect(builtTemplateFile({ path: "src/view.ejs.ejs", bytes: bomBytes })).toEqual({ path: "src/view.ejs.ejs", contents: "\uFEFF<%= packageName %>\n" });
  });

  test("preserves non-.ejs, NUL-containing .ejs, and invalid UTF-8 .ejs entries as exact bytes", () => {
    expect(builtTemplateFile({ path: "src/icon.png", bytes: PNG })).toEqual({ path: "src/icon.png", contents: PNG });
    expect(builtTemplateFile({ path: "src/literal.txt", bytes: LITERAL_EJS_TEXT })).toEqual({ path: "src/literal.txt", contents: LITERAL_EJS_TEXT });
    expect(builtTemplateFile({ path: "src/nul.ejs", bytes: NUL_EJS })).toEqual({ path: "src/nul.ejs", contents: NUL_EJS });
    expect(builtTemplateFile({ path: "src/invalid.ejs", bytes: INVALID_UTF8 })).toEqual({ path: "src/invalid.ejs", contents: INVALID_UTF8 });
  });
});

describe("renderTemplateAssets", () => {
  test("renders text .ejs templates, strips only the final .ejs suffix, substitutes paths on every entry, and preserves binary bytes", async () => {
    const rendered = await e.Effect.runPromise(
      renderTemplateAssets({
        files: [
          { path: "package.json.ejs", contents: '{ "name": "<%= packageName %>" }' },
          { path: "src/bom.txt.ejs", contents: "\uFEFF<%= packageName %>\n" },
          { path: "src/view.ejs.ejs", contents: "\uFEFF<%= packageName %>\n" },
          { path: "z-assets/{{literal}}/{packageName}/icon.png", contents: PNG },
          { path: "z-assets/{packageName}/literal.txt", contents: LITERAL_EJS_TEXT },
          { path: "z-assets/{packageName}/nul.ejs", contents: NUL_EJS },
          { path: "z-assets/{packageName}/invalid.ejs", contents: INVALID_UTF8 },
        ],
        inputs: { packageName: "gear" },
      }),
    );

    expect(rendered).toEqual([
      { path: "package.json", contents: '{ "name": "gear" }' },
      { path: "src/bom.txt", contents: "\uFEFFgear\n" },
      { path: "src/view.ejs", contents: "\uFEFFgear\n" },
      { path: "z-assets/{literal}/gear/icon.png", contents: PNG },
      { path: "z-assets/gear/literal.txt", contents: LITERAL_EJS_TEXT },
      { path: "z-assets/gear/nul.ejs", contents: NUL_EJS },
      { path: "z-assets/gear/invalid.ejs", contents: INVALID_UTF8 },
    ]);
  });

  test("refuses invalid rendered segments and missing inputs on binary asset paths without leaking a synthetic .ejs suffix", async () => {
    const slashResult = await e.Effect.runPromise(
      e.Effect.result(
        renderTemplateAssets({
          files: [{ path: "z-assets/{packageName}/icon.png", contents: PNG }],
          inputs: { packageName: "@acme/gear" },
        }),
      ),
    );
    expect(e.Result.isFailure(slashResult) && slashResult.failure).toBe(
      'z-assets/{packageName}/icon.png renders to the name "@acme/gear", which is not one file or folder name',
    );

    const missingResult = await e.Effect.runPromise(
      e.Effect.result(
        renderTemplateAssets({
          files: [{ path: "z-assets/{missing}/nul.ejs", contents: NUL_EJS }],
          inputs: {},
        }),
      ),
    );
    expect(e.Result.isFailure(missingResult) && missingResult.failure).toBe(
      "Cannot render the name z-assets/{missing}/nul.ejs: the input missing is not given",
    );
  });
});
