import * as e from "effect";
import { effunct } from "effective-modules";
import { Cli, OSPlatform } from "jive-abstract-library";
import { TOOL_NAME } from "@/constants";
import { BadPreconditionsError, NotLoggedInError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { ChallengeId, type PendingOrganizationChallenge } from "@/modules/jive-server/organization-two-factor";
import { isCiContext } from "@/modules/session/ci-context";

function describeRequest(request: PendingOrganizationChallenge): string {
  const seconds = Math.ceil((request.expiresAt - request.serverNow) / 1_000);
  return [
    `Request  ${request.challengeId}`,
    `From     ${request.actor === "human" ? "Person" : "Agent"}`,
    `Action   ${request.actionLabel}`,
    `Resource ${request.resourceTypeLabel}`,
    `Target   ${request.targetLabel}`,
    `Change   ${request.changeSummary}`,
    `Expires  in ${seconds}s`,
  ].join("\n");
}

function* personSession(action: "list" | "deny") {
  const sessions = yield* modules.session;
  if (yield* isCiContext(yield* OSPlatform, sessions)) {
    return yield* new BadPreconditionsError({
      cause: `CI jobs cannot ${action} two-factor requests`,
      fix: `Run \`${TOOL_NAME} user login\` on your computer and try again there`,
    });
  }
  const maybeSession = yield* sessions.currentUser();
  if (e.Option.isNone(maybeSession)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
  return maybeSession.value;
}

export function twoFactorCommands(organization: string) {
  return Cli.group("Review two-factor requests", {
    deny: Cli.command({
      description: "Deny one pending two-factor request by its challenge ID",
      flags: {},
      *run({ args }) {
        const maybeChallengeId = e.Option.filter(e.Array.head(args), e.Schema.is(ChallengeId));
        if (args.length !== 1 || e.Option.isNone(maybeChallengeId)) {
          return yield* new UsageError({
            command: ["org", organization, "two-factor", "deny"],
            problems: ["Give exactly one challenge ID from the two-factor list"],
          });
        }
        const challengeId = maybeChallengeId.value;
        const session = yield* personSession("deny");
        const server = yield* modules.jiveServer;
        const result = yield* e.Effect.result(
          effunct(function* () {
            return yield* server.denyOrganizationChallenge({ session, organization, challengeId });
          })(),
        );
        if (e.Result.isFailure(result)) {
          return yield* new BadPreconditionsError({
            cause: "Jive could not confirm the denial",
            fix: `Run \`${TOOL_NAME} org ${organization} two-factor list\` to check whether the request is still pending`,
          });
        }
        yield* e.Effect.log(`Denied request ${challengeId}`);
      },
    }),
    list: Cli.command({
      description: "List pending two-factor requests",
      flags: {},
      *run({ args }) {
        if (args.length > 0) {
          return yield* new UsageError({ command: ["org", organization, "two-factor", "list"], problems: ["list takes no arguments"] });
        }

        const session = yield* personSession("list");

        const server = yield* modules.jiveServer;
        const result = yield* e.Effect.result(
          effunct(function* () {
            return yield* server.listPendingOrganizationChallenges({ session, organization });
          })(),
        );
        if (e.Result.isFailure(result)) {
          if (result.failure._tag === "JiveServerUnreachable") {
            return yield* new BadPreconditionsError({
              cause: "Could not reach Jive to list two-factor requests",
              fix: "Check your connection and try again",
            });
          }
          return yield* new BadPreconditionsError({
            cause: "Jive could not provide a valid list of two-factor requests",
            fix: "Check your organization access and try again",
          });
        }
        yield* e.Effect.log(result.success.length === 0 ? "No pending two-factor requests" : result.success.map(describeRequest).join("\n\n"));
      },
    }),
  });
}
