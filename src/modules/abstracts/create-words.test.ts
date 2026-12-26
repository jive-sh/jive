import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { CreatablePackage } from "@/modules/create-cache/schema";
import { createPosition, inputCandidates, listingLine, nextKindWords, type CreatePosition } from "./create-words";

const read = e.Schema.decodeUnknownSync(CreatablePackage);
const licensed = read({
  name: "jive-abstract-agentic-workflow",
  version: "1.0.0",
  inputs: [
    { name: "packageName", input: { _tag: "FreeText" } },
    { name: "license", input: { _tag: "Choice", options: ["MIT", "ISC"] } },
  ],
  hasCreateCode: true,
});
const strangers = read({ name: "jive-abstract-library", version: "2.0.0", inputs: [], hasCreateCode: true, otherPublisher: "mallory" });

describe("createPosition", () => {
  test.each([
    { name: "words", typed: ["agentic"], current: "", position: { _tag: "Kind", kindWords: ["agentic"] } },
    { name: "a flag being typed", typed: ["agentic"], current: "--", position: { _tag: "Inputs", kindWords: ["agentic"], flagWords: [] } },
    {
      name: "a flag given",
      typed: ["agentic", "--license", "MIT"],
      current: "",
      position: { _tag: "Inputs", kindWords: ["agentic"], flagWords: ["--license", "MIT"] },
    },
  ] satisfies ReadonlyArray<{ name: string; typed: ReadonlyArray<string>; current: string; position: CreatePosition }>)(
    "$name",
    ({ typed, current, position }) => {
      expect(createPosition({ typed, current })).toEqual(position);
    },
  );
});

test.each([
  { kindWords: [], next: ["agentic", "library"] },
  { kindWords: ["agentic"], next: ["workflow"] },
  { kindWords: ["agentic", "workflow"], next: [] },
  { kindWords: ["workflow"], next: [] },
])("$kindWords can be followed by $next", ({ kindWords, next }) => {
  expect(nextKindWords({ packages: [licensed, strangers, licensed], kindWords })).toEqual(next);
});

test.each([
  { flagWords: [], offered: ["--packageName", "--license", "--repository"] },
  { flagWords: ["--license"], offered: ["MIT", "ISC"] },
  { flagWords: ["--packageName"], offered: [] },
  { flagWords: ["--unknown"], offered: [] },
  { flagWords: ["--license=MIT"], offered: ["--packageName", "--repository"] },
  { flagWords: ["--packageName", "--license"], offered: ["--license", "--repository"] },
  { flagWords: ["stray", "--packageName", "gear", "--license"], offered: ["MIT", "ISC"] },
])("after $flagWords, Tab offers $offered", ({ flagWords, offered }) => {
  expect(inputCandidates({ cached: licensed, flagWords, current: "" })).toEqual(offered);
});

test("a package's line names its inputs, and who published it when that isn't Jive", () => {
  expect(listingLine(licensed)).toBe(
    "agentic workflow (jive-abstract-agentic-workflow 1.0.0): --packageName <text> --license <MIT|ISC> --repository <owner>/<name>",
  );
  expect(listingLine(strangers)).toBe("library (jive-abstract-library 2.0.0, published by npm account mallory, not Jive's): --repository <owner>/<name>");
});
