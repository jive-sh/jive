import * as e from "effect";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "@/modules/daemon-client/interface";
import type { CommandLineOption } from "./command-line";
import { daemonProblem, problemLine } from "./signing-session";

const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9-]*$/;
export const SELECT_ORGANIZATION = "Set JIVE_SSH_ORGANIZATION to the organization whose SSH key you want to use";

export function namedOrganization(): e.Result.Result<e.Option.Option<string>, string> {
  const maybeOrganization = e.pipe(
    e.Option.fromUndefinedOr(process.env["JIVE_SSH_ORGANIZATION"]),
    e.Option.map((written) => written.trim()),
    e.Option.filter((organization) => organization !== ""),
  );
  if (e.Option.isSome(maybeOrganization) && !ORGANIZATION_SLUG.test(maybeOrganization.value)) {
    return e.Result.fail(`JIVE_SSH_ORGANIZATION (${maybeOrganization.value}) is not a valid organization name`);
  }
  return e.Result.succeed(maybeOrganization);
}

type OrganizationKey = Pick<OrganizationSshKey, "organization" | "publicKeyFile">;

/** Git passes user.signingKey as -f even when core.sshCommand sets the organization only for ssh. */
export function organizationKey(
  homeDirectory: string,
  keyOptions: ReadonlyArray<CommandLineOption>,
): e.Result.Result<e.Option.Option<OrganizationKey>, string> {
  const directory = jiveHomePaths(homeDirectory).organizationPublicKeyDirectory;
  const named = namedOrganization();
  if (e.Result.isFailure(named)) return e.Result.fail(named.failure);
  const maybeFile = e.Array.head(keyOptions);
  if (e.Option.isNone(maybeFile)) {
    return e.Result.succeed(
      e.Option.map(named.success, (organization) => ({
        organization,
        publicKeyFile: path.join(directory, `${organization}.pub`),
      })),
    );
  }
  const publicKeyFile = e.Option.getOrElse(maybeFile.value.maybeValue, () => "");
  const organization = path.basename(publicKeyFile, ".pub");
  if (keyOptions.length !== 1 || !ORGANIZATION_SLUG.test(organization) || publicKeyFile !== path.join(directory, `${organization}.pub`)) {
    return e.Result.fail("Use one -f with the public key at ~/.jive/ssh/orgs/<organization>.pub");
  }
  if (e.Option.isSome(named.success) && organization !== named.success.value) {
    return e.Result.fail(`The signing key is for ${organization}. Set JIVE_SSH_ORGANIZATION to ${organization} or select the key for ${named.success.value}`);
  }
  return e.Result.succeed(e.Option.some({ organization, publicKeyFile }));
}

export function organizationKeyProblem(
  expected: OrganizationKey,
  answer: e.Result.Result<OrganizationSshKey, DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused>,
): e.Option.Option<string> {
  if (e.Result.isFailure(answer)) {
    const error = answer.failure;
    return e.Option.some(error._tag === "DaemonRefused" ? error.message : problemLine(daemonProblem(error)));
  }
  if (answer.success.organization !== expected.organization || answer.success.publicKeyFile !== expected.publicKeyFile) {
    return e.Option.some(`The daemon returned an unexpected SSH key for ${expected.organization}. Run \`jive daemons\` to check its log`);
  }
  return e.Option.none();
}
