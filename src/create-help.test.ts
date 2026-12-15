import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { Cli, OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { version } from "../package.json";
import { PACKAGE_NAME, TOOL_NAME } from "@/constants";
import { BadArgumentError } from "@/errors";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { AbstractCreateCodeImpl } from "@/modules/abstract-create-code/impl";
import { AbstractsImpl } from "@/modules/abstracts/impl";
import { fileIdentity } from "@/modules/caller-chain/peer-program";
import { ThroughDaemonCreateCacheImpl } from "@/modules/create-cache/through-daemon";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { ModulesLayer } from "@/modules/runtime";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { jive } from "@/program";
import { platformWithHome } from "@/test-platform";

const root = path.resolve(import.meta.dir, "..");
const commands = [{ command: "pkg create" }, { command: "create" }];
const kinds = ["library", "agentic workflow"];
const cache = JSON.stringify({
  format: 2,
  packages: [{
    _tag: "Creatable",
    package: {
      name: "jive-abstract-agentic-workflow", version: "1.0.0", hasCreateCode: true,
      inputs: [
        { name: "packageName", input: { _tag: "FreeText" } },
        { name: "license", input: { _tag: "Choice", options: ["MIT", "ISC"] } },
        { name: "bad\ninput", input: { _tag: "FreeText" } },
      ],
    },
  }],
});

function expectHelp({ stdout, command, kind }: { stdout: string; command: string; kind: string }) {
  expect(stdout).toStartWith(`Usage: jive ${command} ${kind} [flags]\n`);
  expect(stdout).toContain("--repository <owner>/<name>");
  expect(stdout).toContain("--<template-input> <value>");
  expect(stdout).not.toContain("bad\ninput");
  expect(stdout).not.toContain("private-value");
}

// Exercise the command tree directly. Any workspace, prompt, daemon, registry or code load fails the test.
test.each(commands)("$command shows kind help without running create", ({ command }) =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ directory: path.join(root, "node_modules"), prefix: "create-help-" });
    const paths = jiveHomePaths(home);
    const run = (args: ReadonlyArray<string>) => {
      const output: string[] = [];
      return e.pipe(
        Cli.run(jive, { version }),
        e.Effect.provide(e.Layer.mergeAll(
          ToolStateImpl.mockLayer(), TerminalPromptImpl.mockLayer(), ThroughDaemonCreateCacheImpl.mockLayer(),
          DaemonClientImpl.mockLayer(), AbstractsImpl.mockLayer(), AbstractCreateCodeImpl.mockLayer(),
        )),
        e.Effect.provide(ModulesLayer),
        e.Effect.provide(platformWithHome(home)),
        e.Effect.provide(e.Stdio.layerTest({
          args: e.Effect.succeed([...command.split(" "), ...args]),
          stdout: () => e.Sink.forEach((chunk: string | Uint8Array) => e.Effect.sync(() => { output.push(String(chunk)); })),
        })),
        e.Effect.map(() => output.join("")),
      );
    };
    expect(yield* run(["--help"])).toStartWith(`Usage: jive ${command} [<arguments>…]\n`);
    for (const kind of kinds) {
      const stdout = yield* run([...kind.split(" "), "--help"]);
      expectHelp({ stdout, command, kind });
      expect(stdout).not.toContain("Cached template inputs");
    }
    yield* fs.makeDirectory(paths.jiveHome);
    yield* fs.writeFileString(paths.createCacheFile, cache);
    const stdout = yield* run(["agentic", "workflow", "--repository", "acme/widgets", "--name=private-value", "-h"]);
    expectHelp({ stdout, command, kind: "agentic workflow" });
    expect(stdout).toContain("--packageName <value>");
    expect(stdout).toContain("--license <value>");
    expect(yield* run(["library", "--help"])).not.toContain("--license");
    yield* fs.writeFileString(paths.createCacheFile, "{");
    expectHelp({ stdout: yield* run(["library", "--help"]), command, kind: "library" });
    expect(yield* fs.readFileString(paths.createCacheFile)).toBe("{");

    const separated = yield* e.Effect.result(run(["library", "--", "--help"]));
    expect(e.Result.isFailure(separated) && separated.failure).toBeInstanceOf(BadArgumentError);
    const literal = yield* e.Effect.result(run(["library", "--name=--help", "--repository"]));
    expect(e.Result.isFailure(literal) && literal.failure).toEqual(new BadArgumentError({ argument: "arguments", reason: "--repository needs a value" }));
  }), e.Effect.scoped, e.Effect.provide(BunServices.layer))));

