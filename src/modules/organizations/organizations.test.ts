import { expect, test } from "bun:test";
import * as e from "effect";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "@/modules/daemon-client/interface";
import type { NewOrganization } from "@/modules/jive-server/interface";
import { OrganizationsImpl } from "./impl";

/** Creating an organization against a fake daemon, with the environment the test names. */

async function create(input: {
  readonly hosting: "managed" | "selfHosted";
  readonly env: Record<string, string>;
  readonly maybeDaemonFails: e.Option.Option<DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>;
}) {
  const asked: Array<NewOrganization> = [];
  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.organizations).create({ name: "acme", hosting: input.hosting });
      }),
      e.Effect.result,
      e.Effect.provide(OrganizationsImpl.Layer),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *createOrganization(organization: NewOrganization) {
            asked.push(organization);
            if (e.Option.isSome(input.maybeDaemonFails)) return yield* input.maybeDaemonFails.value;
            return { url: "https://acme.example" };
          },
        }),
      ),
      e.Effect.provide(e.ConfigProvider.layer(e.ConfigProvider.fromEnv({ env: input.env }))),
    ),
  );
  return { asked, outcome: e.Result.mapError(outcome, ({ reason }) => reason) };
}

const selfHostedEnv = { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210", CONVEX_SELF_HOSTED_ADMIN_KEY: "acme|admin-secret" };

test("a managed one is asked for by name alone, whatever Convex variables the shell holds", async () => {
  const { asked, outcome } = await create({ hosting: "managed", env: selfHostedEnv, maybeDaemonFails: e.Option.none() });
  expect(outcome).toEqual(e.Result.succeed({ url: "https://acme.example" }));
  expect(asked).toEqual([{ name: "acme", convexServer: { hosting: "managed" } }]);
});

test("a self-hosted one takes its address and admin key from Convex's own variables", async () => {
  const { asked, outcome } = await create({ hosting: "selfHosted", env: selfHostedEnv, maybeDaemonFails: e.Option.none() });
  expect(outcome).toEqual(e.Result.succeed({ url: "https://acme.example" }));
  expect(asked).toEqual([{ name: "acme", convexServer: { hosting: "selfHosted", url: "http://127.0.0.1:3210", adminKey: "acme|admin-secret" } }]);
});

const missing = [
  { name: "neither variable set", env: {}, named: "CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY" },
  { name: "no admin key", env: { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210" }, named: "CONVEX_SELF_HOSTED_ADMIN_KEY" },
  { name: "no address", env: { CONVEX_SELF_HOSTED_ADMIN_KEY: "acme|admin-secret" }, named: "CONVEX_SELF_HOSTED_URL" },
  { name: "an empty admin key", env: { ...selfHostedEnv, CONVEX_SELF_HOSTED_ADMIN_KEY: " " }, named: "CONVEX_SELF_HOSTED_ADMIN_KEY" },
];
test.each(missing)("a self-hosted one with $name is refused naming what to set, asking nothing", async ({ env, named }) => {
  const { asked, outcome } = await create({ hosting: "selfHosted", env, maybeDaemonFails: e.Option.none() });
  expect(outcome).toEqual(e.Result.fail(`set ${named} to your own Convex server's, as the convex CLI reads them`));
  expect(asked).toEqual([]);
});

const failures = [
  {
    name: "isn't running",
    fails: new DaemonNotRunning({ socketPath: "/jive.sock" }),
    reason: "jive-daemon, which holds your session, is not running (nothing listens on /jive.sock)",
  },
  {
    name: "refuses",
    fails: new DaemonRefused({ message: "This account may not create an organization." }),
    reason: "This account may not create an organization.",
  },
  {
    name: "doesn't answer",
    fails: new DaemonDidNotAnswer({ detail: "no answer within 2m" }),
    reason: "jive-daemon did not answer (no answer within 2m), so whether acme was created is unknown",
  },
];
test.each(failures)("when the daemon $name, says so, quoting no key", async ({ fails, reason: expected }) => {
  const { outcome } = await create({ hosting: "selfHosted", env: selfHostedEnv, maybeDaemonFails: e.Option.some(fails) });
  expect(outcome).toEqual(e.Result.fail(expected));
});
