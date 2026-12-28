import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, currentEnvironment } from "jive-abstract-library";
import { SIGNING_COMMAND_NAME } from "@/constants";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { sshKeygenOptions } from "@/modules/ssh-wrappers/command-line";
import { organizationKey, organizationKeyProblem, SELECT_ORGANIZATION } from "@/modules/ssh-wrappers/organization";
import { problemLine, signingSessionOf } from "@/modules/ssh-wrappers/signing-session";
import { wrapperLogger } from "@/modules/ssh-wrappers/stderr-logger";
import { sshKeygenEnvironmentThroughAgent } from "@/modules/ssh-wrappers/through-agent";

/** ssh-keygen's own exit code for its failures, which this program's refusals share. */
const REFUSED = 255;

const program = e.Effect.gen(function* () {
  const args = process.argv.slice(2);
  const osPlatform = yield* OSPlatform;
  const homeDirectory = yield* osPlatform.getHomeDirectory();
  const options = sshKeygenOptions(args);
  // ssh-keygen keeps the last -Y it is given.
  const maybeMode = e.Array.findLast(options, (option) => option.letter === "Y");
  if (e.Option.exists(maybeMode, ({ maybeValue }) => e.Option.contains(maybeValue, "sign"))) {
    const daemonClient = yield* modules.daemonClient;
    const keyOptions = options.filter(({ letter }) => letter === "f");
    const selected = organizationKey(homeDirectory, keyOptions);
    if (e.Result.isFailure(selected) || e.Option.isNone(selected.success)) {
      yield* e.Effect.logError(e.Result.isFailure(selected) ? selected.failure : SELECT_ORGANIZATION);
      return REFUSED;
    }
    const key = selected.success.value;
    const session = signingSessionOf(yield* e.Effect.result(e.Effect.gen(() => daemonClient.getSession())));
    if (session._tag === "Blocked") {
      yield* e.Effect.logError(problemLine(session.problem));
      return REFUSED;
    }
    const { organization } = key;
    const answer = yield* e.Effect.result(e.Effect.gen(() => daemonClient.getOrganizationSshPublicKey({ organization })));
    const maybeProblem = organizationKeyProblem(key, answer);
    if (e.Option.isSome(maybeProblem)) {
      yield* e.Effect.logError(maybeProblem.value);
      return REFUSED;
    }
    if (keyOptions.length === 0) args.unshift("-f", key.publicKeyFile);
  }
  const ran = yield* e.Effect.result(
    e.Effect.gen(() =>
      osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "ssh-keygen",
        args,
        maybeEnv: e.Option.some(sshKeygenEnvironmentThroughAgent({ inherited: currentEnvironment(), homeDirectory })),
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    ),
  );
  if (e.Result.isSuccess(ran)) return ran.success.exitCode;
  yield* e.Effect.logError(`could not run ssh-keygen: ${ran.failure}`);
  return REFUSED;
});

e.Effect.runPromise(
  e.pipe(
    program,
    e.Effect.provide(DaemonClientImpl.Layer),
    e.Effect.provide(OSPlatformImpl.Layer),
    e.Effect.provide(wrapperLogger(SIGNING_COMMAND_NAME)),
    e.Effect.provide(BunServices.layer),
  ),
).then((exitCode) => process.exit(exitCode));
