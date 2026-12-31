import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { BadPreconditionsError, NotLoggedInError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";

export const userWhoami = Cli.command({
  description: "Show your handle, organizations and teams\nUse the listed names with `jive org`.",
  flags: {},
  *run({ args }) {
    if (args.length > 0) return yield* new UsageError({ command: ["user", "whoami"], problems: ["whoami takes no arguments"] });
    const client = yield* modules.daemonClient;
    const answer = yield* e.Effect.result(e.Effect.gen(() => client.whoAmI({ includeOrganizations: true })));
    if (e.Result.isFailure(answer)) return yield* new BadPreconditionsError(daemonProblem(answer.failure));
    const status = answer.success;
    if (status._tag === "SignedOut") return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    if (status._tag === "SigningIn") {
      return yield* new BadPreconditionsError({ cause: "Jive sign-in is in progress", fix: "Finish the sign-in, then run the command again" });
    }
    const account = e.Option.getOrElse(status.username, () => "an account whose name this machine has not saved yet");
    const handle = status.confirmedByServer ? account : `${account} (not confirmed: can't reach Jive's server)`;
    const maybeNames = status.confirmedByServer ? e.Option.fromUndefinedOr(status.organizations) : e.Option.none();
    const organizations = e.Option.match(maybeNames, {
      onNone: () => "Organizations unavailable",
      onSome: (names) => {
        if (names.length === 0) return "No organizations";
        const memberships = e.Option.getOrElse(e.Option.fromUndefinedOr(status.organizationTeams), () => []);
        const byName = new Map(memberships.map(({ organization, teams }) => [organization, teams] as const));
        const domains = e.Option.getOrElse(e.Option.fromUndefinedOr(status.organizationDomains), () => []);
        const domainByName = new Map(domains.map(({ organization, domain }) => [organization, domain] as const));
        const rows = names.map((name) => {
          const summary = e.Option.match(e.Option.fromUndefinedOr(byName.get(name)), {
            onNone: () => "teams unavailable",
            onSome: (teams) => (teams.length === 0 ? "no teams" : teams.join(", ")),
          });
          const domainSuffix = e.Option.match(e.Option.fromUndefinedOr(domainByName.get(name)), {
            onNone: () => "",
            onSome: (domain) => ` — ${domain}`,
          });
          return `  ${name} (${summary})${domainSuffix}`;
        });
        return ["Organizations", ...rows].join("\n");
      },
    });
    yield* e.Effect.log(`${handle}\n\n${organizations}`);
  },
});

export const userLogout = Cli.command({
  description:
    "Sign out on this machine\nCancel any pending personal sign-in and remove cached SSH public keys. Keep the device credential and any CI session.",
  flags: {},
  *run({ args }) {
    if (args.length > 0) return yield* new UsageError({ command: ["user", "logout"], problems: ["logout takes no arguments"] });
    const client = yield* modules.daemonClient;
    const result = yield* e.Effect.result(e.Effect.gen(() => client.signOut()));
    if (e.Result.isFailure(result)) {
      const error = result.failure;
      if (error._tag === "DaemonRefused") return yield* new BadPreconditionsError({ cause: error.message, fix: "Check the saved session and try again" });
      return yield* new BadPreconditionsError(daemonProblem(error));
    }
    yield* e.Effect.log("Signed out of Jive on this machine");
  },
});
