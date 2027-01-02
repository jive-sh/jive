/**
 * Builds `native/bin/jive-secure-enclave`, the Swift helper that keeps a Mac's machine key in the Secure Enclave, as one
 * universal binary (Apple silicon and Intel) for jive's build to copy into the published package (`jive.library.copy`).
 * Only a Mac has the Swift toolchain, so jive's base task runs on macOS
 * (`native/secure-enclave/build-plan.ts`); per-platform cross-compile targets skip this helper, and a local build
 * elsewhere leaves it out, so jive on a Mac then keeps its machine key in a file, as it does wherever there is no
 * Secure Enclave. A CI base build that can't make the helper fails, so no release ships without it.
 *
 * Then it checks the helper as far as this machine allows: `available`, and on a Mac with a Secure Enclave a key made,
 * read back and used to sign, verified with WebCrypto. GitHub's macOS runners are virtual machines, which report no
 * Secure Enclave, so there the check ends at `available` answering 3.
 */
import { BunRuntime } from "@effect/platform-bun";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";

const here = import.meta.dir;
const binDirectory = path.join(here, "..", "bin");
const helper = path.join(binDirectory, "jive-secure-enclave");
mkdirSync(binDirectory, { recursive: true });

const run = (command: ReadonlyArray<string>) => {
  const result = Bun.spawnSync([...command], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString().trim() };
};
const mustRun = (command: ReadonlyArray<string>) => {
  const result = run(command);
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} exited ${result.exitCode}: ${result.stderr}`);
  return result;
};

const scratch = path.join(here, "..", "bin-check");

/** Makes a key in the Secure Enclave, reads it back and signs with it, and verifies the signature. */
const checkKey = e.Effect.gen(function* () {
  const keyFile = path.join(scratch, "key");
  const created = mustRun([helper, "create", keyFile]).stdout;
  if (mustRun([helper, "public", keyFile]).stdout !== created) throw new Error("the key read back has another public key");
  const message = new TextEncoder().encode("jive-sign-in-claim\ncheck");
  const signed = run([helper, "sign", keyFile, Buffer.from(message).toString("base64url")]);
  if (signed.exitCode !== 0) throw new Error(`sign exited ${signed.exitCode}: ${signed.stderr}`);
  const publicKey = yield* e.Effect.promise(() =>
    crypto.subtle.importKey("raw", Buffer.from(created, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]),
  );
  const verified = yield* e.Effect.promise(() =>
    crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, Buffer.from(signed.stdout, "base64url"), message),
  );
  if (!verified) throw new Error("the Secure Enclave's signature does not verify");
  yield* e.Effect.log("The Secure Enclave made a key, read it back and signed with it; the signature verifies");
});

const build = e.Effect.gen(function* () {
  const maybeBuildTarget = e.Option.map(e.Option.fromUndefinedOr(process.env["JIVE_BUILD_TARGET"]), (value) => value.trim());
  if (e.Option.isSome(maybeBuildTarget) && maybeBuildTarget.value !== "" && maybeBuildTarget.value !== "base") {
    yield* e.Effect.log(`Skipping ${helper} for build target ${maybeBuildTarget.value}; the base task builds it on macOS`);
    return;
  }

  if (process.platform !== "darwin") {
    if (e.Option.contains(e.Option.fromUndefinedOr(process.env["CI"]), "true"))
      throw new Error("jive-secure-enclave builds only on macOS; jive's base task must run on macOS (native/secure-enclave/build-plan.ts)");
    yield* e.Effect.log(`Not on macOS: leaving out ${helper}, so jive built here keeps a Mac's machine key in a file`);
    return;
  }

  const source = path.join(here, "main.swift");
  const slices = [
    { target: "arm64-apple-macos13", output: `${helper}-arm64` },
    { target: "x86_64-apple-macos13", output: `${helper}-x86_64` },
  ];
  for (const slice of slices) mustRun(["xcrun", "swiftc", "-O", "-target", slice.target, source, "-o", slice.output]);
  mustRun(["lipo", "-create", ...slices.map(({ output }) => output), "-output", helper]);
  for (const slice of slices) rmSync(slice.output, { force: true });
  // A binary must carry a signature to run on Apple silicon; lipo keeps each slice's, and an ad-hoc one is enough.
  mustRun(["codesign", "--force", "--sign", "-", helper]);
  chmodSync(helper, 0o755);
  yield* e.Effect.log(`Built ${helper}: ${mustRun(["lipo", "-archs", helper]).stdout}`);

  const available = run([helper, "available"]);
  if (available.exitCode === 3) {
    yield* e.Effect.log("This Mac has no Secure Enclave (a virtual machine, as GitHub's runners are): the helper answers 3, and jive falls back to a file key");
    return;
  }
  if (available.exitCode !== 0) throw new Error(`jive-secure-enclave available exited ${available.exitCode}: ${available.stderr}`);

  mkdirSync(scratch, { recursive: true });
  yield* e.Effect.ensuring(
    checkKey,
    e.Effect.sync(() => rmSync(scratch, { recursive: true, force: true })),
  );
});

// A throw above is a defect, which runMain prints before it exits 1, as Bun does with an uncaught one.
BunRuntime.runMain(e.pipe(build, e.Effect.provide(Cli.terminalLogger)));
