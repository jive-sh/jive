import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { canonicalJson, withDependency } from "./server-text";

const parse = e.Schema.decodeSync(e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));

/** The texts are the ones jive-abstract-organization's own functions give for the same input. */
const pin = (text: string, manifest: Readonly<Record<string, unknown>>) => withDependency({ text, manifest, name: "jive-connector-m", version: "1.2.3" });

describe("a package pinned in package.json", () => {
  test("comes in name order, with the file's own indentation and everything else as it was", () => {
    const compact = '{"z":null,"dependencies":{"b":"1","jive-connector-z":"2","@a/b":"3"},"a":[1,{},"é"]}';
    const manifest = parse(compact);
    const pinned = (indentation: string) =>
      [
        "{",
        `${indentation}"z": null,`,
        `${indentation}"dependencies": {`,
        `${indentation.repeat(2)}"@a/b": "3",`,
        `${indentation.repeat(2)}"b": "1",`,
        `${indentation.repeat(2)}"jive-connector-m": "1.2.3",`,
        `${indentation.repeat(2)}"jive-connector-z": "2"`,
        `${indentation}},`,
        `${indentation}"a": [`,
        `${indentation.repeat(2)}1,`,
        `${indentation.repeat(2)}{},`,
        `${indentation.repeat(2)}"é"`,
        `${indentation}]`,
        "}",
        "",
      ].join("\n");
    for (const indentation of ["  ", "    ", "\t"]) expect(pin(`{\n${indentation}"z": null}`, manifest)).toBe(pinned(indentation));
    expect(pin(`{\r\n    "z": null}`, manifest)).toBe(pinned("    "));
    expect(pin(compact, manifest)).toBe(pinned("  "));
  });

  test("starts the dependencies where there are none, as the last field", () => {
    expect(pin("{}", { name: "x" })).toBe('{\n  "name": "x",\n  "dependencies": {\n    "jive-connector-m": "1.2.3"\n  }\n}\n');
  });

  test("is refused when it is there already", () => {
    expect(() => pin("{}", { dependencies: { "jive-connector-m": "1.0.0" } })).toThrow("jive-connector-m is already a dependency");
  });
});

test("a block of npm's is one text whatever order its keys come in, and none is no text", () => {
  expect(canonicalJson(parse('{"b":[{"z":1,"y":null}],"a":"é"}'))).toBe('{"a":"é","b":[{"y":null,"z":1}]}');
  expect(canonicalJson(parse('{ "a": "é", "b": [{ "y": null, "z": 1 }] }'))).toBe('{"a":"é","b":[{"y":null,"z":1}]}');
  expect(canonicalJson({ a: [2, 1] })).toBe('{"a":[2,1]}');
  const { none }: Readonly<Record<string, unknown>> = {};
  expect(canonicalJson(none)).toBe("");
});
