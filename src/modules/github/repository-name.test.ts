import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { parseRepositoryName } from "./repository-name";

describe("parseRepositoryName", () => {
  const taken = [
    { text: "acme/widget", owner: "acme", name: "widget" },
    { text: "Acme-Corp/anything.at_all", owner: "Acme-Corp", name: "anything.at_all" },
  ];
  test.each(taken)("takes $text as owner $owner and name $name, imposing no naming rule", ({ text, owner, name }) => {
    expect(parseRepositoryName(text)).toEqual(e.Result.succeed({ owner, name }));
  });

  const refused = [
    { name: "no owner", text: "widget" },
    { name: "an empty owner", text: "/widget" },
    { name: "an empty name", text: "acme/" },
    { name: "a third part", text: "acme/widget/extra" },
    { name: "nothing at all", text: "" },
  ];
  test.each(refused)("refuses $name", ({ text }) => {
    expect(parseRepositoryName(text)).toEqual(e.Result.fail("is <owner>/<name>, e.g. acme/widget"));
  });
});
