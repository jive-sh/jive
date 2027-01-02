import { expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatformImpl, type SpawnProcessInput } from "jive-abstract-library";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BadPreconditionsError } from "@/errors";
import { modules } from "@/modules";
import { CommandEchoImpl } from "@/modules/command-echo/impl";
import { BunImpl } from "./impl";

// An audit labelled windows-x64 must execute this case on Windows.
test.skipIf(process.platform !== "win32" && !e.Option.contains(e.Option.fromUndefinedOr(process.env["JIVE_BUILD_TARGET"]), "windows-x64"))(
  "unload keeps the original junction on refusal or restores its target after a late failure",
  async () => {
    expect(process.platform).toBe("win32");
    const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "jive-unlink-")));
    try {
      const checkout = path.join(root, "source");
      const app = path.join(root, "app");
      const link = path.join(app, "node_modules", "source");
      const manifest = (directory: string) => path.join(directory, "package.json");
      const source = JSON.stringify({ name: "source", version: "2.0.0" });
      const published = JSON.stringify({ name: "source", version: "1.0.0" });
      const consumer = JSON.stringify({ name: "app", dependencies: { source: "1.0.0" } });

      mkdirSync(checkout);
      mkdirSync(path.dirname(link), { recursive: true });
      writeFileSync(manifest(checkout), source);
      writeFileSync(manifest(app), consumer);
      symlinkSync(checkout, link, "junction");
      const original = readlinkSync(link);
      const ino = lstatSync(link).ino;
      const events: Array<string> = [];
      let maybePreparation = e.Option.none<string>();
      let maybeBackup = e.Option.none<string>();

      const host = OSPlatformImpl.mockLayer({
        *getCurrentDirectory() {
          return root;
        },
        *spawnProcess(input: SpawnProcessInput) {
          expect(input.command).toBe("bun");
          expect(input.args).toEqual(["install", "--ignore-scripts", "--linker=hoisted"]);
          const prepared = e.Option.getOrThrow(input.maybeCwd);
          maybePreparation = e.Option.some(prepared);
          expect(path.dirname(prepared)).toBe(app);
          expect(path.basename(prepared)).toMatch(/^\.jive-prepare-/);
          const installed = path.join(prepared, "node_modules", "source");
          mkdirSync(installed);
          writeFileSync(manifest(installed), published);
          events.push("install");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      const files = e.pipe(
        e.Layer.effect(
          e.FileSystem.FileSystem,
          e.Effect.gen(function* () {
            const fs = yield* e.FileSystem.FileSystem;
            return {
              ...fs,
              symlink(target: string, to: string) {
                if (!e.Option.exists(maybePreparation, (dir) => to === path.join(dir, "restore-check"))) return fs.symlink(target, to);
                expect(target).toBe(original);
                return e.Effect.gen(function* () {
                  const result = yield* e.Effect.result(fs.symlink(target, to));
                  if (e.Result.isFailure(result)) {
                    events.push(result.failure.reason._tag);
                    return yield* e.Effect.fail(result.failure);
                  }
                  events.push("allowed");
                });
              },
              rename(from: string, to: string) {
                if (from === link && path.basename(to) === "original") {
                  maybeBackup = e.Option.some(to);
                  events.push("displace");
                } else if (from === link) {
                  const backup = e.Option.getOrThrow(maybeBackup);
                  expect(to).toBe(path.join(path.dirname(backup), "rollback"));
                  events.push("park");
                }
                return fs.rename(from, to);
              },
            };
          }),
        ),
        e.Layer.provide(BunServices.layer),
      );

      const late = new BadPreconditionsError({
        cause: "Simulated checkout removal failure",
        fix: "Keep the checkout",
      });
      const error = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const bun = yield* modules.bun;
            return yield* bun.unlinkPackage({
              repositories: [checkout, app],
              packageDirectory: checkout,
              *removeCheckout() {
                const backup = e.Option.getOrThrow(maybeBackup);
                expect(lstatSync(backup).ino).toBe(ino);
                expect(readlinkSync(backup)).toBe(original);
                expect(lstatSync(link).isDirectory()).toBe(true);
                expect(readFileSync(manifest(link), "utf8")).toBe(published);
                events.push("remove");
                return yield* late;
              },
            });
          }),
          e.Effect.provide(BunImpl.Layer),
          e.Effect.provide(CommandEchoImpl.Layer),
          e.Effect.provide(host),
          e.Effect.provide(files),
          e.Effect.provide(BunServices.layer),
          e.Effect.flip,
        ),
      );

      if (events.includes("PermissionDenied")) {
        expect(events).toEqual(["install", "PermissionDenied"]);
        expect(error instanceof BadPreconditionsError && error.cause).toContain("restore the dependency link");
        expect(error instanceof BadPreconditionsError && error.fix).toContain("symlink permissions");
        expect(lstatSync(link).ino).toBe(ino);
      } else {
        expect(events).toEqual(["install", "allowed", "displace", "remove", "park"]);
        expect(error).toBe(late);
      }
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(original);
      expect(realpathSync.native(link)).toBe(checkout);
      expect(readFileSync(manifest(link), "utf8")).toBe(source);
      expect(readFileSync(manifest(app), "utf8")).toBe(consumer);
      expect(readdirSync(path.dirname(link))).toEqual(["source"]);
      expect(readdirSync(app).sort()).toEqual(["node_modules", "package.json"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
