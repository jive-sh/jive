import * as e from "effect";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";

/** The real platform, read once. */
const realPlatform = e.Effect.runSync(
  e.pipe(
    e.Effect.gen(function* () {
      return yield* OSPlatform;
    }),
    e.Effect.provide(OSPlatformImpl.Layer),
  ),
);

/**
 * For tests: the host platform with `home` as its home directory. Bun reads HOME once at startup, so a test's own home
 * reaches the modules only this way. Running and finding programs go to the real platform, so code that runs one (the
 * Mac's computer name, a Secure Enclave or TPM probe) behaves as it does in jive.
 */
export const platformWithHome = (home: string) =>
  OSPlatformImpl.mockLayer({
    *getHomeDirectory() {
      return home;
    },
    *findExecutable(command: string) {
      return yield* realPlatform.findExecutable(command);
    },
    *findExecutableOnSearchPath(input) {
      return yield* realPlatform.findExecutableOnSearchPath(input);
    },
    *spawnProcess(input) {
      return yield* realPlatform.spawnProcess(input);
    },
  });
