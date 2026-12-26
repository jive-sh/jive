import { expect, test } from "bun:test";
import * as e from "effect";
import { CreatablePackage } from "./schema";

/**
 * jive-daemon keeps these in `~/.jive/create-cache.json` and answers them on its socket, where a jive of another version
 * reads them, so each must be written back as it was read.
 */
const Line = e.Schema.fromJsonString(CreatablePackage);

test.each([
  {
    name: "a package jive's own npm account published",
    line: '{"name":"jive-abstract-widget","version":"1.0.0","inputs":[{"name":"packageName","input":{"_tag":"FreeText"}},{"name":"license","input":{"_tag":"Choice","options":["MIT","ISC"]}}],"hasCreateCode":true}',
  },
  {
    name: "one another account published",
    line: '{"name":"jive-abstract-widget","version":"1.0.0","inputs":[],"hasCreateCode":false,"otherPublisher":"mallory"}',
  },
])("$name is written back as it was read", ({ line }) => {
  expect(e.Schema.encodeSync(Line)(e.Schema.decodeUnknownSync(Line)(line))).toBe(line);
});

test("an empty publisher is no package", () => {
  const line = '{"name":"jive-abstract-widget","version":"1.0.0","inputs":[],"hasCreateCode":false,"otherPublisher":""}';
  expect(e.Option.isNone(e.Schema.decodeUnknownOption(Line)(line))).toBe(true);
});
