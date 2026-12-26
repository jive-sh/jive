import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { SPAWN_PROCESS_DEFAULTS, type IOSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { startsWith } from "@/modules/security-key/bytes";
import { MachineKeyUnavailable, type KeyStorage } from "./interface";

/**
 * Where a machine's key can live. Each store keeps the key its own way and gives the same two things: the public key as
 * the raw uncompressed P-256 point, and ECDSA P-256 SHA-256 signatures as raw `r‖s`, both base64url, the form
 * `@jive-sh/server`'s `convex/model/machineKeys.ts` checks.
 */
export interface MachineKeyStore {
  readonly keyStorage: KeyStorage;
  /** Whether this machine can hold a key here at all (a Secure Enclave, a TPM, or always, for a file). */
  isAvailable(): EffectGen<boolean>;
  /** Whether a key is already kept here. */
  exists(): EffectGen<boolean>;
  /** Makes a key here and returns its public key. */
  create(): EffectGen<string, MachineKeyUnavailable>;
  /** The kept key's public key. */
  publicKey(): EffectGen<string, MachineKeyUnavailable>;
  sign(message: Uint8Array): EffectGen<string, MachineKeyUnavailable>;
}

export interface KeyStoreHost {
  readonly osPlatform: IOSPlatform;
  readonly fs: e.FileSystem.FileSystem;
}

const unavailable = (detail: string) => new MachineKeyUnavailable({ detail });
const toBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** Runs a host program; a nonzero exit fails with its own words. */
function* runTool(host: KeyStoreHost, input: { readonly command: string; readonly args: ReadonlyArray<string> }): EffectGen<string, MachineKeyUnavailable> {
  const result = yield* e.pipe(
    e.Effect.gen(() =>
      host.osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: input.command,
        args: [...input.args],
        maybeTimeoutMs: e.Option.some(20_000),
      }),
    ),
    e.Effect.mapError((reason) => unavailable(`could not run ${path.basename(input.command)}: ${reason}`)),
  );
  if (result.exitCode !== 0)
    return yield* unavailable(
      `${path.basename(input.command)} ${e.Option.getOrElse(e.Array.head(input.args), () => "")} exited ${result.exitCode}: ${result.stderr.trim()}`,
    );
  return result.stdout.trim();
}

/**
 * A Mac's Secure Enclave, through `jive-secure-enclave` (`native/secure-enclave/main.swift`), which jive's build ships
 * beside its commands in `native/bin` (`bundledHelper`). npm publishes it without its executable bit, so it runs from an
 * owner-only copy at `helper`, made again whenever the shipped one differs, as after an upgrade. The file at `keyFile`
 * is a handle only this Mac's Secure Enclave can use. Running jive from source, or a build made off a Mac, has no
 * helper, so the store reports itself unavailable.
 */
export class SecureEnclaveKeyStore implements MachineKeyStore {
  readonly keyStorage = "secure-enclave" as const;
  constructor(
    private readonly host: KeyStoreHost,
    private readonly keyFile: string,
    private readonly bundledHelper: string,
    private readonly helper: string,
  ) {}

