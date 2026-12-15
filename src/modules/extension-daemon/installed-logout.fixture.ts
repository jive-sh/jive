import { BunServices } from "@effect/platform-bun";
import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { FileKeyStore } from "@/modules/machine-identity/key-stores";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { ExtensionDaemonImpl } from "./impl";
import type { IExtensionDaemon } from "./interface";
import { RequestEnvelope } from "./protocol";
import { serveExtensionDaemon } from "./socket-server";

// Run only the API socket. The full daemon also polls npm and checks this device in with Jive.
const home = homedir();
if (process.env["CI"] !== "true" || home !== process.cwd() || path.dirname(process.execPath) !== path.join(home, "bin") ||
    path.dirname(home) !== realpathSync(path.resolve(import.meta.dir, "../../../node_modules")) || !path.basename(home).startsWith("jl-")) {
  throw new Error("The logout fixture must run from its private installation and home");
}
const layer = e.pipe(
  ExtensionDaemonImpl.Layer,
  e.Layer.provideMerge(WatchedCreateCacheImpl.mockLayer({})),
  e.Layer.provideMerge(NpmCredentialPosterNotDecidedImpl.Layer),
  e.Layer.provideMerge(MachineSignInImpl.Layer),
  e.Layer.provideMerge(MachineIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(JiveServerImpl.mockLayer({})),
  e.Layer.provideMerge(OSPlatformImpl.Layer),
  e.Layer.provideMerge(BunServices.layer),
);

const decodeRequest = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope));
const exchanges: Array<{
  readonly cli: boolean; readonly host: boolean; readonly request: string; readonly response: string; readonly matched: boolean;
  readonly sshKeyCacheCleared?: boolean;
}> = [];
await e.Effect.runPromise(e.pipe(
  e.Effect.gen(function* () {
    const paths = jiveHomePaths(home);
    // Use the file store directly so the test never probes the runner's hardware.
    const store = new FileKeyStore({ fs: yield* e.FileSystem.FileSystem, osPlatform: yield* OSPlatform }, paths.machineKeyFile);
    yield* store.create();
    yield* serveExtensionDaemon(paths.daemonSocket);
    yield* e.Effect.promise(() => Bun.write(Bun.stdout, "!"));
    yield* e.Effect.promise(() => Bun.stdin.text());
  }),
  // Observe the socket's decision and the real handler's reply without replacing either one.
  e.Effect.updateService(modules.extensionDaemon, (daemon): IExtensionDaemon => ({
    *answerLine(input) {
      const answer = yield* daemon.answerLine(input);
      const { requestId, request } = decodeRequest(input.line);
      exchanges.push({
        cli: input.isInstalledJive, host: input.isInstalledNativeHost === true,
        request: request._tag, response: answer.response._tag, matched: requestId === answer.requestId,
        ...(answer.response._tag === "SessionRemoved" ? { sshKeyCacheCleared: answer.response.sshKeyCacheCleared === true } : {}),
      });
      return answer;
    },
  })),
  e.Effect.scoped,
  e.Effect.provide(layer),
  e.Effect.provideService(e.References.MinimumLogLevel, "None"),
));
await Bun.write(path.join(home, "exchanges.json"), JSON.stringify(exchanges));
