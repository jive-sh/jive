import { expect, test } from "bun:test";
import * as e from "effect";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonRefused } from "@/modules/daemon-client/interface";
import { userLogout, userWhoami } from "./user-commands";

test.each([
  {
    state: "partial",
    confirmed: true,
    memberships: {
      organizations: ["acme", "north", "studio"],
      organizationTeams: [
        { organization: "studio", teams: [] },
        { organization: "unlisted", teams: ["ignore"] },
        { organization: "acme", teams: ["admin", "engineering"] },
      ],
    },
    expected: "ada\n\nOrganizations\n  acme (admin, engineering)\n  north (teams unavailable)\n  studio (no teams)",
  },
  {
    state: "domains",
    confirmed: true,
    memberships: {
      organizations: ["acme", "north"],
      organizationTeams: [{ organization: "acme", teams: ["admin"] }],
      organizationDomains: [
        {
          organization: "acme",
          uuid: "11111111-2222-4333-8444-555555555555",
          domain: "11111111-2222-4333-8444-555555555555.org.jive.sh",
        },
      ],
    },
    expected: "ada\n\nOrganizations\n  acme (admin) — 11111111-2222-4333-8444-555555555555.org.jive.sh\n  north (teams unavailable)",
  },
  {
    state: "an older daemon's",
    confirmed: true,
    memberships: { organizations: ["acme"] },
    expected: "ada\n\nOrganizations\n  acme (teams unavailable)",
  },
  { state: "empty", confirmed: true, memberships: { organizations: [] }, expected: "ada\n\nNo organizations" },
  { state: "unavailable", confirmed: true, memberships: {}, expected: "ada\n\nOrganizations unavailable" },
  {
    state: "offline",
    confirmed: false,
    memberships: { organizations: ["stale"], organizationTeams: [{ organization: "stale", teams: ["private"] }] },
    expected: "ada (not confirmed: can't reach Jive's server)\n\nOrganizations unavailable",
  },
])("user whoami with $state memberships", async ({ confirmed, memberships, expected }) => {
  const output: Array<string> = [];
  await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(() => userWhoami.run({ flags: {}, args: [] })),
      e.Effect.provide(
        DaemonClientImpl.mockLayer({
          *whoAmI(input) {
            expect(input).toEqual({ includeOrganizations: true });
            return {
              _tag: "SignedIn" as const,
              username: e.Option.some("ada"),
              expiresAt: "2026-12-26T00:00:00.000Z",
              confirmedByServer: confirmed,
              unreachableServerUrl: e.Option.none(),
              ...memberships,
            };
          },
        }),
      ),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            output.push((Array.isArray(message) ? message : [message]).join(" "));
          }),
        ]),
      ),
    ),
  );
  expect(output).toEqual([expected]);
});

test("user logout rejects extra words before contacting the daemon and reports a refused logout", async () => {
  let calls = 0;
  const run = (args: ReadonlyArray<string>) =>
    e.Effect.runPromise(
      e.pipe(
        e.Effect.gen(() => userLogout.run({ flags: {}, args })),
        e.Effect.provide(
          DaemonClientImpl.mockLayer({
            *signOut() {
              calls++;
              return yield* new DaemonRefused({ message: "Could not remove cached keys" });
            },
          }),
        ),
        e.Effect.result,
      ),
    );
  expect(await run(["acme"])).toEqual(e.Result.fail(expect.objectContaining({ _tag: "UsageError" })));
  expect(calls).toBe(0);
  expect(await run([])).toEqual(e.Result.fail(expect.objectContaining({ _tag: "BadPreconditionsError", cause: "Could not remove cached keys" })));
  expect(calls).toBe(1);
});
