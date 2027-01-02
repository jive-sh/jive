import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { abstractNameForKind, checkChoiceOptions, checkChoiceValue, newPackageName, parseCreateArguments, pinAbstractDependency } from "./new-package";

describe("abstractNameForKind", () => {
  const kinds = [
    { kindWords: ["library"], name: "jive-abstract-library" },
    { kindWords: ["abstraction"], name: "jive-abstract-abstraction" },
    { kindWords: ["agentic", "workflow"], name: "jive-abstract-agentic-workflow" },
  ];
  test.each(kinds)("resolves $kindWords to $name", ({ kindWords, name }) => {
    expect(abstractNameForKind(kindWords)).toEqual(e.Result.succeed(name));
  });

  const refused = [
    { name: "no words", kindWords: [], message: "name the kind" },
    { name: "a hyphenated word", kindWords: ["agentic-workflow"], message: '"agentic-workflow": each word of a kind' },
    { name: "an uppercase word", kindWords: ["Library"], message: '"Library"' },
  ];
  test.each(refused)("refuses $name", ({ kindWords, message }) => {
    const result = abstractNameForKind(kindWords);
    expect(e.Result.isFailure(result) && result.failure).toContain(message);
  });
});

describe("parseCreateArguments", () => {
  test("takes the words before the first flag as the kind, and each --input value or --input=value after it", () => {
    expect(parseCreateArguments(["agentic", "workflow", "--packageName", "my-flow", "--description=a b=c"])).toEqual(
      e.Result.succeed({
        kindWords: ["agentic", "workflow"],
        flags: { packageName: "my-flow", description: "a b=c" },
      }),
    );
  });

  test("takes whatever follows an --input as its value: another flag, nothing after its =, or several lines", () => {
    expect(parseCreateArguments(["library", "--a", "--b", "--c=", "--d=one\ntwo=three"])).toEqual(
      e.Result.succeed({
        kindWords: ["library"],
        flags: { a: "--b", c: "", d: "one\ntwo=three" },
      }),
    );
  });

  test("takes no flags as asking for every input", () => {
    expect(parseCreateArguments(["library"])).toEqual(e.Result.succeed({ kindWords: ["library"], flags: {} }));
  });

  const refused = [
    { name: "a flag without a value", args: ["library", "--packageName"], message: "--packageName needs a value" },
    { name: "a flag given twice", args: ["library", "--packageName", "a", "--packageName=b"], message: "--packageName is given twice" },
    { name: "a word after the flags", args: ["library", "--packageName", "a", "extra"], message: 'expected a --<input> flag, got "extra"' },
    { name: "a flag with no name", args: ["library", "--"], message: 'expected a --<input> flag, got "--"' },
    { name: "a value with no name", args: ["library", "--=a"], message: 'expected a --<input> flag, got "--=a"' },
    { name: "a flag given again without a value", args: ["library", "--packageName", "a", "--packageName"], message: "--packageName needs a value" },
  ];
  test.each(refused)("refuses $name", ({ args, message }) => {
    const result = parseCreateArguments(args);
    expect(e.Result.isFailure(result) && result.failure).toContain(message);
  });
});

describe("newPackageName", () => {
  test("reads the name from the rendered package.json", () => {
    expect(newPackageName([{ path: "package.json", contents: '{ "name": "@acme/my-lib" }' }])).toEqual(e.Result.succeed("@acme/my-lib"));
  });

  test.each([
    { name: "a name npm refuses", contents: '{ "name": "My Lib" }', message: '"My Lib" is not an npm package name' },
    { name: "a name that leaves packages/", contents: '{ "name": "../escape" }', message: "is not an npm package name" },
    { name: "no name", contents: "{}", message: "renders without a name" },
  ])("refuses $name", ({ contents, message }) => {
    const result = newPackageName([{ path: "package.json", contents }]);
    expect(e.Result.isFailure(result) && result.failure).toContain(message);
  });

  test("refuses a template with a binary package.json", () => {
    const result = newPackageName([{ path: "package.json", contents: new Uint8Array([137, 80, 78, 71]) }]);
    expect(e.Result.isFailure(result) && result.failure).toContain("renders without a name");
  });

  test("refuses a template with no package.json at its root", () => {
    expect(newPackageName([{ path: "src/package.json", contents: '{ "name": "my-lib" }' }])).toEqual(e.Result.fail("the template has no package.json"));
  });
});

