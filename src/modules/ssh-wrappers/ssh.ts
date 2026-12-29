import * as e from "effect";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { modules } from "@/modules";
import { sshConfigOption, sshOptions, type CommandLineOption } from "./command-line";
import { organizationKey, organizationKeyProblem } from "./organization";
import { problemLine, signingSessionOf } from "./signing-session";
import { sshArgumentsThroughAgent } from "./through-agent";

/** Git expects OpenSSH's exit code when the connection fails. */
const REFUSED = 255;

/**
 * Report the option name without printing the caller's path or socket.
 * Rejects flags that could re-introduce a config file, alternate key/certificate, or hardware key
 * provider; see `sshArgumentsThroughAgent` in `./through-agent.ts` and `README.md` for the full
 * OpenSSH config-isolation rationale.
 */
function identityFlag(options: ReadonlyArray<CommandLineOption>): e.Option.Option<string> {
  for (const { letter, maybeValue } of options) {
    if (letter === "i") return e.Option.some("-i");
    if (letter === "F") return e.Option.some("-F");
    if (letter !== "o" || e.Option.isNone(maybeValue)) continue;
    const { keyword } = sshConfigOption(maybeValue.value);
    switch (keyword.toLowerCase()) {
      case "identityfile":
        return e.Option.some("-o IdentityFile");
      case "identityagent":
        return e.Option.some("-o IdentityAgent");
      case "identitiesonly":
        return e.Option.some("-o IdentitiesOnly");
      case "certificatefile":
        return e.Option.some("-o CertificateFile");
      case "pkcs11provider":
        return e.Option.some("-o PKCS11Provider");
      case "securitykeyprovider":
        return e.Option.some("-o SecurityKeyProvider");
    }
  }
  return e.Option.none();
}

export function* runSsh(organization: string, args: ReadonlyArray<string>) {
  const options = sshOptions(args);
  const maybeIdentityFlag = identityFlag(options);
  if (e.Option.isSome(maybeIdentityFlag)) {
    yield* e.Effect.logError(`Remove ${maybeIdentityFlag.value}. Jive selects the SSH identity for your organization`);
    return REFUSED;
  }
  const osPlatform = yield* OSPlatform;
  const homeDirectory = yield* osPlatform.getHomeDirectory();
  const selected = organizationKey(homeDirectory, organization);
  if (e.Result.isFailure(selected)) {
    yield* e.Effect.logError(selected.failure);
    return REFUSED;
  }
  const key = selected.success;
  // Git probes the SSH variant with -G before making a connection.
  if (!options.some(({ letter }) => letter === "G")) {
    const daemonClient = yield* modules.daemonClient;
    const session = signingSessionOf(yield* e.Effect.result(e.Effect.gen(() => daemonClient.getSession())));
    if (session._tag === "Blocked") {
      yield* e.Effect.logError(problemLine(session.problem));
      return REFUSED;
    }
    const answer = yield* e.Effect.result(e.Effect.gen(() => daemonClient.getOrganizationSshPublicKey({ organization })));
    const maybeProblem = organizationKeyProblem(key, answer);
    if (e.Option.isSome(maybeProblem)) {
      yield* e.Effect.logError(maybeProblem.value);
      return REFUSED;
    }
  }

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
        args: [...sshArgumentsThroughAgent({ homeDirectory, publicKeyFile: key.publicKeyFile }), ...args],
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
}