test.skipIf(process.env["CI"] !== "true" || process.platform !== "darwin")("source and installed create help work offline outside a workspace on first use", () =>
  e.Effect.runPromise(e.pipe(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const os = yield* OSPlatform;
    const scratch = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({
      directory: process.env["RUNNER_TEMP"] ?? path.dirname(root), prefix: "create-help-",
    }));
    const home = path.join(scratch, "home");
    yield* fs.makeDirectory(home);
    expect(yield* (yield* modules.toolState).findWorkspaceRoot(home)).toEqual(e.Option.none());
    const install = path.join(scratch, "install");
    const platform = process.platform + "-" + process.arch;
    const dependency = path.join(install, "node_modules", PACKAGE_NAME + "-" + platform);
    yield* fs.copy(path.join(root, "dist", "base"), install);
    yield* fs.makeDirectory(path.dirname(dependency), { recursive: true });
    yield* fs.copy(path.join(root, "dist", platform), dependency);
    const setup = yield* os.spawnProcess({
      command: process.execPath, args: [path.join(install, "postinstall.cjs"), "--repair-only"],
      cwd: install, env: { HOME: scratch, CI: "true", PATH: process.env["PATH"], TMPDIR: scratch }, timeoutMs: 20_000,
    });
    expect(setup.exitCode, setup.stderr).toBe(0);
    const bin = path.join(install, "bin");
    const executable = path.join(bin, TOOL_NAME);
    expect(fileIdentity(executable)).toEqual(fileIdentity(path.join(dependency, "multi-call-binary")));

    // The audit runs on macOS. Omit CI so first-run completion would change this fresh home.
    const run = (argv: ReadonlyArray<string>) => os.spawnProcess({
      command: "/usr/bin/sandbox-exec", args: ["-p", "(version 1)(allow default)(deny network*)", ...argv],
      cwd: home, env: { HOME: home, TMPDIR: scratch, PATH: bin, SHELL: "/bin/zsh", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdin: "ignore", timeoutMs: 10_000,
    });
    const source = [process.execPath, path.join(import.meta.dir, "entrypoints", "jive.ts")];
    for (const argv of [[executable], source]) {
      for (const { command } of commands) {
        for (const kind of kinds) {
          const result = yield* run([...argv, ...command.split(" "), ...kind.split(" "), "--help"]);
          expect(result.exitCode, result.stderr).toBe(0);
          expect(result.stderr).toBe("");
          expectHelp({ stdout: result.stdout, command, kind });
          expect(yield* fs.readDirectory(home)).toEqual([]);
        }
      }
    }
    const paths = jiveHomePaths(home);
    yield* fs.makeDirectory(paths.jiveHome);
    yield* fs.writeFileString(paths.createCacheFile, cache);
    const result = yield* run([executable, "pkg", "create", "agentic", "workflow", "--help"]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("--packageName <value>");
    expect(result.stdout).toContain("--license <value>");
    expect(yield* fs.readFileString(paths.createCacheFile)).toBe(cache);
  }), e.Effect.scoped, e.Effect.provide(ToolStateImpl.Layer), e.Effect.provide(OSPlatformImpl.Layer), e.Effect.provide(BunServices.layer))), 90_000);