test("pinAbstractDependency pins the abstract wherever package.json depends on it, and leaves other files alone", () => {
  const files = pinAbstractDependency({
    abstractName: "jive-abstract-library",
    version: "0.15.0",
    files: [
      { path: "package.json", contents: JSON.stringify({ name: "my-lib", devDependencies: { "jive-abstract-library": "0.14.1", typescript: "^5.9.3" } }) },
      { path: "src/package.json", contents: '{ "devDependencies": { "jive-abstract-library": "0.1.0" } }' },
      { path: "assets/icon.png", contents: new Uint8Array([137, 80, 78, 71]) },
    ],
  });
  expect(files.map(({ path, contents }) => ({ path, contents: typeof contents === "string" ? JSON.parse(contents) : contents }))).toEqual([
    { path: "package.json", contents: { name: "my-lib", devDependencies: { "jive-abstract-library": "0.15.0", typescript: "^5.9.3" } } },
    { path: "src/package.json", contents: { devDependencies: { "jive-abstract-library": "0.1.0" } } },
    { path: "assets/icon.png", contents: new Uint8Array([137, 80, 78, 71]) },
  ]);
});

test("pinAbstractDependency writes package.json with two spaces, keeping its keys, their order and what it doesn't know", () => {
  const written = pinAbstractDependency({
    abstractName: "jive-abstract-library",
    version: "0.15.0",
    files: [
      {
        path: "package.json",
        contents:
          '{"private":true,"dependencies":["jive-abstract-library"],"jive":{"provisionWithJive":null,"daemons":[]},"devDependencies":{"b":"1","jive-abstract-library":"0.14.1","a":"2"},"name":"my-lib"}',
      },
    ],
  }).map(({ contents }) => contents);
  expect(written.join()).toBe(`{
  "private": true,
  "dependencies": [
    "jive-abstract-library"
  ],
  "jive": {
    "provisionWithJive": null,
    "daemons": []
  },
  "devDependencies": {
    "b": "1",
    "jive-abstract-library": "0.15.0",
    "a": "2"
  },
  "name": "my-lib"
}
`);
});

test.each([
  { name: "one that doesn't depend on the abstract", contents: '{ "dependencies": null, "name": "my-lib" }' },
  { name: "one that is no JSON object", contents: "[]" },
  { name: "one that is no JSON", contents: "{" },
])("pinAbstractDependency leaves a package.json as it is: $name", ({ contents }) => {
  const files = [{ path: "package.json", contents }];
  expect(pinAbstractDependency({ abstractName: "jive-abstract-library", version: "0.15.0", files })).toEqual(files);
});

describe("checkChoiceOptions", () => {
  test("takes the options as the abstract computed them", () => {
    expect(checkChoiceOptions({ inputName: "license", options: ["MIT", "Apache-2.0"] })).toEqual(e.Result.succeed(["MIT", "Apache-2.0"]));
  });

  test.each([
    { name: "no options", options: [], message: "offers no options for license" },
    { name: "an empty option", options: ["MIT", ""], message: "offers an empty option for license" },
    { name: "an option given twice", options: ["MIT", "ISC", "MIT", "ISC", "MIT"], message: 'offers "MIT", "ISC" more than once for license' },
  ])("refuses $name", ({ options, message }) => {
    expect(checkChoiceOptions({ inputName: "license", options })).toEqual(e.Result.fail(message));
  });
});

describe("checkChoiceValue", () => {
  test("takes one of the options, exactly as written", () => {
    expect(checkChoiceValue({ options: ["MIT", "Apache-2.0"], value: "Apache-2.0" })).toEqual(e.Result.succeed("Apache-2.0"));
  });

  test.each([
    { name: "a value that is no option", value: "GPL" },
    { name: "an option written in another case", value: "mit" },
    { name: "an option's number", value: "1" },
  ])("refuses $name, naming the options", ({ value }) => {
    expect(checkChoiceValue({ options: ["MIT", "Apache-2.0"], value })).toEqual(
      e.Result.fail(`${JSON.stringify(value)} is not one of its options: MIT, Apache-2.0`),
    );
  });
});
