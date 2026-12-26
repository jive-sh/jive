import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform } from "jive-abstract-library";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { platformWithHome } from "@/test-platform";
import { modules } from "@/modules";
import { MachineIdentityImpl } from "./impl";
import { SecureEnclaveKeyStore, TpmKeyStore, rawSignatureOf } from "./key-stores";

/**
 * The machine key in each store this machine has. The TPM cases need a TPM the tools can reach: the kernel's
 * (`/dev/tpmrm0`) or a software TPM named in `TPM2TOOLS_TCTI` (`swtpm:host=127.0.0.1,port=2321`); without one they are
 * skipped. The Secure Enclave case needs a Mac with one and the helper jive's build makes
 * (`native/secure-enclave/build.ts`, before the audit in jive's pipeline); elsewhere it is skipped.
 */

const scratchRoot = path.join(import.meta.dir, "..", "..", "..", "node_modules", ".cache", "machine-identity-test");
mkdirSync(scratchRoot, { recursive: true });
const maybeTcti = e.Option.fromUndefinedOr(process.env["TPM2TOOLS_TCTI"]);
const tpmReachable = process.platform === "linux" && e.Option.isSome(maybeTcti);
const builtHelper = path.join(import.meta.dir, "..", "..", "..", "native", "bin", "jive-secure-enclave");
const secureEnclaveReachable = process.platform === "darwin" && existsSync(builtHelper) && Bun.spawnSync([builtHelper, "available"]).exitCode === 0;

