import * as e from "effect";
import type { Module } from "@/modules";
import type { JiveHomePaths } from "@/jive-home";
import { privilegedRoleOf } from "@/modules/caller-chain/peer-program";
import { prepareDaemonDirectory } from "@/private-daemon-directory";
import { registerNativeHost } from "./native-messaging/host-registration";
import { serveExtensionDaemon } from "./socket-server";

/**
 * Starts the extension daemon: registers the native host with Chrome in `manifestDirs`, then answers the extension on
 * the daemon's socket until the scope closes. The daemon entrypoint and the tests each choose the directories.
 */
export const runExtensionDaemon = (input: {
  readonly paths: JiveHomePaths;
  readonly manifestDirs: ReadonlyArray<string>;
  readonly identifyPrivilegedPeer?: typeof privilegedRoleOf;
}): e.Effect.Effect<void, string, Module.extensionDaemon | e.FileSystem.FileSystem | e.Scope.Scope> =>
  e.Effect.gen(function* () {
    yield* e.Effect.try({
      try: () => prepareDaemonDirectory(input.paths.jiveHome),
      catch: (error) => `could not secure ${input.paths.jiveHome}: ${String(error)}`,
    });
    const registered = yield* registerNativeHost({ paths: input.paths, manifestDirs: input.manifestDirs });
    yield* e.Effect.log(registered.length === 0
      ? `No Chrome or Chromium found in ${input.manifestDirs.join(", ") || "(no directories for this OS)"}; the Jive extension can't reach this daemon`
      : `Native host registered for the Jive extension in ${registered.join(", ")}`);
    yield* serveExtensionDaemon(input.paths.privilegedSocket, input.identifyPrivilegedPeer ?? privilegedRoleOf);
    yield* serveExtensionDaemon(input.paths.daemonSocket);
  });
