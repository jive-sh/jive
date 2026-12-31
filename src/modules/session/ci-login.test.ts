import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { OSPlatformImpl } from "jive-abstract-library";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { fakeServers } from "@/test-servers";
import { SessionImpl } from "./impl";
import { InsideDaemonSignInRouteImpl } from "./sign-in-route";

const site = "https://acme-org.convex.site";
const idToken = "github-job-credential";
const token = "jive_org_ci.payload.signature";
const approved = () => ({
  status: "authenticated",
  kind: "ci-job",
  holder: "ci-job:421",
  sessionToken: token,
  expiresAt: Date.now() + 240_000,
});

async function login(answer: () => Response, origin = site) {
  const env = new Map(
    Object.entries({
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "acme/lib",
      GITHUB_REPOSITORY_ID: "421",
      GITHUB_RUN_ID: "800",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_JOB: "ci",
      JIVE_ORGANIZATION: "acme",
      JIVE_ORGANIZATION_HTTP_URL: origin,
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://identity.example/token?api-version=2",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "github-request-credential",
    }),
  );
  const { layer, requests } = fakeServers(({ method }) => (method === "GET" ? Response.json({ value: idToken }) : answer()));
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const fs = yield* e.FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped();
        env.set("RUNNER_TEMP", yield* fs.makeTempDirectoryScoped());
        const { sessionFile } = jiveHomePaths(home);
        yield* fs.makeDirectory(path.dirname(sessionFile), { recursive: true });
        yield* fs.writeFileString(sessionFile, "human-session-stays-here");
        const platform = OSPlatformImpl.mockLayer({
          *getHomeDirectory() {
            return home;
          },
          *readEnv(name) {
            return e.Option.fromUndefinedOr(env.get(name));
          },
        });
        const services = e.pipe(
          SessionImpl.Layer,
          e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
          e.Layer.provideMerge(GitHubActionsIdentityImpl.Layer),
          e.Layer.provideMerge(JiveServerImpl.Layer),
          e.Layer.provideMerge(platform),
          e.Layer.provideMerge(layer),
        );
        const outcome = yield* e.pipe(
          e.Effect.gen(function* () {
            const sessions = yield* modules.session;
            const signedIn = yield* e.Effect.result(e.Effect.gen(() => sessions.signInCiJob()));
            const maybeStored = yield* sessions.currentCiJob("acme");
            expect(yield* sessions.currentCiJob("other")).toEqual(e.Option.none());
            return { signedIn, maybeStored };
          }),
          e.Effect.provide(services),
        );
        expect(yield* fs.readFileString(sessionFile)).toBe("human-session-stays-here");
        return outcome;
      }),
      e.Effect.scoped,
      e.Effect.provide(BunServices.layer),
    ),
  );
  return { ...result, requests };
}

for (const kind of ["job", "ci-job"]) {
  test(`login exchanges one organization ID token for a ${kind} session without a directory request`, async () => {
    const reply = { ...approved(), kind, holder: kind === "job" ? "repository:421" : "ci-job:421" };
    const { requests, signedIn, maybeStored } = await login(() => Response.json(reply));
    const expected = { sessionToken: token, organization: "acme", url: "https://acme-org.convex.cloud", expiresAt: reply.expiresAt };
    expect(signedIn).toEqual(e.Result.succeed(expected));
    expect(maybeStored).toEqual(e.Option.some(expected));
    expect(requests).toHaveLength(2);
    expect(requests).toMatchObject([
      {
        method: "GET",
        url: "https://identity.example/token?api-version=2&audience=jive-organization%3Aacme",
        maybeAuthorization: e.Option.some("Bearer github-request-credential"),
        redirect: "error",
      },
      {
        method: "POST",
        url: `${site}/ci/session`,
        text: "{}",
        maybeAuthorization: e.Option.some(`Bearer ${idToken}`),
        redirect: "error",
      },
    ]);
  });
}

test("CI login refuses invalid origins before asking for OIDC", async () => {
  for (const url of ["", "http://acme.convex.site", site + "/other", site + ".example", "https://a@acme.convex.site", site + "?query"]) {
    const result = await login(() => Response.json(approved()), url);
    expect(result.requests).toEqual([]);
    expect(e.Result.isFailure(result.signedIn)).toBe(true);
    expect(result.maybeStored).toEqual(e.Option.none());
  }
});

test("failed or invalid exchanges never retry, expose the response or save a session", async () => {
  for (const answer of [
    () => Response.redirect("https://other.convex.site/ci/session"),
    () => Response.json({ status: "refused", reason: idToken }, { status: 403 }),
    () => Response.json({ ...approved(), status: "refused" }),
    () => Response.json({ ...approved(), kind: "human" }),
    () => Response.json({ ...approved(), holder: "ci-job:42" }),
    () => Response.json({ ...approved(), kind: "job", holder: "repository:42" }),
    () => Response.json({ ...approved(), holder: "repository:421" }),
    () => Response.json({ ...approved(), kind: "job" }),
    () => Response.json({ ...approved(), sessionToken: idToken }),
    () => Response.json({ ...approved(), expiresAt: Date.now() - 1 }),
    () => Response.json({ ...approved(), expiresAt: Date.now() + 7_200_000 }),
    () => new Response(idToken),
  ]) {
    const result = await login(answer);
    expect(result.requests).toHaveLength(2);
    expect(e.Result.isFailure(result.signedIn)).toBe(true);
    expect(result.maybeStored).toEqual(e.Option.none());
    expect(JSON.stringify(result.signedIn)).not.toContain(idToken);
    expect(JSON.stringify(result.signedIn)).not.toContain(token);
  }
});