  *isAvailable(): EffectGen<boolean> {
    if (process.platform !== "darwin") return false;
    const copied = yield* e.Effect.result(e.Effect.gen(() => this.copyHelper()));
    if (e.Result.isFailure(copied) || !copied.success) return false;
    const answered = yield* e.Effect.result(
      e.Effect.gen(() =>
        this.host.osPlatform.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: this.helper,
          args: ["available"],
          maybeTimeoutMs: e.Option.some(10_000),
        }),
      ),
    );
    return e.Result.isSuccess(answered) && answered.success.exitCode === 0;
  }

  /** Makes the runnable copy match the shipped helper; false when this jive ships none. */
  private *copyHelper(): EffectGen<boolean, e.PlatformError.PlatformError> {
    const fs = this.host.fs;
    if (!(yield* fs.exists(this.bundledHelper))) return false;
    const shipped = yield* fs.readFile(this.bundledHelper);
    const maybeCurrent = yield* e.Effect.option(fs.readFile(this.helper));
    if (e.Option.exists(maybeCurrent, (current) => Buffer.from(current).equals(Buffer.from(shipped)))) return true;
    yield* fs.makeDirectory(path.dirname(this.helper), { recursive: true, mode: 0o700 });
    const staging = `${this.helper}.${process.pid}.tmp`;
    yield* fs.writeFile(staging, shipped, { mode: 0o700 });
    yield* fs.chmod(staging, 0o700);
    yield* fs.rename(staging, this.helper);
    return true;
  }

  *exists(): EffectGen<boolean> {
    return yield* e.Effect.orElseSucceed(this.host.fs.exists(this.keyFile), () => false);
  }

  *create(): EffectGen<string, MachineKeyUnavailable> {
    yield* e.pipe(
      this.host.fs.makeDirectory(path.dirname(this.keyFile), { recursive: true, mode: 0o700 }),
      e.Effect.mapError((error) => unavailable(error.message)),
    );
    return yield* runTool(this.host, { command: this.helper, args: ["create", this.keyFile] });
  }

  *publicKey(): EffectGen<string, MachineKeyUnavailable> {
    return yield* runTool(this.host, { command: this.helper, args: ["public", this.keyFile] });
  }

  *sign(message: Uint8Array): EffectGen<string, MachineKeyUnavailable> {
    return yield* runTool(this.host, { command: this.helper, args: ["sign", this.keyFile, toBase64Url(message)] });
  }
}

/**
 * A Linux machine's TPM, through `tpm2-tools`. The key is made under the owner hierarchy's primary key, which the TPM
 * derives again from its own seed each time, so only the TPM-wrapped blobs (`key.pub`, `key.priv`) are kept, in
 * `directory`; they are useless off this TPM. Available when the kernel's TPM resource manager (`/dev/tpmrm0`) or a
 * TCTI named in `TPM2TOOLS_TCTI` is there and `tpm2_createprimary` is installed; a person who can't open the TPM (not in
 * the `tss` group) gets the file key instead. After each command the TPM's transient objects are flushed, so the TPM
 * never runs out of room for them, as it does without a resource manager.
 */
export class TpmKeyStore implements MachineKeyStore {
  readonly keyStorage = "tpm" as const;
  constructor(
    private readonly host: KeyStoreHost,
    private readonly directory: string,
  ) {}

  *isAvailable(): EffectGen<boolean> {
    if (process.platform !== "linux") return false;
    const device = "TPM2TOOLS_TCTI" in process.env || (yield* e.Effect.orElseSucceed(this.host.fs.exists("/dev/tpmrm0"), () => false));
    if (!device) return false;
    if (e.Option.isNone(yield* this.host.osPlatform.findExecutable("tpm2_createprimary"))) return false;
    const probed = yield* e.Effect.result(e.Effect.gen(() => this.tool("tpm2_getcap", ["properties-fixed"])));
    return e.Result.isSuccess(probed);
  }

  *exists(): EffectGen<boolean> {
    const fs = this.host.fs;
    const has = (name: string) => e.Effect.orElseSucceed(fs.exists(path.join(this.directory, name)), () => false);
    return (yield* has("key.pub")) && (yield* has("key.priv"));
  }

  *create(): EffectGen<string, MachineKeyUnavailable> {
    const fs = this.host.fs;
    yield* e.pipe(
      fs.makeDirectory(this.directory, { recursive: true, mode: 0o700 }),
      e.Effect.mapError((error) => unavailable(error.message)),
    );
    yield* this.primary();
    yield* this.tool("tpm2_create", [
      "-Q",
      "-C",
      this.file("primary.ctx"),
      "-G",
      "ecc256:ecdsa-sha256",
      "-u",
      this.file("key.pub"),
      "-r",
      this.file("key.priv"),
    ]);
    return yield* this.publicKey();
  }

