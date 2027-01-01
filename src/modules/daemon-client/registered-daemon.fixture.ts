import * as e from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { OSPlatformImpl } from "jive-abstract-library";
import { homedir } from "node:os";
import { holdPidFile } from "@/daemon-pid-file";
import { jiveHomePaths } from "@/jive-home";
import { runExtensionDaemon } from "@/modules/extension-daemon/run";
import { DaemonLayer } from "@/modules/runtime";
import { serveSigningAgent } from "@/modules/signing-agent/socket-server";

// Serve the real sockets with an empty home, without starting network and update jobs in the test.
const paths = jiveHomePaths(homedir());
holdPidFile(paths.daemonPidFile);
// A SIGKILL leaves both socket paths behind. Only this generation can signal that both listeners are bound.
const markReady = e.Effect.gen(function* () {
  yield* (yield* e.FileSystem.FileSystem).writeFileString(`${paths.daemonPidFile}.ready`, String(process.pid));
});
BunRuntime.runMain(
  e.pipe(
    e.Effect.all([serveSigningAgent(paths.agentSocket), runExtensionDaemon({ paths, legacyManifestDirs: [] })], { concurrency: "unbounded" }),
    e.Effect.andThen(markReady),
    e.Effect.andThen(e.Effect.never),
    e.Effect.scoped,
    e.Effect.provide(DaemonLayer),
    e.Effect.provide(OSPlatformImpl.Layer),
    e.Effect.provide(BunServices.layer),
  ),
);
