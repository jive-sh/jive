import * as e from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, currentEnvironment } from "jive-abstract-library";
import { SIGNING_COMMAND_NAME } from "@/constants";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { sshKeygenOptions } from "@/modules/ssh-wrappers/command-line";
import { organizationKeyProblem, signingKey } from "@/modules/ssh-wrappers/organization";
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
    const selected = signingKey(homeDirectory, options);
    if (e.Result.isFailure(selected)) {
      yield* e.Effect.logError(selected.failure);
      return REFUSED;
    }
    const key = selected.success;
    const daemonClient = yield* modules.daemonClient;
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

/** The exit code of a failure nothing above expects. */
const UNEXPECTED = 1;

/** The one line such a failure gets: its class's name alone, since its message may hold a key, a token or the text being signed. */
function unexpectedFailure(cause: e.Cause.Cause<unknown>): string {
  const squashed = e.Cause.squash(cause);
  const name = squashed instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(squashed.name) ? squashed.name : "failure";
  return `stopped by an unexpected ${name}`;
}

BunRuntime.runMain(
  e.pipe(
    program,
    e.Effect.provide(DaemonClientImpl.Layer),
    e.Effect.provide(OSPlatformImpl.Layer),
    // Git reads the signature from stdout, where runMain's own report would go, so the failure is said here, on stderr.
    // An interruption (SIGINT or SIGTERM) goes on to runMain, which exits 130.
    e.Effect.catchCause((cause) =>
      e.Cause.hasInterruptsOnly(cause) ? e.Effect.failCause(cause) : e.Effect.as(e.Effect.logError(unexpectedFailure(cause)), UNEXPECTED),
    ),
    e.Effect.provide(wrapperLogger(SIGNING_COMMAND_NAME)),
    e.Effect.provide(BunServices.layer),
    // After the layers are released, as before: runMain alone would end a run that succeeds with 0, whatever ssh-keygen said.
    e.Effect.flatMap((exitCode) => e.Effect.sync(() => process.exit(exitCode))),
  ),
  { disableErrorReporting: true },
);
