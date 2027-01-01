import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { version } from "../package.json";
import { CompletionCacheImpl } from "@/modules/completion-cache/impl";
import { WatchedCreateCacheImpl } from "@/modules/create-cache/watched";
import { ExtensionDaemonImpl } from "@/modules/extension-daemon/impl";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { ConvexLiveQueryImpl } from "@/modules/live-query/convex";
import { MachineCheckInImpl } from "@/modules/machine-check-in/impl";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import { MachineSignInImpl } from "@/modules/machine-sign-in/impl";
import { NpmCredentialPosterNotDecidedImpl } from "@/modules/npm-credential-poster/not-decided";
import { OrganizationKeyImpl } from "@/modules/organization-key/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { SigningAgentImpl } from "@/modules/signing-agent/impl";

const accounts: Readonly<Record<string, string>> = { "owner-session": "owner", "reader-session": "reader" };
const server = JiveServerImpl.mockLayer({
  *accountOf(session, { renew }) {
    const maybeUsername = e.Record.get(accounts, session.sessionToken);
    if (renew || e.Option.isNone(maybeUsername) || session.expiresAt <= Date.now()) return e.Option.none();
    yield* e.Effect.log(`Confirmed ${maybeUsername.value} with daemon ${version} pid ${process.pid}`);
    return e.Option.some({ username: maybeUsername.value, sessionExpiresAt: session.expiresAt });
  },
});

function* watch(): EffectGen<never> {
  return yield* e.Effect.never;
}

/** Both sockets and session storage run as installed. No background refresh, machine check-in or sign-in reaches a real service. */
export const DaemonLayer = e.pipe(
  e.Layer.mergeAll(SigningAgentImpl.Layer, ExtensionDaemonImpl.Layer),
  e.Layer.provideMerge(
    e.Layer.mergeAll(
      SessionImpl.Layer,
      MachineCheckInImpl.mockLayer({ watch }),
      CompletionCacheImpl.mockLayer({ watch }),
      ConvexLiveQueryImpl.mockLayer({}),
      OrganizationKeyImpl.mockLayer({}),
      WatchedCreateCacheImpl.mockLayer({}),
      NpmCredentialPosterNotDecidedImpl.mockLayer({}),
      MachineSignInImpl.mockLayer({}),
      MachineIdentityImpl.mockLayer({}),
    ),
  ),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(server),
);
