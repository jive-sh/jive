import * as e from "effect";
import * as path from "node:path";
import type { Module } from "@/modules";
import type { JiveHomePaths } from "@/jive-home";
import { serveExtensionDaemon, verifyCommand, type VerifyCommand } from "./socket-server";

/** Manifest filename written by earlier versions of `jive-daemon` for Chrome/Chromium native messaging. */
export const LEGACY_NATIVE_HOST_MANIFEST_FILENAME = "sh.jive.daemon.json";

/** Source-run launcher filename written by earlier versions of `jive-daemon`. */
const LEGACY_NATIVE_HOST_LAUNCHER_FILENAME = "jive-native-host-from-source";

/** The per-user Chrome and Chromium native-messaging manifest directories earlier versions of `jive-daemon` wrote to. */
export function legacyNativeMessagingDirs(input: { readonly homeDirectory: string; readonly os: string }): ReadonlyArray<string> {
  if (input.os === "darwin") {
    return ["Google/Chrome", "Chromium"].map((browser) => path.join(input.homeDirectory, "Library", "Application Support", browser, "NativeMessagingHosts"));
  }
  if (input.os === "linux") {
    return ["google-chrome", "chromium"].map((browser) => path.join(input.homeDirectory, ".config", browser, "NativeMessagingHosts"));
  }
  return [];
}

/**
 * Best-effort, non-fatal cleanup of stale Chrome/Chromium native-messaging host manifests (`sh.jive.daemon.json`) and
 * source-run launcher left behind by earlier versions of `jive-daemon`. Never creates directories and never fails
 * daemon startup.
 */
export function cleanupLegacyNativeHostFiles(input: {
  readonly paths: JiveHomePaths;
  readonly manifestDirs: ReadonlyArray<string>;
}): e.Effect.Effect<ReadonlyArray<string>, never, e.FileSystem.FileSystem> {
  return e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const targets = [
      ...input.manifestDirs.map((dir) => path.join(dir, LEGACY_NATIVE_HOST_MANIFEST_FILENAME)),
      path.join(input.paths.jiveHome, LEGACY_NATIVE_HOST_LAUNCHER_FILENAME),
    ];
    const removed: Array<string> = [];
    for (const target of targets) {
      const outcome = yield* e.Effect.result(fs.remove(target));
      if (e.Result.isSuccess(outcome)) {
        removed.push(target);
      } else if (outcome.failure.reason._tag !== "NotFound") {
        yield* e.Effect.logWarning(`Could not remove stale native-messaging host file ${target}: ${outcome.failure.message}`);
      }
    }
    return removed;
  });
}

/**
 * Starts the daemon API socket: ensures `~/.jive` exists, performs best-effort cleanup of stale native-messaging
 * host files left behind by earlier versions, and answers local socket clients until the scope closes.
 */
export const runExtensionDaemon = (
  input: {
    readonly paths: JiveHomePaths;
    readonly legacyManifestDirs: ReadonlyArray<string>;
  },
  verify: VerifyCommand = verifyCommand,
): e.Effect.Effect<void, string, Module.extensionDaemon | e.FileSystem.FileSystem | e.Scope.Scope> =>
  e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    yield* e.pipe(
      fs.makeDirectory(input.paths.jiveHome, { recursive: true, mode: 0o700 }),
      e.Effect.mapError((error) => `could not create ${input.paths.jiveHome}: ${error.message}`),
    );
    const removed = yield* cleanupLegacyNativeHostFiles({
      paths: input.paths,
      manifestDirs: input.legacyManifestDirs,
    });
    if (removed.length > 0) {
      yield* e.Effect.log(`Removed stale native-messaging host files: ${removed.join(", ")}`);
    }
    yield* serveExtensionDaemon(input.paths.daemonSocket, verify);
  });