const verifies = async (input: { readonly publicKey: string; readonly signature: string; readonly message: string }) => {
  const key = await crypto.subtle.importKey("raw", Buffer.from(input.publicKey, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    Buffer.from(input.signature, "base64url"),
    new TextEncoder().encode(input.message),
  );
};

const base64Url = (bytes: ArrayBuffer): string => Buffer.from(bytes).toString("base64url");
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const KEPT = {
  privateKeyPkcs8: base64Url(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
  publicKey: base64Url(await crypto.subtle.exportKey("raw", pair.publicKey)),
};

const identityIn = (home: string) => e.pipe(MachineIdentityImpl.Layer, e.Layer.provideMerge(platformWithHome(home)), e.Layer.provideMerge(BunServices.layer));

describe("the machine key", () => {
  test("with no Secure Enclave or TPM, is an owner-only file that signs", async () => {
    const home = mkdtempSync(path.join(scratchRoot, "file-"));
    delete process.env["TPM2TOOLS_TCTI"];
    try {
      const { described, signature } = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const identity = yield* modules.machineIdentity;
            return { described: yield* identity.describe(), signature: yield* identity.sign("jive-sign-in-open\ncheck") };
          }),
          e.Effect.provide(identityIn(home)),
        ),
      );
      expect(described.keyStorage).toBe("file");
      expect(await verifies({ publicKey: described.publicKey, signature, message: "jive-sign-in-open\ncheck" })).toBe(true);
      const file = jiveHomePaths(home).machineKeyFile;
      // Every installed version of jive reads this file, whichever of them made it.
      expect(readFileSync(file, "utf8")).toMatch(new RegExp(`^\\{"privateKeyPkcs8":"[A-Za-z0-9_-]+","publicKey":"${described.publicKey}"\\}\n$`));
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      if (e.Option.isSome(maybeTcti)) process.env["TPM2TOOLS_TCTI"] = maybeTcti.value;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(tpmReachable || secureEnclaveReachable)(
    "is made once, though two programs ask first at the same time, and is the same after a restart",
    async () => {
      const home = mkdtempSync(path.join(scratchRoot, "once-"));
      const describe = e.Effect.gen(function* () {
        return yield* (yield* modules.machineIdentity).describe();
      });
      const started = () => e.Effect.runPromise(e.pipe(e.Effect.all([describe, describe], { concurrency: 2 }), e.Effect.provide(identityIn(home))));
      try {
        const keys = [...(await started()), ...(await started())].map(({ publicKey }) => publicKey);
        expect(keys).toHaveLength(4);
        expect(new Set(keys).size).toBe(1);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(tpmReachable || secureEnclaveReachable)("a file 0.35.1 made is read, signs, and stays as it is", async () => {
    const home = mkdtempSync(path.join(scratchRoot, "kept-"));
    const { machineKeyFile } = jiveHomePaths(home);
    // Made for this test: the key of no machine.
    const kept = `{"privateKeyPkcs8":"${KEPT.privateKeyPkcs8}","publicKey":"${KEPT.publicKey}"}\n`;
    mkdirSync(path.dirname(machineKeyFile), { recursive: true });
    writeFileSync(machineKeyFile, kept, { mode: 0o600 });
    try {
      const { described, signature } = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(function* () {
            const identity = yield* modules.machineIdentity;
            return { described: yield* identity.describe(), signature: yield* identity.sign("check") };
          }),
          e.Effect.provide(identityIn(home)),
        ),
      );
      expect(described.publicKey).toBe(KEPT.publicKey);
      expect(await verifies({ publicKey: KEPT.publicKey, signature, message: "check" })).toBe(true);
      expect(readFileSync(machineKeyFile, "utf8")).toBe(kept);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(!tpmReachable)(
    "with a TPM, is made in it, read back and signs, and the machine identity chooses it",
    async () => {
      const home = mkdtempSync(path.join(scratchRoot, "tpm-"));
      try {
        const { described, signature, again } = await e.Effect.runPromise(
          e.pipe(
            e.Effect.gen(function* () {
              const identity = yield* modules.machineIdentity;
              const described = yield* identity.describe();
              const signature = yield* identity.sign("jive-sign-in-claim\nrequest");
              // A second store over the same blobs, as a restarted daemon would read them.
              const store = new TpmKeyStore({ osPlatform: yield* OSPlatform, fs: yield* e.FileSystem.FileSystem }, jiveHomePaths(home).tpmKeyDirectory);
              return { described, signature, again: yield* store.publicKey() };
            }),
            e.Effect.provide(identityIn(home)),
          ),
        );
        expect(described.keyStorage).toBe("tpm");
        expect(again).toBe(described.publicKey);
        expect(await verifies({ publicKey: described.publicKey, signature, message: "jive-sign-in-claim\nrequest" })).toBe(true);
        expect(await verifies({ publicKey: described.publicKey, signature, message: "jive-sign-in-claim\nanother" })).toBe(false);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe("the Secure Enclave", () => {
  test.skipIf(!secureEnclaveReachable)(
    "runs the helper jive ships without its executable bit, as npm publishes it, from a copy, and keeps a key that signs",
    async () => {
      const home = mkdtempSync(path.join(scratchRoot, "secure-enclave-"));
      try {
        const shipped = path.join(home, "shipped", "jive-secure-enclave");
        mkdirSync(path.dirname(shipped), { recursive: true });
        copyFileSync(builtHelper, shipped);
        chmodSync(shipped, 0o644);
        const paths = jiveHomePaths(home);
        const { available, created, again, signature } = await e.Effect.runPromise(
          e.pipe(
            e.Effect.gen(function* () {
              const store = new SecureEnclaveKeyStore(
                { osPlatform: yield* OSPlatform, fs: yield* e.FileSystem.FileSystem },
                paths.secureEnclaveKeyFile,
                shipped,
                paths.secureEnclaveHelper,
              );
              const available = yield* store.isAvailable();
              const created = yield* store.create();
              return {
                available,
                created,
                again: yield* store.publicKey(),
                signature: yield* store.sign(new TextEncoder().encode("jive-sign-in-claim\nrequest")),
              };
            }),
            e.Effect.provide(e.pipe(platformWithHome(home), e.Layer.provideMerge(BunServices.layer))),
          ),
        );
        expect(available).toBe(true);
        expect(statSync(paths.secureEnclaveHelper).mode & 0o777).toBe(0o700);
        expect(statSync(paths.secureEnclaveKeyFile).mode & 0o777).toBe(0o600);
        expect(again).toBe(created);
        expect(await verifies({ publicKey: created, signature, message: "jive-sign-in-claim\nrequest" })).toBe(true);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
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

  test.each([
    { der: [], says: "not DER" },
    { der: [0x31, 6, 2, 1, 1, 2, 1, 1], says: "not DER" },
    { der: [0x30, 0], says: "not a P-256 ECDSA signature" },
    { der: [0x30, 3, 2, 1, 1], says: "not a P-256 ECDSA signature" },
    { der: [0x30, 6, 3, 1, 1, 2, 1, 1], says: "not a P-256 ECDSA signature" },
    { der: [0x30, 6, 2, 1, 1, 3, 1, 1], says: "not a P-256 ECDSA signature" },
    { der: [0x30, 38, 2, 33, ...Array.from({ length: 33 }, () => 1), 2, 1, 1], says: "not a P-256 ECDSA signature" },
    { der: [0x30, 38, 2, 1, 1, 2, 33, ...Array.from({ length: 33 }, () => 1)], says: "not a P-256 ECDSA signature" },
  ])("refuses $der", ({ der, says }) => {
    const refused = e.Effect.runSync(e.Effect.result(e.Effect.gen(() => rawSignatureOf(Uint8Array.from(der)))));
    expect(refused).toEqual(e.Result.fail(expect.objectContaining({ detail: expect.stringContaining(says) })));
  });
});
