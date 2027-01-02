import { afterAll, expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import { platformWithHome } from "@/test-platform";

/**
 * An answer of jive-daemon's protocol that none of these requests can get back, as from a daemon of another version, is
 * never taken for the request's answer: each request fails saying what came instead.
 */

// Short: the daemon's socket path must stay under macOS's 104-byte limit.
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "dc-")));
const { daemonSocket } = jiveHomePaths(home);
mkdirSync(path.dirname(daemonSocket), { recursive: true });
const listener = Bun.listen({
  unix: daemonSocket,
  socket: {
    data(socket) {
      socket.write('{"requestId":"1","response":{"_tag":"WorkerQueryWaitEnded"}}\n');
    },
  },
});
afterAll(() => {
  listener.stop(true);
  rmSync(home, { recursive: true, force: true });
});

const pipeline = { repository: { owner: "acme", name: "widget" }, maybeEnvironment: e.Option.none() };
const securityKey = {
  kind: "get",
  organization: "acme",
  challenge: "Y2hhbGxlbmdl",
  rpId: "jive.sh",
  origin: "https://jive.sh",
  crossOrigin: false,
  allowCredentials: e.Option.none(),
} as const;

test.each<{ readonly request: string; readonly ask: (client: IDaemonClient) => EffectGen<unknown, unknown> }>([
  { request: "GetSession", ask: (client) => client.getSession() },
  // whoAmI shares getSession's answers, and its message names GetSession too.
  { request: "GetSession", ask: (client) => client.whoAmI({ includeOrganizations: true }) },
  { request: "StartSignIn", ask: (client) => client.startSignIn() },
  { request: "AwaitSignIn", ask: (client) => client.awaitSignIn({ until: Date.now() }) },
  { request: "Provision", ask: (client) => client.provision({ kind: "npm-package", instance: { name: "widget" }, pipeline }) },
  { request: "CreateOrganization", ask: (client) => client.createOrganization({ name: "acme", convexServer: { hosting: "managed" } }) },
  {
    request: "ChooseOrganizationRepository",
    ask: (client) => client.chooseOrganizationRepository({ name: "acme", repository: { owner: "acme", name: "org" } }),
  },
  { request: "ResolveGitHostOrganization", ask: (client) => client.resolveGitHostOrganization("acme") },
  { request: "AnswerSecurityKey", ask: (client) => client.answerSecurityKey(securityKey) },
  { request: "GetOrganizationSshPublicKey", ask: (client) => client.getOrganizationSshPublicKey({ organization: "acme" }) },
  { request: "GetCreatablePackage", ask: (client) => client.getCreatablePackage({ name: "jive-abstract-library" }) },
])("$request does not take another request's answer for its own", async ({ request, ask }) => {
  const failure = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* ask(yield* modules.daemonClient);
      }),
      e.Effect.flip,
      e.Effect.provide(DaemonClientImpl.Layer),
      e.Effect.provide(platformWithHome(home)),
    ),
  );
  expect(failure).toMatchObject({ _tag: "DaemonDidNotAnswer", detail: `it answered ${request} with WorkerQueryWaitEnded` });
});
