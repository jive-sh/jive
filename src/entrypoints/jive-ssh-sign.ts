import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { OSPlatform, OSPlatformImpl } from "jive-abstract-library";
import { SIGNING_COMMAND_NAME } from "@/constants";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { organizationAgentClient } from "@/modules/signing-agent/organization-client";
import { sshKeygenInvocation } from "@/modules/ssh-wrappers/command-line";
import { runOrganizationWrapper } from "@/modules/ssh-wrappers/organization-agent";
import { signingRoute } from "@/modules/ssh-wrappers/organization-invocation";
import { problemLine, signingSessionOf } from "@/modules/ssh-wrappers/signing-session";
import { wrapperLogger } from "@/modules/ssh-wrappers/stderr-logger";
import { sshKeygenEnvironmentThroughAgent } from "@/modules/ssh-wrappers/through-agent";

/**
 * Git's `gpg.ssh.program` and a wrapper for signing files. Organization signing takes its selection from -f
 * or JIVE_SSH_ORG. The legacy `-Y sign -f ~/.jive/ssh/account.pub` signs through the server and git's other uses of the
 * program (`-Y verify`, `-Y find-principals`, `-Y check-novalidate`, `-l`) run as they would with ssh-keygen. Before
 * `-Y sign` it asks `jive-daemon` whether the key can sign, because the agent can only refuse with one byte that
 * ssh-keygen reports as `agent refused operation`. Its exit code is ssh-keygen's.
 */

/** ssh-keygen's own exit code for its failures, which this program's refusals share. */
const REFUSED = 255;

const program = e.Effect.gen(function* () {
  const args = process.argv.slice(2);
  const osPlatform = yield* OSPlatform;
  const homeDirectory = yield* osPlatform.getHomeDirectory();
  const invocation = sshKeygenInvocation(args);
  if (invocation.signing) {
    const routed = yield* runOrganizationWrapper({
      route: signingRoute({ ...invocation, homeDirectory, inherited: process.env }),
      homeDirectory, inherited: process.env, maybeAgent: e.Option.some(organizationAgentClient(homeDirectory)),
    });
    if (e.Option.isSome(routed)) return routed.value;
    const daemonClient = yield* modules.daemonClient;
    const session = signingSessionOf(yield* e.Effect.result(e.Effect.gen(() => daemonClient.getSession())));
    if (session._tag === "Blocked") {
      yield* e.Effect.logError(problemLine(session.problem));
      return REFUSED;
    }
  }
  const ran = yield* e.Effect.result(e.Effect.gen(() => osPlatform.spawnProcess({
    command: "ssh-keygen",
    args,
    env: sshKeygenEnvironmentThroughAgent({ inherited: process.env, homeDirectory }),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })));
  if (e.Result.isSuccess(ran)) return ran.success.exitCode;
  yield* e.Effect.logError(`could not run ssh-keygen: ${ran.failure}`);
  return REFUSED;
});

e.Effect.runPromise(e.pipe(
  program,
  e.Effect.provide(DaemonClientImpl.Layer),
  e.Effect.provide(OSPlatformImpl.Layer),
  e.Effect.provide(wrapperLogger(SIGNING_COMMAND_NAME)),
  e.Effect.provide(BunServices.layer),
)).then((exitCode) => process.exit(exitCode));
