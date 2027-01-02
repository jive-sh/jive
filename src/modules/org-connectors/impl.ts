import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import { TOOL_NAME } from "@/constants";
import { NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { jiveServerFailure, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import type { OrganizationIdentity } from "@/modules/jive-server/organization-domain";
import type { ConnectResult, DiscoveredCatalog, OnResult, ResolvedConnection } from "@/modules/jive-server/organization-connectors";
import { approvalReviewUrl, ChallengeId, TwoFactorApprovalChallenge } from "@/modules/jive-server/organization-two-factor";
import { isCiContext } from "@/modules/session/ci-context";
import type { CiJobSession } from "@/modules/session/ci-job";
import { OrgConnectorFailed, type DiscoveredForConnect, type DiscoveredForOn, type IOrgConnectors } from "./interface";

type CallerMode = e.Data.TaggedEnum<{
  User: { readonly session: Session };
  Ci: { readonly maybeSession: e.Option.Option<CiJobSession> };
}>;

const APPROVAL_POLL_INTERVAL_MS = 2_000;

const failed = (reason: string) => new OrgConnectorFailed({ reason, maybeFix: e.Option.none() });

const isChallengeId = e.Schema.is(ChallengeId);
const decodeApprovalChallenge = e.Schema.decodeUnknownOption(TwoFactorApprovalChallenge);

function formatApprovalChallenge({ challenge, reviewUrl }: { readonly challenge: TwoFactorApprovalChallenge; readonly reviewUrl: string }): string {
  return [
    "Approval required before running this action:",
    `Request  ${challenge.challengeId}`,
    `Action   ${challenge.actionLabel}`,
    `Resource ${challenge.resourceTypeLabel}`,
    `Target   ${challenge.targetLabel}`,
    `Change   ${challenge.changeSummary}`,
    `Approve  ${reviewUrl}`,
  ].join("\n");
}

export class OrgConnectorsImpl
  extends implementing(modules.orgConnectors).uses(modules.session, modules.jiveServer, modules.prompt, modules.browser, OSPlatform)
  implements IOrgConnectors
{
  *listWorkflows(organization: string): ReturnType<IOrgConnectors["listWorkflows"]> {
    const mode = yield* this.requireCallerMode(organization);
    if (mode._tag === "Ci") return yield* failed("Listing workflows requires a signed-in organization member. Run `jive user login` outside CI.");
    return yield* this.callAsUser(mode.session, (session) => this.dependencies.jiveServer.listOrganizationWorkflows({ session, organization }));
  }

  *discover(organization: string): EffectGen<DiscoveredCatalog, NotLoggedInError | OrgConnectorFailed> {
    const { catalog } = yield* this.discoverForOn(organization);
    return catalog;
  }

  *discoverForOn(organization: string): EffectGen<DiscoveredForOn, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(organization);
    const { jiveServer } = this.dependencies;
    const reply =
      mode._tag === "Ci"
        ? yield* this.callAsJob(mode.maybeSession, (session) => jiveServer.discoverOrganizationConnectorsAsCi({ organization, session }))
        : yield* this.callAsUser(mode.session, (session) => jiveServer.discoverOrganizationConnectors({ session, organization }));
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { catalog: reply, callerKind: mode._tag === "Ci" ? "ci" : "user" };
  }

  *discoverForConnect(organization: string): EffectGen<DiscoveredForConnect, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(organization, "Connecting connectors");
    const reply = yield* this.callAsUser(session, (liveSession) =>
      this.dependencies.jiveServer.discoverOrganizationConnectors({ session: liveSession, organization }),
    );
    if (reply.status === "refused") return yield* failed(reply.reason);
    const maybeIdentity = yield* e.Effect.orElseSucceed(
      e.Effect.gen(() => this.dependencies.jiveServer.organizationIdentity({ session, organization })),
      () => e.Option.none<OrganizationIdentity>(),
    );
    return { catalog: reply, maybeIdentity };
  }

  *connect(input: Parameters<IOrgConnectors["connect"]>[0]): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(input.organization, "Connecting connectors");
    return yield* this.callAsUser(session, (liveSession) => this.dependencies.jiveServer.connectOrganizationConnector({ ...input, session: liveSession }));
  }

  *pollConnect(input: Parameters<IOrgConnectors["pollConnect"]>[0]): EffectGen<ConnectResult, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(input.organization, "Connecting connectors");
    return yield* this.callAsUser(session, (liveSession) => this.dependencies.jiveServer.pollOrganizationConnect({ ...input, session: liveSession }));
  }

  *disconnect(
    input: Parameters<IOrgConnectors["disconnect"]>[0],
  ): EffectGen<{ readonly connectionId: string; readonly maybeRef: e.Option.Option<string> }, NotLoggedInError | OrgConnectorFailed> {
    const session = yield* this.requireOwnerSession(input.organization, "Disconnecting connectors");
    const reply = yield* this.callAsUser(session, (liveSession) =>
      this.dependencies.jiveServer.disconnectOrganizationConnector({ ...input, session: liveSession }),
    );
    if (reply.status === "refused") return yield* failed(reply.reason);
    return { connectionId: reply.connectionId, maybeRef: reply.ref };
  }

  *invoke(
    input: Parameters<IOrgConnectors["invoke"]>[0],
  ): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(input.organization);
    const reply =
      mode._tag === "Ci"
        ? yield* this.invokeAsJob(mode.maybeSession, input)
        : yield* this.callAsUser(mode.session, (liveSession) =>
            this.dependencies.jiveServer.invokeOrganizationConnector({
              ...input,
              session: liveSession,
              maybeTwoFactorApprovalId: e.Option.none(),
            }),
          );
    if (reply.status === "refused") return yield* failed(reply.reason);
    if (reply.status === "two_factor_required") {
      if (mode._tag === "Ci") return yield* failed("This action requires approval. The CI job cannot approve it.");
      return yield* this.handleTwoFactorChallenge({ initialSession: mode.session, input, reply });
    }
    return { connection: reply.connection, result: reply.result };
  }

  private *handleTwoFactorChallenge({
    initialSession,
    input,
    reply,
  }: {
    readonly initialSession: Session;
    readonly input: Parameters<IOrgConnectors["invoke"]>[0];
    readonly reply: Extract<OnResult, { readonly status: "two_factor_required" }>;
  }): EffectGen<{ readonly connection: ResolvedConnection; readonly result: unknown }, NotLoggedInError | OrgConnectorFailed> {
    if (!isChallengeId(reply.challengeId)) return yield* failed("The organization returned an invalid approval request ID.");
    const maybeChallenge = decodeApprovalChallenge(reply);
    if (e.Option.isNone(maybeChallenge)) return yield* failed("The organization returned invalid approval request details.");
    const challenge = maybeChallenge.value;
    const reviewUrl = approvalReviewUrl({ organization: input.organization, challengeId: challenge.challengeId });
    yield* e.Effect.log(formatApprovalChallenge({ challenge, reviewUrl }));

    const interactive = yield* this.dependencies.prompt.isInteractive();
    if (!interactive) {
      return yield* new OrgConnectorFailed({
        reason: `This action requires approval. Request ID: ${challenge.challengeId}.`,
        maybeFix: e.Option.some(
          `Run this command in an interactive terminal to wait for approval, open ${reviewUrl} to review it, or deny it with \`${TOOL_NAME} org ${input.organization} two-factor deny ${challenge.challengeId}\`.`,
        ),
      });
    }

    yield* e.Effect.log(
      `Waiting for approval (press Ctrl-C to cancel, or deny with \`${TOOL_NAME} org ${input.organization} two-factor deny ${challenge.challengeId}\`)...`,
    );

    const browser = this.dependencies.browser;
    yield* e.pipe(
      e.Effect.gen({ self: this }, function* () {
        yield* e.pipe(
          e.Effect.gen(() => browser.open(reviewUrl)),
          e.Effect.catch((reason) => e.Effect.logWarning(`${reason}; open the page yourself`)),
        );
        yield* this.waitForTwoFactorApproval({
          initialSession,
          organization: input.organization,
          challengeId: challenge.challengeId,
        });
      }),
      e.Effect.onInterrupt(() => e.Effect.log("Approval wait cancelled. The action was not retried.")),
    );

    yield* this.ensureSamePersonalSession({ organization: input.organization, initialSession });
    yield* e.Effect.log(`Approval confirmed for request ${challenge.challengeId}. Retrying the action...`);

    const retried = yield* this.callAsUser(initialSession, (liveSession) =>
      this.dependencies.jiveServer.invokeOrganizationConnector({
        ...input,
        session: liveSession,
        maybeTwoFactorApprovalId: e.Option.some(challenge.challengeId),
      }),
    );
    if (retried.status === "refused") return yield* failed(retried.reason);
    if (retried.status === "two_factor_required") {
      return yield* failed("The organization did not accept the approval for this action. Stopped without retrying again.");
    }
    return { connection: retried.connection, result: retried.result };
  }

  private *waitForTwoFactorApproval({
    initialSession,
    organization,
    challengeId,
  }: {
    readonly initialSession: Session;
    readonly organization: string;
    readonly challengeId: string;
  }): EffectGen<void, NotLoggedInError | OrgConnectorFailed> {
    while (true) {
      yield* this.ensureSamePersonalSession({ organization, initialSession });
      const attempt = yield* e.Effect.result(
        e.Effect.gen(() =>
          this.dependencies.jiveServer.getOrganizationChallenge({
            session: initialSession,
            organization,
            challengeId,
          }),
        ),
      );
      if (e.Result.isFailure(attempt)) {
        const failure = attempt.failure;
        if (failure._tag === "JiveServerUnreachable") {
          return yield* new OrgConnectorFailed({
            reason: "Could not reach Jive while waiting for approval. The action was not retried.",
            maybeFix: e.Option.some(`Check your connection and run \`${TOOL_NAME} org ${organization} two-factor list\`.`),
          });
        }
        const checked = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.session.checkWithServer(initialSession, { renew: false })));
        if (e.Result.isSuccess(checked) && e.Option.isNone(checked.success)) {
          return yield* new NotLoggedInError({ maybeReason: e.Option.some("your Jive session has expired or was ended") });
        }
        return yield* new OrgConnectorFailed({
          reason: "Jive could not confirm the approval request status. The action was not retried.",
          maybeFix: e.Option.some(`Run \`${TOOL_NAME} org ${organization} two-factor list\` to check the request status.`),
        });
      }
      const lookup = attempt.success;
      if (lookup.status === "missing") {
        return yield* new OrgConnectorFailed({
          reason: `Approval request ${challengeId} is no longer available. The action was not retried.`,
          maybeFix: e.Option.some(`Run \`${TOOL_NAME} org ${organization} two-factor list\` or run the command again.`),
        });
      }
      const current = lookup.challenge;
      switch (current.status) {
        case "denied":
          return yield* failed(`Approval request ${challengeId} was denied. The action was not retried.`);
        case "expired":
          return yield* new OrgConnectorFailed({
            reason: `Approval request ${challengeId} expired before it was approved. The action was not retried.`,
            maybeFix: e.Option.some("Run the command again to open a new approval request."),
          });
        case "consumed":
          return yield* new OrgConnectorFailed({
            reason: `Approval request ${challengeId} was already used. The action was not retried.`,
            maybeFix: e.Option.some("Run the command again if you still need to perform this action."),
          });
        case "approved":
          if (current.expiresAt <= current.serverNow) {
            return yield* new OrgConnectorFailed({
              reason: `Approval request ${challengeId} expired before the action could be retried. The action was not retried.`,
              maybeFix: e.Option.some("Run the command again to open a new approval request."),
            });
          }
          return;
        case "pending": {
          const remainingMs = current.expiresAt - current.serverNow;
          if (remainingMs <= 0) {
            return yield* new OrgConnectorFailed({
              reason: `Approval request ${challengeId} expired before it was approved. The action was not retried.`,
              maybeFix: e.Option.some("Run the command again to open a new approval request."),
            });
          }
          yield* e.Effect.sleep(e.Duration.millis(Math.min(APPROVAL_POLL_INTERVAL_MS, remainingMs)));
          break;
        }
      }
    }
  }

  private *ensureSamePersonalSession({
    organization,
    initialSession,
  }: {
    readonly organization: string;
    readonly initialSession: Session;
  }): EffectGen<void, NotLoggedInError | OrgConnectorFailed> {
    const { session, OSPlatform: os } = this.dependencies;
    const maybeCiJob = yield* session.currentCiJob(organization);
    if (e.Option.isSome(maybeCiJob) || (yield* isCiContext(os, session))) {
      return yield* failed("This command is no longer running under the original personal session. Stopped without retrying the action.");
    }
    const maybeCurrentUser = yield* session.currentUser();
    if (e.Option.isNone(maybeCurrentUser)) {
      return yield* new NotLoggedInError({ maybeReason: e.Option.some("your Jive session ended while waiting for approval") });
    }
    if (maybeCurrentUser.value.sessionToken !== initialSession.sessionToken) {
      return yield* new OrgConnectorFailed({
        reason: "Your Jive session changed while waiting for approval. Stopped without retrying the action.",
        maybeFix: e.Option.some("Run the command again under your current session."),
      });
    }
  }

  private *invokeAsJob(
    maybeSession: e.Option.Option<CiJobSession>,
    { maybeWorkflow, ...request }: Parameters<IOrgConnectors["invoke"]>[0],
  ): EffectGen<OnResult, OrgConnectorFailed> {
    if (e.Option.isSome(maybeWorkflow)) {
      return yield* failed("CI jobs may not pass --workflow; organization repository bindings apply automatically");
    }
    return yield* this.callAsJob(maybeSession, (session) => this.dependencies.jiveServer.invokeOrganizationConnectorAsCi({ ...request, session }));
  }

  /** A runner may have a saved personal session. CI markers only rule out using it, never authorize a request. */
  private *requireCallerMode(organization: string): EffectGen<CallerMode, NotLoggedInError> {
    const { session, OSPlatform: os } = this.dependencies;
    const maybeSession = yield* session.currentCiJob(organization);
    if (e.Option.isSome(maybeSession) || (yield* isCiContext(os, session))) {
      return { _tag: "Ci", maybeSession };
    }
    const maybeUser = yield* session.currentUser();
    if (e.Option.isNone(maybeUser)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    return { _tag: "User", session: maybeUser.value };
  }

  private *requireOwnerSession(organization: string, action: string): EffectGen<Session, NotLoggedInError | OrgConnectorFailed> {
    const mode = yield* this.requireCallerMode(organization);
    if (mode._tag === "Ci") {
      return yield* new OrgConnectorFailed({
        reason: `${action} requires a signed-in organization owner, not a CI job.`,
        maybeFix: e.Option.some("Run this command interactively after `jive user login` as an organization owner."),
      });
    }
    return mode.session;
  }

  private *callAsJob<A>(
    maybeSession: e.Option.Option<CiJobSession>,
    call: (session: CiJobSession) => EffectGen<A, JiveServerError>,
  ): EffectGen<A, OrgConnectorFailed> {
    if (e.Option.isNone(maybeSession)) {
      return yield* new OrgConnectorFailed({
        reason: "This job has no active CI session for the requested organization.",
        maybeFix: e.Option.some("Run `jive login --ci` in this job before using connectors."),
      });
    }
    return yield* e.pipe(
      e.Effect.gen(() => call(maybeSession.value)),
      e.Effect.mapError((error) => failed(jiveServerFailure(error))),
    );
  }

  private *callAsUser<A>(session: Session, call: (session: Session) => EffectGen<A, JiveServerError>): EffectGen<A, NotLoggedInError | OrgConnectorFailed> {
    const attempt = yield* e.Effect.result(e.Effect.gen(() => call(session)));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    const failure = attempt.failure;
    if (failure._tag === "JiveServerRefused") {
      const checked = yield* e.Effect.result(e.Effect.gen(() => this.dependencies.session.checkWithServer(session, { renew: false })));
      if (e.Result.isSuccess(checked) && e.Option.isNone(checked.success)) {
        return yield* new NotLoggedInError({ maybeReason: e.Option.some("your Jive session has expired or was ended") });
      }
    }
    return yield* failed(jiveServerFailure(failure));
  }
}