  *publicKey(): EffectGen<string, MachineKeyUnavailable> {
    yield* this.loaded();
    yield* this.tool("tpm2_readpublic", ["-Q", "-c", this.file("key.ctx"), "-f", "der", "-o", this.file("key.der")]);
    const der = yield* e.pipe(
      this.host.fs.readFile(this.file("key.der")),
      e.Effect.mapError((error) => unavailable(error.message)),
    );
    // A P-256 SubjectPublicKeyInfo ends with the 65-byte uncompressed point.
    const point = der.subarray(-65);
    if (point.length < 65 || !startsWith(point, 0x04)) return yield* unavailable("the TPM's public key is not an uncompressed P-256 point");
    return toBase64Url(point);
  }

  *sign(message: Uint8Array): EffectGen<string, MachineKeyUnavailable> {
    const fs = this.host.fs;
    yield* this.loaded();
    const messageFile = this.file(`message.${process.pid}`);
    const signatureFile = this.file(`signature.${process.pid}`);
    yield* e.pipe(
      fs.writeFile(messageFile, message, { mode: 0o600 }),
      e.Effect.mapError((error) => unavailable(error.message)),
    );
    const signed = yield* e.pipe(
      e.Effect.gen(() =>
        this.tool("tpm2_sign", ["-Q", "-c", this.file("key.ctx"), "-g", "sha256", "-s", "ecdsa", "-f", "plain", "-o", signatureFile, messageFile]),
      ),
      e.Effect.andThen(
        e.pipe(
          fs.readFile(signatureFile),
          e.Effect.mapError((error) => unavailable(error.message)),
        ),
      ),
      e.Effect.ensuring(e.Effect.ignore(e.Effect.all([fs.remove(messageFile, { force: true }), fs.remove(signatureFile, { force: true })]))),
    );
    return toBase64Url(yield* rawSignatureOf(signed));
  }

  private file(name: string): string {
    return path.join(this.directory, name);
  }

  private *primary(): EffectGen<void, MachineKeyUnavailable> {
    yield* this.tool("tpm2_createprimary", ["-Q", "-C", "o", "-g", "sha256", "-G", "ecc256", "-c", this.file("primary.ctx")]);
  }

  private *loaded(): EffectGen<void, MachineKeyUnavailable> {
    yield* this.primary();
    yield* this.tool("tpm2_load", ["-Q", "-C", this.file("primary.ctx"), "-u", this.file("key.pub"), "-r", this.file("key.priv"), "-c", this.file("key.ctx")]);
  }

  private *tool(command: string, args: ReadonlyArray<string>): EffectGen<string, MachineKeyUnavailable> {
    const output = yield* runTool(this.host, { command, args });
    // Best-effort: with the kernel's resource manager there is nothing to flush and this changes nothing.
    yield* e.Effect.ignore(e.Effect.gen(() => runTool(this.host, { command: "tpm2_flushcontext", args: ["-t"] })));
    return output;
  }
}

/** The DER INTEGER `der` starts with, as 32 bytes, and what follows it; none when it starts with none, or with one longer than P-256's. */
function derInteger(der: Uint8Array): e.Option.Option<{ readonly padded: Uint8Array; readonly rest: Uint8Array }> {
  if (der.length < 2 || !startsWith(der, 0x02)) return e.Option.none();
  const end = 2 + new DataView(der.buffer, der.byteOffset, der.byteLength).getUint8(1);
  const bytes = der.subarray(2, end);
  const trimmed = startsWith(bytes, 0) ? bytes.subarray(1) : bytes;
  if (trimmed.length > 32) return e.Option.none();
  const padded = new Uint8Array(32);
  padded.set(trimmed, 32 - trimmed.length);
  return e.Option.some({ padded, rest: der.subarray(end) });
}

