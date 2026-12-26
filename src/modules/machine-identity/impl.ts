import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { hostname } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { MachineKeyUnavailable, type IMachineIdentity, type MachineDescription } from "./interface";
import { FileKeyStore, SecureEnclaveKeyStore, TpmKeyStore, type MachineKeyStore } from "./key-stores";

/**
 * Keeps the machine's key in hardware where the machine has it, so it can sign but never be read out: the Secure
 * Enclave on a Mac, a TPM on Linux. Elsewhere, or when the hardware won't make a key, an owner-only file. A key already
 * in hardware is always the one used; a machine whose key is still a file gets a hardware key the first time hardware is
 * there, so its key, and so its key name and trust, change once.
 */

/** Where `jive-secure-enclave` ships in an installed jive: `native/bin`, beside the package's `bin` holding this command. */
const secureEnclaveHelper = (): string => path.join(path.dirname(process.execPath), "..", "native", "bin", "jive-secure-enclave");

export class MachineIdentityImpl extends implementing(modules.machineIdentity).uses(OSPlatform, e.FileSystem.FileSystem) implements IMachineIdentity {
  /** One choice at a time, so two first requests in one process never make two keys. */
  private readonly choosing = e.Semaphore.makeUnsafe(1);
  private readonly chosen = e.Ref.makeUnsafe(e.Option.none<{ readonly store: MachineKeyStore; readonly publicKey: string }>());

  *describe(): EffectGen<MachineDescription, MachineKeyUnavailable> {
    const { store, publicKey } = yield* this.key();
    return { publicKey, keyStorage: store.keyStorage, osName: yield* this.osName() };
  }

  *sign(message: string): EffectGen<string, MachineKeyUnavailable> {
    const { store } = yield* this.key();
    return yield* store.sign(new TextEncoder().encode(message));
  }

  private *key(): EffectGen<{ readonly store: MachineKeyStore; readonly publicKey: string }, MachineKeyUnavailable> {
    return yield* e.Semaphore.withPermits(
      this.choosing,
      1,
    )(
      e.Effect.gen({ self: this }, function* () {
        const maybeChosen = yield* e.Ref.get(this.chosen);
        if (e.Option.isSome(maybeChosen)) return maybeChosen.value;
        const chosen = yield* this.choose();
        yield* e.Ref.set(this.chosen, e.Option.some(chosen));
        return chosen;
      }),
    );
  }

  private *choose(): EffectGen<{ readonly store: MachineKeyStore; readonly publicKey: string }, MachineKeyUnavailable> {
    const host = { osPlatform: this.dependencies.OSPlatform, fs: this.getDependency(e.FileSystem.FileSystem) };
    const paths = jiveHomePaths(yield* host.osPlatform.getHomeDirectory());
    const hardware: ReadonlyArray<MachineKeyStore> = [
      new SecureEnclaveKeyStore(host, paths.secureEnclaveKeyFile, secureEnclaveHelper(), paths.secureEnclaveHelper),
      new TpmKeyStore(host, paths.tpmKeyDirectory),
    ];
    for (const store of hardware) {
      if (!(yield* store.isAvailable())) continue;
      const kept = (yield* store.exists())
        ? yield* e.Effect.result(e.Effect.gen(() => store.publicKey()))
        : yield* e.Effect.result(e.Effect.gen(() => store.create()));
      if (e.Result.isSuccess(kept)) {
        yield* e.Effect.log(`This machine's key is in its ${store.keyStorage === "tpm" ? "TPM" : "Secure Enclave"}`);
        return { store, publicKey: kept.success };
      }
      yield* e.Effect.logWarning(`This machine's ${store.keyStorage} could not keep its key, so it is kept in a file: ${kept.failure.detail}`);
    }
    const file = new FileKeyStore(host, paths.machineKeyFile);
    const publicKey = (yield* file.exists()) ? yield* file.publicKey() : yield* file.create();
    return { store: file, publicKey };
  }

  /** macOS's Computer Name (`scutil --get ComputerName`), which is what a person calls the Mac; elsewhere the host name. */
  private *osName(): EffectGen<string> {
    if (process.platform === "darwin") {
      const named = yield* e.Effect.result(
        e.Effect.gen(() =>
          this.dependencies.OSPlatform.spawnProcess({
            ...SPAWN_PROCESS_DEFAULTS,
            command: "/usr/sbin/scutil",
            args: ["--get", "ComputerName"],
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }),
        ),
      );
      if (e.Result.isSuccess(named) && named.success.exitCode === 0 && named.success.stdout.trim() !== "") return named.success.stdout.trim();
    }
    return hostname();
  }
}
