import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { MachineIdentityImpl } from "./impl";
import { TpmKeyStore, rawSignatureOf } from "./key-stores";

/**
 * The machine key in each store this machine has. The TPM cases need a TPM the tools can reach: the kernel's
 * (`/dev/tpmrm0`) or a software TPM named in `TPM2TOOLS_TCTI` (`swtpm:host=127.0.0.1,port=2321`); without one they are
 * skipped. The Secure Enclave is checked by jive's macOS build (`native/secure-enclave/build.ts`), not here.
 */

const scratchRoot = path.join(import.meta.dir, "..", "..", "..", "node_modules", ".cache", "machine-identity-test");
mkdirSync(scratchRoot, { recursive: true });
const tpmReachable = process.platform === "linux" && process.env["TPM2TOOLS_TCTI"] !== undefined;

const verifies = async (input: { readonly publicKey: string; readonly signature: string; readonly message: string }) => {
  const key = await crypto.subtle.importKey("raw", Buffer.from(input.publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(input.signature, "base64url"), new TextEncoder().encode(input.message));
};

/** The real platform, read once, so a test home can stand in for the one Bun read at startup. */
const realPlatform = e.Effect.runSync(e.pipe(e.Effect.gen(function* () { return yield* OSPlatform; }), e.Effect.provide(OSPlatformImpl.Layer)));

const identityIn = (home: string) => e.pipe(
  MachineIdentityImpl.Layer,
  e.Layer.provideMerge(OSPlatformImpl.mockLayer({
    *getHomeDirectory() { return home; },
    *findExecutable(command: string) { return yield* realPlatform.findExecutable(command); },
    *spawnProcess(input) { return yield* realPlatform.spawnProcess(input); },
  })),
  e.Layer.provideMerge(BunServices.layer),
);

describe("the machine key", () => {
  test("with no Secure Enclave or TPM, is an owner-only file that signs", async () => {
    const home = mkdtempSync(path.join(scratchRoot, "file-"));
    const saved = process.env["TPM2TOOLS_TCTI"];
    delete process.env["TPM2TOOLS_TCTI"];
    try {
      const { described, signature } = await e.Effect.runPromise(e.pipe(
        e.Effect.gen(function* () {
          const identity = yield* modules.machineIdentity;
          return { described: yield* identity.describe(), signature: yield* identity.sign("jive-sign-in-open\ncheck") };
        }),
        e.Effect.provide(identityIn(home)),
      ));
      expect(described.keyStorage).toBe("file");
      expect(await verifies({ publicKey: described.publicKey, signature, message: "jive-sign-in-open\ncheck" })).toBe(true);
      const file = jiveHomePaths(home).machineKeyFile;
      expect(JSON.parse(readFileSync(file, "utf8")).publicKey).toBe(described.publicKey);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      if (saved !== undefined) process.env["TPM2TOOLS_TCTI"] = saved;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(!tpmReachable)("with a TPM, is made in it, read back and signs, and the machine identity chooses it", async () => {
    const home = mkdtempSync(path.join(scratchRoot, "tpm-"));
    try {
      const { described, signature, again } = await e.Effect.runPromise(e.pipe(
        e.Effect.gen(function* () {
          const identity = yield* modules.machineIdentity;
          const described = yield* identity.describe();
          const signature = yield* identity.sign("jive-sign-in-claim\nrequest");
          // A second store over the same blobs, as a restarted daemon would read them.
          const store = new TpmKeyStore({ osPlatform: yield* OSPlatform, fs: yield* e.FileSystem.FileSystem }, jiveHomePaths(home).tpmKeyDirectory);
          return { described, signature, again: yield* store.publicKey() };
        }),
        e.Effect.provide(identityIn(home)),
      ));
      expect(described.keyStorage).toBe("tpm");
      expect(again).toBe(described.publicKey);
      expect(await verifies({ publicKey: described.publicKey, signature, message: "jive-sign-in-claim\nrequest" })).toBe(true);
      expect(await verifies({ publicKey: described.publicKey, signature, message: "jive-sign-in-claim\nanother" })).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("rawSignatureOf", () => {
  test.each([
    { name: "a 33-byte r with its sign byte and a short s", r: [0x00, ...Array.from({ length: 32 }, () => 0x9a)], s: Array.from({ length: 31 }, () => 0x11) },
    { name: "32-byte r and s", r: Array.from({ length: 32 }, () => 0x22), s: Array.from({ length: 32 }, () => 0x33) },
  ])("turns DER with $name into raw r‖s", ({ r, s }) => {
    const der = Uint8Array.from([0x30, 4 + r.length + s.length, 0x02, r.length, ...r, 0x02, s.length, ...s]);
    const raw = e.Effect.runSync(e.Effect.gen(() => rawSignatureOf(der)));
    expect(raw.length).toBe(64);
    expect([...raw.slice(0, 32)]).toEqual([...(r.length === 33 ? r.slice(1) : r)]);
    expect([...raw.slice(32)]).toEqual([...Array.from({ length: 32 - s.length }, () => 0), ...s]);
  });
});