/** A DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`), as tpm2_sign writes one, as raw 32-byte r and s. */
export function* rawSignatureOf(der: Uint8Array): EffectGen<Uint8Array, MachineKeyUnavailable> {
  if (!startsWith(der, 0x30)) return yield* unavailable("the TPM's signature is not DER");
  const maybeRaw = e.pipe(
    derInteger(der.subarray(2)),
    e.Option.flatMap((r) => e.Option.map(derInteger(r.rest), (s) => new Uint8Array([...r.padded, ...s.padded]))),
  );
  if (e.Option.isNone(maybeRaw)) return yield* unavailable("the TPM's signature is not a P-256 ECDSA signature");
  return maybeRaw.value;
}

const StoredFileKey = e.Schema.Struct({ privateKeyPkcs8: e.Schema.NonEmptyString, publicKey: e.Schema.NonEmptyString });
const decodeStoredFileKey = e.Schema.decodeUnknownOption(e.Schema.fromJsonString(StoredFileKey));
const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;

/**
 * An owner-only file (`machine-key.json`, PKCS #8): what every machine can hold, used where it has no Secure Enclave or
 * TPM, or neither would make a key.
 */
export class FileKeyStore implements MachineKeyStore {
  readonly keyStorage = "file" as const;
  constructor(
    private readonly host: KeyStoreHost,
    private readonly keyFile: string,
  ) {}

  *isAvailable(): EffectGen<boolean> {
    return true;
  }

  *exists(): EffectGen<boolean> {
    return e.Option.isSome(yield* this.stored());
  }

  *create(): EffectGen<string, MachineKeyUnavailable> {
    const fs = this.host.fs;
    const pair = yield* e.Effect.tryPromise({
      try: () => crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]),
      catch: (cause) => unavailable(`could not create a machine key: ${String(cause)}`),
    });
    const exported = yield* e.Effect.tryPromise({
      try: async () => ({
        privateKeyPkcs8: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey))),
        publicKey: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
      }),
      catch: (cause) => unavailable(`could not export the new machine key: ${String(cause)}`),
    });
    // Written beside the target and renamed over it, owner-only, so no other user reads it and no reader sees half of it.
    const keyFile = this.keyFile;
    const staging = `${keyFile}.${process.pid}.tmp`;
    yield* e.pipe(
      e.Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(keyFile), { recursive: true, mode: 0o700 });
        yield* fs.writeFileString(staging, `${JSON.stringify(exported)}\n`, { mode: 0o600 });
        yield* fs.chmod(staging, 0o600);
        yield* fs.rename(staging, keyFile);
      }),
      e.Effect.mapError((error) => unavailable(`could not save the machine key to ${keyFile}: ${error.message}`)),
    );
    return exported.publicKey;
  }

  *publicKey(): EffectGen<string, MachineKeyUnavailable> {
    const maybeStored = yield* this.stored();
    if (e.Option.isNone(maybeStored)) return yield* unavailable(`${this.keyFile} holds no machine key`);
    return maybeStored.value.publicKey;
  }

  *sign(message: Uint8Array): EffectGen<string, MachineKeyUnavailable> {
    const maybeStored = yield* this.stored();
    if (e.Option.isNone(maybeStored)) return yield* unavailable(`${this.keyFile} holds no machine key`);
    const stored = maybeStored.value;
    const keyFile = this.keyFile;
    const privateKey = yield* e.Effect.tryPromise({
      try: () => crypto.subtle.importKey("pkcs8", Buffer.from(stored.privateKeyPkcs8, "base64url"), ALGORITHM, false, ["sign"]),
      catch: (cause) => unavailable(`${keyFile} does not hold a P-256 key: ${String(cause)}`),
    });
    const signature = yield* e.Effect.tryPromise({
      try: () => crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, message),
      catch: (cause) => unavailable(`could not sign with the machine key: ${String(cause)}`),
    });
    return toBase64Url(new Uint8Array(signature));
  }

  private *stored(): EffectGen<e.Option.Option<typeof StoredFileKey.Type>> {
    return e.Option.flatMap(yield* e.Effect.option(this.host.fs.readFileString(this.keyFile)), decodeStoredFileKey);
  }
}
