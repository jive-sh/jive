import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { TOOL_NAME } from "@/constants";
import { modules } from "@/modules";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "@/modules/daemon-client/interface";
import { ProvisionAnswer, jiveServerFailure, type NamedPipeline } from "@/modules/jive-server/interface";
import { ProvisionFailed, type IProvisioning } from "./interface";

const IN_PROGRESS_TIMEOUT_MS = 10 * 60 * 1000;
const NpmInstance = e.Schema.Struct({ packageName: e.Schema.NonEmptyString });

interface Request {
  readonly kind: string;
  readonly instance: unknown;
  readonly maybePipeline: e.Option.Option<NamedPipeline>;
}

/** One ask of the server, over whichever session this process provisions with. */
type Ask = e.Effect.Effect<ProvisionAnswer, ProvisionFailed>;

export class ProvisioningImpl
  extends implementing(modules.provisioning).uses(
    modules.session,
    modules.jiveServer,
    modules.daemonClient,
    modules.standardOutput,
    modules.pipelineIdentity,
    OSPlatform,
  )
  implements IProvisioning
{
  *ensure(request: Request): EffectGen<{ readonly instanceId: string; readonly outputs: Readonly<Record<string, string>> }, ProvisionFailed> {
    const { kind } = request;
    const ask = yield* this.route(request);
    const deadline = (yield* e.Clock.currentTimeMillis) + IN_PROGRESS_TIMEOUT_MS;
    while (true) {
      const answer = yield* ask;
      if (ProvisionAnswer.$is("Ready")(answer)) return { instanceId: answer.instanceId, outputs: answer.outputs };
      if (ProvisionAnswer.$is("Refused")(answer)) {
        return yield* new ProvisionFailed({ reason: `Jive refused to provision ${kind}: ${answer.reason}` });
      }
      if (ProvisionAnswer.$is("PersonNeeded")(answer)) {
        return yield* new ProvisionFailed({ reason: `${kind} needs a person first: ${answer.reason} (${answer.url})` });
      }
      if (ProvisionAnswer.$is("PasskeyApproval")(answer)) {
        const withPasskey = e.Option.match(answer.maybePasskeyId, {
          onNone: () => `register the organization's passkey for ${answer.rpId}`,
          onSome: (passkeyId) => `approve with the organization's passkey ${passkeyId}`,
        });
        return yield* new ProvisionFailed({
          reason: `${kind} needs the organization's passkey to ${withPasskey}: ${answer.reason} (${answer.url})`,
        });
      }
      if ((yield* e.Clock.currentTimeMillis) + answer.retryAfterSeconds * 1000 > deadline) {
        return yield* new ProvisionFailed({ reason: `another deploy was still provisioning this ${kind} instance after 10 minutes` });
      }
      yield* e.Effect.log(`Another deploy is provisioning this ${kind} instance; asking again in ${answer.retryAfterSeconds}s`);
      yield* e.Effect.sleep(e.Duration.seconds(answer.retryAfterSeconds));
    }
  }

  /**
   * A deploy job, signed in with `jive user login --cicd`, asks the server itself. Anything else is a person, whose session
   * only `jive-daemon` uses.
   */
  private *route({ kind, instance, maybePipeline }: Request): EffectGen<Ask, ProvisionFailed> {
    const { session: sessions, jiveServer, daemonClient, standardOutput, pipelineIdentity, OSPlatform: os } = this.dependencies;
    if (kind === "connector-package-registry") {
      if (e.Option.isSome(maybePipeline)) {
        return yield* new ProvisionFailed({ reason: "npm provisioning runs in the publishing job; leave out --repository and --environment" });
      }
      const maybeInstance = e.Schema.decodeUnknownOption(NpmInstance)(instance);
      if (e.Option.isNone(maybeInstance)) return yield* new ProvisionFailed({ reason: 'npm provisioning expects an instance with a nonempty "packageName"' });
      const { packageName } = maybeInstance.value;
      const maybeOrganization = yield* os.readEnv("JIVE_ORGANIZATION");
      const maybeRepositoryOwner = yield* os.readEnv("GITHUB_REPOSITORY_OWNER");
      return e.pipe(
        e.Effect.gen(() =>
          jiveServer.provisionOrganizationNpm({
            packageName,
            maybeOrganization,
            maybeRepositoryOwner,
            idToken: (audience) => pipelineIdentity.idToken(audience),
          }),
        ),
        e.Effect.mapError(
          (error) => new ProvisionFailed({ reason: `could not provision ${packageName} on the organization's server: ${jiveServerFailure(error)}` }),
        ),
      );
    }
    const maybeSession = yield* sessions.currentPipeline();
    if (e.Option.isSome(maybeSession)) {
      if (e.Option.isSome(maybePipeline)) {
        return yield* new ProvisionFailed({ reason: "a deploy job provisions for its own pipeline; leave out --repository and --environment" });
      }
      return e.pipe(
        e.Effect.gen(() => jiveServer.provision({ session: maybeSession.value, kind, instance, maybePipeline: e.Option.none() })),
        e.Effect.mapError((error) => new ProvisionFailed({ reason: `the server could not provision ${kind}: ${jiveServerFailure(error)}` })),
      );
    }
    if (e.Option.isNone(maybePipeline)) {
      return yield* new ProvisionFailed({
        reason: `name the pipeline that will use it with --repository <owner>/<name>; in a deploy job, run \`${TOOL_NAME} user login --cicd\` first`,
      });
    }
    if (!(yield* standardOutput.isPipe())) {
      return yield* new ProvisionFailed({
        reason:
          "what it prints may be a credential, so for a person it goes only to a pipe, never to a terminal or a file: pipe it to the program that uses it",
      });
    }
    const pipeline = maybePipeline.value;
    return e.pipe(
      e.Effect.gen(() => daemonClient.provision({ kind, instance, pipeline })),
      e.Effect.mapError((error) => new ProvisionFailed({ reason: daemonFailure(error) })),
    );
  }
}

/** What went wrong asking `jive-daemon`, which quotes nothing it answered. */
function daemonFailure(error: DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused): string {
  switch (error._tag) {
    case "DaemonNotRunning":
      return `jive-daemon, which holds your session, is not running (nothing listens on ${error.socketPath})`;
    case "DaemonDidNotAnswer":
      return `jive-daemon did not answer: ${error.detail}`;
    case "DaemonRefused":
      return `jive-daemon could not provision: ${error.message}; it may be an older version, so run \`${TOOL_NAME} upgrade\``;
  }
}
