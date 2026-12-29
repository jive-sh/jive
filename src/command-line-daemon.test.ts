import { afterAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { platformWithHome } from "@/test-platform";

/**
 * What the real commands ask `jive-daemon`, and what they print for each answer. The daemon is a socket in a home of the
 * test's own that answers one line, so nothing here reaches a server or this machine's daemon.
 */

// Each test starts a program, which takes long on a busy machine.
setDefaultTimeout(30_000);

// Short: the daemon's socket path must stay under macOS's 104-byte limit.
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "jc-")));
const { daemonSocket } = jiveHomePaths(home);
mkdirSync(path.dirname(daemonSocket), { recursive: true });
const daemon = { answer: "", asked: "" };
const listener = Bun.listen({
  unix: daemonSocket,
  socket: {
    data(socket, chunk) {
      daemon.asked += chunk.toString();
      if (daemon.asked.endsWith("\n")) socket.write(`{"requestId":"1","response":${daemon.answer}}\n`);
    },
  },
});
afterAll(() => {
  listener.stop(true);
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => {
  daemon.asked = "";
});

const asks = (request: string) => `{"protocolVersion":1,"requestId":"1","request":{"_tag":"${request}"}}\n`;
async function run(entrypoint: string, ...args: ReadonlyArray<string>) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "entrypoints", entrypoint), ...args], {
    env: { ...currentEnvironment(), HOME: home },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
}
const end = '"expiresAt":"2100-01-01T00:00:00.000Z"';

const membershipRequest = '{"protocolVersion":1,"requestId":"1","request":{"_tag":"WhoAmI","includeOrganizations":true}}\n';

test.each([
  { args: ["whoami"] },
  { args: ["user", "whoami"] },
])("$args lists teams beside each organization", async ({ args }) => {
  daemon.answer = JSON.stringify({
    _tag: "SignedIn",
    username: "ada",
    expiresAt: "2100-01-01T00:00:00.000Z",
    confirmedByServer: true,
    organizations: ["acme", "studio"],
    organizationTeams: [{ organization: "acme", teams: ["admin", "engineering"] }],
  });
  expect(await run("jive.ts", ...args)).toEqual({
    exitCode: 0,
    stdout: "ada\n\nOrganizations\n  acme (admin, engineering)\n  studio (teams unavailable)\n",
    stderr: "",
  });
  expect(daemon.asked).toBe(membershipRequest);
});

test.each([
  { answer: `{"_tag":"SignedIn","username":"ada",${end},"confirmedByServer":true}`, stdout: "ada\n\nOrganizations unavailable\n" },
  {
    answer: `{"_tag":"SignedIn","username":"ada",${end},"confirmedByServer":false,"unreachableServerUrl":"https://api.jive.example"}`,
    stdout: "ada (not confirmed: can't reach Jive's server)\n\nOrganizations unavailable\n",
  },
  {
    answer: `{"_tag":"SignedIn",${end},"confirmedByServer":false,"unreachableServerUrl":"https://api.jive.example"}`,
    stdout: "an account whose name this machine has not saved yet (not confirmed: can't reach Jive's server)\n\nOrganizations unavailable\n",
  },
])("whoami, renewing the session, told $answer", async ({ answer, stdout }) => {
  daemon.answer = answer;
  expect(await run("jive.ts", "whoami")).toEqual({ exitCode: 0, stdout, stderr: "" });
  expect(daemon.asked).toBe(membershipRequest);
});

test.each([
  { answer: '{"_tag":"SignedOut"}', exitCode: 3, says: "ERROR: " },
  { answer: `{"_tag":"SigningIn","loginUrl":"https://jive.sh/login?request=r1",${end}}`, exitCode: 1, says: "ERROR: Jive sign-in is in progress\n" },
  { answer: '{"_tag":"Failed","message":"no key"}', exitCode: 1, says: "ERROR: jive's daemon could not check your session: no key\n" },
])("whoami fails, told $answer", async ({ answer, exitCode, says }) => {
  daemon.answer = answer;
  expect(await run("jive.ts", "whoami")).toEqual({ exitCode, stdout: "", stderr: expect.stringContaining(says) });
});

test("ssh asks who is signed in without renewing the session", async () => {
  daemon.answer = '{"_tag":"SignedOut"}';
  const { exitCode, stderr } = await run("jive.ts", "org", "studio", "ssh", "nobody@127.0.0.1");
  expect({ exitCode, asked: daemon.asked }).toEqual({ exitCode: 255, asked: asks("GetSession") });
  expect(stderr).toContain("not signed in to Jive");
});

test("ssh refuses an extra identity before asking the daemon", async () => {
  const { exitCode, stderr } = await run("jive.ts", "org", "studio", "ssh", "-i", "key", "nobody@127.0.0.1");
  expect({ exitCode, asked: daemon.asked }).toEqual({ exitCode: 255, asked: "" });
  expect(stderr).toContain("Remove -i");
});

test.each([
  { phones: ',"approvalDevices":2', approvalDevices: 2 },
  { phones: "", approvalDevices: 0 },
])("a sign-in says how many phones were asked: $approvalDevices", async ({ phones, approvalDevices }) => {
  daemon.answer = `{"_tag":"SigningIn","loginUrl":"https://jive.sh/login?request=r1",${end}${phones}}`;
  const page = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.daemonClient).startSignIn();
      }),
      e.Effect.provide(DaemonClientImpl.Layer),
      e.Effect.provide(platformWithHome(home)),
    ),
  );
  expect(page).toEqual({ loginUrl: "https://jive.sh/login?request=r1", approvalDevices, expiresAt: 4_102_444_800_000 });
  expect(daemon.asked).toBe(asks("StartSignIn"));
});
