import { afterAll, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, type Session } from "@/modules/jive-server/interface";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { SigningAgentImpl } from "@/modules/signing-agent/impl";
import { parsePublicKeyLine, sshString } from "@/modules/signing-agent/protocol";
import { platformWithHome } from "@/test-platform";
import { makeSshKey } from "@/test-ssh-key";
import { OrganizationKeyImpl } from "./impl";

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jak-")));
const paths = jiveHomePaths(scratch);

const personal = await makeSshKey("tester@jive.sh");
const org = await makeSshKey("jive.sh");

const calls = { orgSign: e.Array.empty<string>() };

const fakeServer = JiveServerImpl.mockLayer({
  *accountOf(session: Session) {
    return session.sessionToken === "live-session" ? e.Option.some({ username: "tester", sessionExpiresAt: Date.now() + 3_600_000 }) : e.Option.none();
  },
  *organizationSshPublicKey({ organization }: { readonly organization: string }) {
    return organization === "acme" ? e.Option.some(org.publicKeyLine) : e.Option.none();
  },
  *signWithOrganizationSshKey({ organization, data }: { readonly organization: string; readonly data: Uint8Array }) {
    if (organization !== "acme") return yield* new JiveServerRefused({ call: "keys:signWithSshKey", reason: "unknown org" });
    calls.orgSign.push(organization);
    return yield* org.sign(data);
  },
});

const layer = e.pipe(
  SigningAgentImpl.Layer,
  e.Layer.provideMerge(OrganizationKeyImpl.Layer),
  e.Layer.provideMerge(SessionImpl.Layer),
  e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
  e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
  e.Layer.provideMerge(fakeServer),
  e.Layer.provideMerge(platformWithHome(scratch)),
  e.Layer.provideMerge(BunServices.layer),
);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const signRequestMessage = (keyBlob: Uint8Array, data: Uint8Array): Uint8Array => {
  const payload = new Uint8Array([
    13, // SSH_AGENTC_SIGN_REQUEST
    ...sshString(keyBlob),
    ...sshString(data),
    0,
    0,
    0,
    0, // flags
  ]);
  return payload;
};

test("the agent ignores an obsolete file and signs only for a matching organization key", async () => {
  const legacyFile = path.join(path.dirname(paths.organizationPublicKeyDirectory), "account.pub");
  mkdirSync(path.dirname(legacyFile), { recursive: true });
  writeFileSync(legacyFile, `${personal.publicKeyLine}\n`);
  writeFileSync(paths.sessionFile, `${JSON.stringify({ sessionToken: "live-session", expiresAt: Date.now() + 3_600_000 })}\n`, { mode: 0o600 });

  const outcome = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        const organizationKey = yield* modules.organizationKey;
        const agent = yield* modules.signingAgent;
        const ensuredOrg = yield* organizationKey.ensureOrganization("acme");
        const missingOrg = yield* e.Effect.result(e.Effect.gen(() => organizationKey.ensureOrganization("missing")));
        const invalidOrg = yield* e.Effect.result(e.Effect.gen(() => organizationKey.ensureOrganization("../account")));
        const cachedOrgs = yield* organizationKey.cachedOrganizations();

        const data = new TextEncoder().encode("sign-me");
        const personalAnswer = yield* agent.answer(signRequestMessage(parsePublicKeyLine(personal.publicKeyLine).keyBlob, data));
        const orgAnswer = yield* agent.answer(signRequestMessage(parsePublicKeyLine(ensuredOrg.publicKey).keyBlob, data));
        const unknownAnswer = yield* agent.answer(signRequestMessage(new Uint8Array([1, 2, 3]), data));
        return { ensuredOrg, missingOrg, invalidOrg, cachedOrgs, personalAnswer, orgAnswer, unknownAnswer };
      }),
      e.Effect.provide(layer),
    ),
  );

  expect(outcome.ensuredOrg).toEqual({
    organization: "acme",
    publicKey: org.publicKeyLine,
    publicKeyFile: path.join(paths.organizationPublicKeyDirectory, "acme.pub"),
  });
  expect(readFileSync(outcome.ensuredOrg.publicKeyFile, "utf8").trim()).toBe(org.publicKeyLine);
  expect(outcome.cachedOrgs).toEqual([outcome.ensuredOrg]);
  expect(outcome.missingOrg).toEqual(
    e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: expect.stringContaining("no SSH key initialized") })),
  );
  expect(outcome.invalidOrg).toEqual(
    e.Result.fail(expect.objectContaining({ _tag: "JiveServerRefused", reason: expect.stringContaining("invalid organization name") })),
  );

  // SSH_AGENT_SIGN_RESPONSE = 14, SSH_AGENT_FAILURE = 5
  expect([outcome.personalAnswer, outcome.orgAnswer, outcome.unknownAnswer].map((answer) => [...answer.subarray(0, 1)])).toEqual([[5], [14], [5]]);
  expect(calls.orgSign).toEqual(["acme"]);
});
