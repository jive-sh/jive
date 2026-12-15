import * as e from "effect";
import { OSPlatform } from "jive-abstract-library";
import { TOOL_NAME } from "@/constants";
import { jiveHomePaths } from "@/jive-home";
import { decodeCacheFile } from "@/modules/abstract-releases/impl";
import { createPosition } from "./create-words";
import { REPOSITORY_INPUT, abstractNameForKind } from "./new-package";

// The daemon's getPackage can fetch and run an abstract on a miss, even after a successful listing.
function* cachedInputNames(abstractName: string) {
  const fs = yield* e.FileSystem.FileSystem;
  const { createCacheFile } = jiveHomePaths(yield* (yield* OSPlatform).getHomeDirectory());
  const stat = yield* e.Effect.result(fs.lstat(createCacheFile));
  if (e.Result.isFailure(stat) || stat.success.type !== "File") return [];
  const read = yield* e.Effect.result(fs.readFileString(createCacheFile));
  if (e.Result.isFailure(read)) return [];
  const maybeCache = decodeCacheFile(read.success);
  if (e.Option.isNone(maybeCache)) return [];
  for (const entry of maybeCache.value.packages) {
    if (entry._tag !== "Creatable" || entry.package.name !== abstractName) continue;
    // Only template identifiers belong on the terminal. Choice values are arbitrary package data.
    return entry.package.inputs.map(({ name }) => name)
      .filter(name => name !== REPOSITORY_INPUT && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name));
  }
  return [];
}

/** Leave first-word help to Cli.passThroughCommand and everything after -- to the create parser. */
export function* showCreateKindHelp(words: ReadonlyArray<string>) {
  const createIndex = words[0] === "pkg" ? 1 : 0;
  if (words[createIndex] !== "create") return false;
  const args = words.slice(createIndex + 1);
  const stop = args.findIndex(word => word === "--" || word === "--help" || word === "-h");
  if (stop <= 0 || args[stop] === "--") return false;

  const { kindWords } = createPosition({ typed: args.slice(0, stop), current: args[stop]! });
  const name = abstractNameForKind(kindWords);
  const kind = e.Result.isSuccess(name) ? kindWords.join(" ") : "[<kind…>]";
  const invocation = [TOOL_NAME, ...words.slice(0, createIndex + 1), kind].join(" ");
  const lines = [
    `Usage: ${invocation} [flags]`,
    "",
    "Flags:",
    `  --${REPOSITORY_INPUT} <owner>/<name>   Set the GitHub repository`,
    "  --<template-input> <value>    Supply a template value",
  ];
  const inputs = e.Result.isSuccess(name) ? yield* cachedInputNames(name.success) : [];
  if (inputs.length > 0) {
    lines.push("", "Cached template inputs:");
    for (const input of inputs) lines.push(input === "help" ? "  --help=<value>" : `  --${input} <value>`);
  }
  const stdio = yield* e.Stdio.Stdio;
  yield* e.Stream.run(e.Stream.make(lines.join("\n") + "\n"), stdio.stdout());
  return true;
}
