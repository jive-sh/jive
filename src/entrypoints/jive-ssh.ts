import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { SSH_COMMAND_NAME } from "@/constants";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { sshConfigOption, sshOptions, type CommandLineOption } from "@/modules/ssh-wrappers/command-line";
import { organizationKey, organizationKeyProblem, SELECT_ORGANIZATION } from "@/modules/ssh-wrappers/organization";
import { problemLine, signingSessionOf } from "@/modules/ssh-wrappers/signing-session";
import { wrapperLogger } from "@/modules/ssh-wrappers/stderr-logger";
import { sshArgumentsThroughAgent } from "@/modules/ssh-wrappers/through-agent";

/** ssh's own exit code for its failures; jive-ssh stands in for ssh, so its refusals use it too. */
const REFUSED = 255;

/** Report the option name without printing the caller's path or socket. */
function identityFlag(options: ReadonlyArray<CommandLineOption>): e.Option.Option<string> {
  for (const { letter, maybeValue } of options) {
    if (letter === "i") return e.Option.some("-i");
    if (letter !== "o" || e.Option.isNone(maybeValue)) continue;
    const { keyword } = sshConfigOption(maybeValue.value);
    switch (keyword.toLowerCase()) {
      case "identityfile":
        return e.Option.some("-o IdentityFile");
      case "identityagent":
        return e.Option.some("-o IdentityAgent");
      case "identitiesonly":
        return e.Option.some("-o IdentitiesOnly");
    }
  }
  return e.Option.none();
}

const program = e.Effect.gen(function* () {
  const args = process.argv.slice(2);
  const options = sshOptions(args);
  const maybeIdentityFlag = identityFlag(options);
  if (e.Option.isSome(maybeIdentityFlag)) {
    yield* e.Effect.logError(`Remove ${maybeIdentityFlag.value}. Jive selects the SSH identity for your organization`);
    return REFUSED;
  }
  const osPlatform = yield* OSPlatform;
  const daemonClient = yield* modules.daemonClient;
  const homeDirectory = yield* osPlatform.getHomeDirectory();
  const showConfig = options.some(({ letter }) => letter === "G");
  const selected = organizationKey(homeDirectory, []);
  if (e.Result.isFailure(selected)) {
    yield* e.Effect.logError(selected.failure);
    return REFUSED;
  }
  const maybeKey = selected.success;
  // Git probes the SSH variant with -G before making a connection.
  if (!showConfig) {
    if (e.Option.isNone(maybeKey)) {
      yield* e.Effect.logError(SELECT_ORGANIZATION);
      return REFUSED;
    }
    const key = maybeKey.value;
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
  const publicKeyFile = e.Option.match(maybeKey, { onNone: () => "none", onSome: (key) => key.publicKeyFile });

  for (const option of options) {
    if (option.letter === "A") {
      yield* e.Effect.logWarning(`-A forwards jive's agent: while you are connected, the remote host can request signatures with your Jive organization keys`);
    }
    if (option.letter !== "o" || e.Option.isNone(option.maybeValue)) continue;
    const written = option.maybeValue.value;
    const { keyword, argument } = sshConfigOption(written);
    if (keyword.toLowerCase() === "forwardagent" && argument.toLowerCase() !== "no") {
      yield* e.Effect.logWarning(
        `-o ${written} forwards jive's agent: while you are connected, the remote host can request signatures with your Jive organization keys`,
      );
    }
  }

  const ran = yield* e.Effect.result(
    e.Effect.gen(() =>
      osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "ssh",
        args: [...sshArgumentsThroughAgent({ homeDirectory, publicKeyFile }), ...args],
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    ),
  );
  if (e.Result.isFailure(ran)) {
    yield* e.Effect.logError(`could not run ssh: ${ran.failure}`);
    return REFUSED;
  }
  return ran.success.exitCode;
});

e.Effect.runPromise(
  e.pipe(
    program,
    e.Effect.provide(DaemonClientImpl.Layer),
    e.Effect.provide(OSPlatformImpl.Layer),
    e.Effect.provide(wrapperLogger(SSH_COMMAND_NAME)),
    e.Effect.provide(BunServices.layer),
  ),
).then((exitCode) => process.exit(exitCode));
