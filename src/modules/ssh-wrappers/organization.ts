import * as e from "effect";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "@/modules/daemon-client/interface";
import { daemonProblem, problemLine } from "./signing-session";

/** `JIVE_SSH_ORGANIZATION`: whose SSH key `jive-ssh` and `jive-ssh-sign` use instead of the account's. */

const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** The organization the variable names, none when it is unset or blank, or why it names none. */
export function namedOrganization(): e.Result.Result<e.Option.Option<string>, string> {
  const maybeOrganization = e.pipe(
    e.Option.fromUndefinedOr(process.env["JIVE_SSH_ORGANIZATION"]),
    e.Option.map((written) => written.trim()),
    e.Option.filter((organization) => organization !== ""),
  );
  return e.Option.match(maybeOrganization, {
    onNone: () => e.Result.succeed(maybeOrganization),
    onSome: (organization) =>
      ORGANIZATION_SLUG.test(organization)
        ? e.Result.succeed(maybeOrganization)
        : e.Result.fail(`JIVE_SSH_ORGANIZATION (${organization}) is not a valid organization name`),
  });
}

/** Why the daemon didn't fetch the organization's key, in one line. */
export const organizationKeyProblem = (error: DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused): string =>
  error._tag === "DaemonRefused" ? error.message : problemLine(daemonProblem(error));
