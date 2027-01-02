import { beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { createHash, verify, createPublicKey } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerImpl } from "@/modules/jive-server/impl";
import { JiveServerRefused, JiveServerUnreachable, type Session } from "@/modules/jive-server/interface";
import { MachineIdentityImpl } from "@/modules/machine-identity/impl";
import type { MachineDescription } from "@/modules/machine-identity/interface";
import { GitHubActionsIdentityImpl } from "@/modules/pipeline-identity/impl";
import { SessionImpl } from "@/modules/session/impl";
import { InsideDaemonSignInRouteImpl } from "@/modules/session/sign-in-route";
import { platformWithHome } from "@/test-platform";
import { MachineCheckInImpl, checkInMessage } from "./impl";

/**
 * The daemon's check-in against a fake server, with a real session file and a real machine key in a scratch home: it
 * names this computer over the stored session, signed with the key, and nothing else comes of it.
 */

interface CheckIn {
  readonly session: Session;
  readonly machine: MachineDescription;
  readonly signedAt: number;
  readonly signature: string;
}

let home = "";
let received: Array<CheckIn> = [];
const lastReceived = () => e.Option.getOrThrow(e.Array.last(received));
let answer: "recorded" | "refused" | "unreachable" | "defect" = "recorded";
const SESSION = "jive_session_of_this_machine";

const fakeServer = JiveServerImpl.mockLayer({
  *checkInMachine(input: CheckIn) {
    received.push(input);
    if (answer === "refused") return yield* new JiveServerRefused({ call: "POST /computer-check-in", reason: "that session belongs to another device" });
    if (answer === "unreachable")
      return yield* new JiveServerUnreachable({ call: "POST /computer-check-in", url: "https://jive.example", transportFailure: "TransportError" });
    if (answer === "defect") return yield* e.Effect.die(new Error("a bug"));
  },
});

const layer = () =>
  e.pipe(
    MachineCheckInImpl.Layer,
    e.Layer.provideMerge(MachineIdentityImpl.Layer),
    e.Layer.provideMerge(SessionImpl.Layer),
    e.Layer.provideMerge(InsideDaemonSignInRouteImpl.Layer),
    e.Layer.provideMerge(GitHubActionsIdentityImpl.mockLayer({})),
    e.Layer.provideMerge(fakeServer),
    e.Layer.provideMerge(platformWithHome(home)),
    e.Layer.provideMerge(BunServices.layer),
  );

const checkIn = async () =>
  await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.machineCheckIn).checkIn();
      }),
      e.Effect.provide(layer()),
    ),
  );

function storeSession(stored: object): void {
  mkdirSync(path.dirname(jiveHomePaths(home).sessionFile), { recursive: true });
  writeFileSync(jiveHomePaths(home).sessionFile, JSON.stringify(stored));
}

beforeEach(() => {
  home = mkdtempSync(path.join(e.Option.getOrThrow(e.Option.fromUndefinedOr(process.env["HOME"])), "check-in-"));
  received = [];
  answer = "recorded";
});

describe("jive-daemon's check-in", () => {
  test("names this computer over the stored session, signed with the machine's key, and leaves the session file as it was", async () => {
    storeSession({ sessionToken: SESSION, expiresAt: 1 });
    const before = readFileSync(jiveHomePaths(home).sessionFile, "utf8");
    expect(await checkIn()).toBe("recorded");
    expect(received).toHaveLength(1);
    const { session, machine, signedAt, signature } = lastReceived();
    expect(session.sessionToken).toBe(SESSION);
    expect(machine.osName).not.toBe("");
    const hash = createHash("sha256").update(SESSION).digest("hex");
    const message = `jive-device-check-in\n${machine.publicKey}\n${signedAt}\n${hash}\n${machine.keyStorage}\n${machine.osName}`;
    expect(checkInMessage({ ...machine, signedAt, sessionToken: SESSION })).toBe(message);
    const point = Buffer.from(machine.publicKey, "base64url");
    const key = createPublicKey({
      format: "jwk",
      key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") },
    });
    expect(verify("sha256", Buffer.from(message), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
    expect(readFileSync(jiveHomePaths(home).sessionFile, "utf8")).toBe(before);
    // The same key the next time, so the server sees the same computer.
    await checkIn();
    expect(received).toHaveLength(2);
    expect(lastReceived().machine.publicKey).toBe(machine.publicKey);
  });

  test("without a session, or with one the server ended, sends nothing and makes no key", async () => {
    expect(await checkIn()).toBe("notSignedIn");
    storeSession({ sessionToken: SESSION, expiresAt: 1, endedByServer: true });
    expect(await checkIn()).toBe("notSignedIn");
    expect(received).toEqual([]);
    expect(existsSync(jiveHomePaths(home).machineKeyFile)).toBe(false);
  });

  test("with a live or expired legacy pipeline session, sends nothing, makes no key, and preserves the session file", async () => {
    for (const stored of [
      { sessionToken: "job-live-session", expiresAt: Date.now() + 60_000, pipeline: true, fromALaterJive: true },
      { sessionToken: "job-expired-session", expiresAt: 1, pipeline: true },
    ]) {
      storeSession(stored);
      const before = readFileSync(jiveHomePaths(home).sessionFile, "utf8");
      expect(await checkIn()).toBe("notSignedIn");
      expect(readFileSync(jiveHomePaths(home).sessionFile, "utf8")).toBe(before);
    }
    expect(received).toEqual([]);
    expect(existsSync(jiveHomePaths(home).machineKeyFile)).toBe(false);
  });

  for (const how of ["refused", "unreachable"] as const) {
    test(`${how} by the server, it fails without ending the session`, async () => {
      storeSession({ sessionToken: SESSION, expiresAt: 1 });
      answer = how;
      expect(await checkIn()).toBe("failed");
      expect(JSON.parse(readFileSync(jiveHomePaths(home).sessionFile, "utf8"))).toEqual({ sessionToken: SESSION, expiresAt: 1 });
    });
  }

  test("a bug in one check-in does not end the watch", async () => {
    storeSession({ sessionToken: SESSION, expiresAt: 1 });
    answer = "defect";
    const watching = e.Effect.runFork(
      e.pipe(
        e.Effect.gen(function* () {
          return yield* (yield* modules.machineCheckIn).watch();
        }),
        e.Effect.provide(layer()),
      ),
    );
    for (let waited = 0; waited < 100 && received.length === 0; waited += 1) await Bun.sleep(50);
    await Bun.sleep(200);
    expect(e.Option.isNone(e.Option.fromUndefinedOr(watching.pollUnsafe()))).toBe(true);
    await e.Effect.runPromise(e.Fiber.interrupt(watching));
    expect(received).toHaveLength(1);
  });
});
