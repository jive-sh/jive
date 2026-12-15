import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { ProvisionAnswer } from "@/modules/jive-server/interface";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { ProvisioningImpl } from "@/modules/provisioning/impl";
import { StandardOutputImpl } from "@/modules/standard-output/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { platformWithHome } from "@/test-platform";
import { SessionImpl } from "./impl";
import { InsideDaemonSignInRouteImpl } from "./sign-in-route";

test.each([
  { name: "reissue of the same personal token before a membership lookup", change: "person", duringMemberships: false },
  { name: "logout and reissue of the same token to a pipeline", change: "pipeline", duringMemberships: false },
  { name: "the server ending the session", change: "revocation", duringMemberships: false },
  { name: "a pipeline replacing a person during a membership lookup", change: "pipeline", duringMemberships: true },
  { name: "reissue of the same personal token during a membership lookup", change: "person", duringMemberships: true },
])("a delayed renewal cannot undo $name", async ({ change, duringMemberships }) => {
  const home = mkdtempSync(path.join(process.env["HOME"]!, "refresh-"));
  const { sessionFile } = jiveHomePaths(home);
  const requested = e.Deferred.makeUnsafe<void>();
  const resume = e.Deferred.makeUnsafe<void>();
  const renewals: boolean[] = [];
  let provisions = 0;
  let memberships = 0;
  const expiresAt = Date.now() + 3_600_000;
  const sessionToken = "fixture-shared-value";
  const layer = e.pipe(
    ProvisioningImpl.Layer,
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(DaemonClientImpl.mockLayer({})),
    e.Layer.provideMerge(StandardOutputImpl.mockLayer({})),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({ *idToken() { return "fixture-identity"; } })),
    e.Layer.provideMerge(JiveServerImpl.mockLayer({
      *signInPipeline() { return { sessionToken, expiresAt }; },
      *provision({ session, kind, maybePipeline }) {
        expect(session.sessionToken === sessionToken && session.expiresAt === expiresAt).toBe(true);
        expect(kind).toBe("convex-deployment");
        expect(e.Option.isNone(maybePipeline)).toBe(true);
        provisions++;
        return ProvisionAnswer.Ready({ instanceId: "studio", outputs: {} });
      },
      *memberOrganizations(session) {
        memberships++;
        expect(session.sessionToken === sessionToken).toBe(true);
        yield* e.Deferred.succeed(requested, undefined);
        yield* e.Deferred.await(resume);
        return [{ name: "previous-org", codeRepositories: [] }];
      },
      *accountOf(_session, input) {
        renewals.push(input?.renew === true);
        if (renewals.length === 1) {
          if (!duringMemberships) {
            yield* e.Deferred.succeed(requested, undefined);
            yield* e.Deferred.await(resume);
          }
          return e.Option.some({ username: "previous", sessionExpiresAt: 3 });
        }
        return e.Option.none();
      },
    })),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );

  await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      const session = yield* modules.session;
      yield* session.adopt({ sessionToken, expiresAt: 1 });
      const renewal = yield* e.Effect.forkChild(e.Effect.gen(() =>
        session.whoIsSignedIn({ renew: true, includeOrganizations: true })));
      yield* e.Deferred.await(requested);
      if (change !== "revocation") {
        yield* session.forget();
        if (change === "pipeline") yield* session.signInAsPipeline();
        else yield* session.adopt({ sessionToken, expiresAt });
      } else {
        expect((yield* session.whoIsSignedIn())._tag).toBe("SignedOut");
      }
      const before = readFileSync(sessionFile);
      yield* e.Deferred.succeed(resume, undefined);
      const result = yield* e.Effect.result(e.Fiber.join(renewal));
      if (change === "person") {
        expect(e.Result.isFailure(result) && result.failure._tag).toBe("SessionChanged");
      } else {
        expect(e.Result.isSuccess(result) && result.success._tag).toBe("SignedOut");
      }
      expect(readFileSync(sessionFile).equals(before)).toBe(true);
      if (change === "pipeline") {
        const pipeline = yield* session.whoIsSignedIn({ renew: true, includeOrganizations: true });
        expect(pipeline._tag).toBe("SignedOut");
        expect((yield* session.whoIsSignedIn())._tag).toBe("SignedOut");
        const job = yield* session.currentPipeline();
        if (e.Option.isNone(job)) return yield* e.Effect.die("Pipeline login disappeared");
        expect(e.Option.isNone(yield* session.checkWithServer(job.value))).toBe(true);
        expect(e.Option.isNone(yield* session.current())).toBe(true);
        expect(readFileSync(sessionFile).equals(before)).toBe(true);
        const provision = yield* modules.provisioning;
        const ready = yield* provision.ensure({ kind: "convex-deployment", instance: { name: "studio" }, maybePipeline: e.Option.none() });
        expect(ready.instanceId).toBe("studio");
        expect(provisions).toBe(1);
      } else {
        expect(e.Option.isSome(yield* session.current())).toBe(change === "person");
      }
      expect(renewals).toEqual(change === "revocation" ? [true, false] : [true]);
      expect(memberships).toBe(duringMemberships ? 1 : 0);
    }),
    e.Effect.provide(layer),
    e.Effect.ensuring(e.Effect.sync(() => rmSync(home, { recursive: true, force: true }))),
  ));
});
