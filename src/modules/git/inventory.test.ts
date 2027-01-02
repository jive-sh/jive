import { expect, test } from "bun:test";
import * as e from "effect";
import { RepoIdentifier } from "@/modules/tool-state/repo-identifier";
import { gitlinksOf } from "./inventory";

const commit = "1".repeat(40);
const index = "160000 " + commit + " 0\tpackages/two words\0";
const location = "submodule.package.path\npackages/two words\0";
const url = "submodule.package.url\ngit@github.com:acme/widget.git\0";
const config = location + url;

test("the gitlink supplies the revision, even when the module name differs from its path", () => {
  const other = "submodule.unstaged.path\nother\0submodule.unstaged.url\nhttps://github.com/example/unstaged\0";
  expect(gitlinksOf({ index, config: config + other })).toEqual(
    e.Option.some([{ name: "package", path: "packages/two words", repo: new RepoIdentifier("acme", "widget"), commit }]),
  );
});

test.each([
  { name: "zero commit", index: index.replace(commit, "0".repeat(40)), config },
  { name: "abbreviated commit", index: index.replace(commit, "abc123"), config },
  { name: "unsafe module name", index, config: config.replaceAll(".package.", ".../other.") },
  { name: "embedded credentials", index, config: config.replace("git@github.com:", "https://user@github.com/") },
  { name: "missing URL", index, config: location },
  { name: "duplicate URL", index, config: config + url },
  { name: "duplicate path", index, config: config + "submodule.other.path\npackages/two words\0" },
  { name: "missing entry", index, config: "" },
  { name: "unsupported host", index, config: config.replace("github.com", "example.org") },
  { name: "conflicted gitlink", index: index.replace(" 0\t", " 2\t"), config },
  { name: "truncated index", index: index.slice(0, -1), config },
  { name: "truncated config", index, config: config.slice(0, -1) },
  { name: "unsafe path", index: index.replace("packages/", "../"), config: config.replace("packages/", "../") },
])("inventory refuses a $name", ({ index, config }) => {
  expect(gitlinksOf({ index, config })).toEqual(e.Option.none());
});
