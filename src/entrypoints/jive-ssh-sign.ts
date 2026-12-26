import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, currentEnvironment } from "jive-abstract-library";
import { SIGNING_COMMAND_NAME } from "@/constants";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { sshKeygenOptions } from "@/modules/ssh-wrappers/command-line";
import { namedOrganization, organizationKeyProblem } from "@/modules/ssh-wrappers/organization";
import { problemLine, signingSessionOf } from "@/modules/ssh-wrappers/signing-session";
import { wrapperLogger } from "@/modules/ssh-wrappers/stderr-logger";
import { sshKeygenEnvironmentThroughAgent } from "@/modules/ssh-wrappers/through-agent";

/**
 * What git runs for SSH signatures (`gpg.ssh.program`): stock ssh-keygen with every argument unchanged and jive's
 * agent as SSH_AUTH_SOCK, so `-Y sign -f ~/.jive/ssh/account.pub` signs with the personal account key (and
 * `-f ~/.jive/ssh/orgs/<org>.pub` signs with that organization's SSH key) through the agent, while git's other uses of
 * the program (`-Y verify`, `-Y find-principals`, `-Y check-novalidate`, `-l`) run as they would with ssh-keygen.
 * Before `-Y sign` it asks `jive-daemon` whether the key can sign, because the agent can only refuse with one byte
 * that ssh-keygen reports as `agent refused operation`. Setting `JIVE_SSH_ORGANIZATION` also ensures that
 * organization's public key is cached before signing. Its exit code is ssh-keygen's.
 */

/** ssh-keygen's own exit code for its failures, which this program's refusals share. */
const REFUSED = 255;

const program = e.Effect.gen(function* () {
  const args = process.argv.slice(2);
  const osPlatform = yield* OSPlatform;
  // ssh-keygen keeps the last -Y it is given.
  const maybeMode = e.Array.findLast(sshKeygenOptions(args), (option) => option.letter === "Y");
  if (e.Option.exists(maybeMode, ({ maybeValue }) => e.Option.contains(maybeValue, "sign"))) {
    const daemonClient = yield* modules.daemonClient;
    const session = signingSessionOf(yield* e.Effect.result(e.Effect.gen(() => daemonClient.getSession())));
    if (session._tag === "Blocked") {
      yield* e.Effect.logError(problemLine(session.problem));
      return REFUSED;
    }
    const named = namedOrganization();
    if (e.Result.isFailure(named)) {
      yield* e.Effect.logError(named.failure);
      return REFUSED;
    }
    const maybeOrganization = named.success;
    if (e.Option.isSome(maybeOrganization)) {
      const orgKey = yield* e.Effect.result(e.Effect.gen(() => daemonClient.getOrganizationSshPublicKey({ organization: maybeOrganization.value })));
      if (e.Result.isFailure(orgKey)) {
        yield* e.Effect.logError(organizationKeyProblem(orgKey.failure));
        return REFUSED;
      }
    }
  }
  const homeDirectory = yield* osPlatform.getHomeDirectory();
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
