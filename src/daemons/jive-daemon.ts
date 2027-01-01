import * as e from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, autoUpgradeGlobal, exitWhenUninstalled } from "jive-abstract-library";
import { homedir } from "node:os";
import { DAEMON_NAME, PACKAGE_NAME } from "@/constants";
import { holdPidFile, standDownIfAnotherServes, standDownIfStillServedAfter } from "@/daemon-pid-file";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { legacyNativeMessagingDirs, runExtensionDaemon } from "@/modules/extension-daemon/run";
import { DaemonLayer } from "@/modules/runtime";
import { serveSigningAgent } from "@/modules/signing-agent/socket-server";

/**
 * The one Jive daemon. It serves the SSH agent socket (`~/.jive/signing-agent.sock`) and its own API socket
 * (`~/.jive/jive-daemon.sock`), which `jive`, `jive-ssh-sign`, `skill-sync`, and local tools ask, in
 * this process, on one session. The organization server signs with its own key. It
 * refreshes the public completion index and the signed-in user's org catalogs in the background, answering Tab
 * from local snapshots (`modules/completion-cache`). It tells the server which computer this
 * session is on (`modules/machine-check-in`). Starts at login.
 *
 * A source run stands down when this pidfile, or an older `jive-signing-agent` or `jive-extension-daemon` pidfile,
 * names a live process, so it does not remove that process's socket.
 */

const paths = jiveHomePaths(homedir());
/** How long an upgrade gives the daemons jive 0.7.0 ran to exit after their registrations are removed. */
const LEGACY_DAEMON_EXIT_WAIT_MS = 10_000;

standDownIfAnotherServes({ daemonName: DAEMON_NAME, pidFile: paths.daemonPidFile, served: paths.agentSocket });
standDownIfStillServedAfter({ daemonName: "jive-signing-agent", pidFile: paths.agentPidFile, served: paths.agentSocket, waitMs: LEGACY_DAEMON_EXIT_WAIT_MS });
standDownIfStillServedAfter({
  daemonName: "jive-extension-daemon",
  pidFile: paths.extensionDaemonPidFile,
  served: paths.daemonSocket,
  waitMs: LEGACY_DAEMON_EXIT_WAIT_MS,
});

// Takes this daemon's registration away with it if this copy of jive is ever uninstalled.
exitWhenUninstalled();

holdPidFile(paths.daemonPidFile);
// A second copy must stand down before it can start an install. Project dependencies keep their pins.
autoUpgradeGlobal({ packageName: PACKAGE_NAME, maybeCommandPath: e.Option.none() });

BunRuntime.runMain(
  e.pipe(
    e.Effect.gen(function* () {
      const osPlatform = yield* OSPlatform;
      const { os } = yield* osPlatform.getCurrentPlatform();
      const legacyManifestDirs = legacyNativeMessagingDirs({ homeDirectory: yield* osPlatform.getHomeDirectory(), os });
      yield* e.Effect.all(
        [
          serveSigningAgent(paths.agentSocket),
          runExtensionDaemon({ paths, legacyManifestDirs }),
          e.Effect.gen(function* () {
            return yield* (yield* modules.completionCache).watch();
          }),
          e.Effect.gen(function* () {
            return yield* (yield* modules.machineCheckIn).watch();
          }),
        ],
        { concurrency: "unbounded" },
      );
    }),
    e.Effect.andThen(e.Effect.never),
    e.Effect.scoped,
    e.Effect.provide(DaemonLayer),
    e.Effect.provide(OSPlatformImpl.Layer),
    e.Effect.provide(BunServices.layer),
  ),
);
