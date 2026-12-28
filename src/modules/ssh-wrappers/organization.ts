import * as e from "effect";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import type { OrganizationSshKey } from "@/modules/organization-key/interface";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "@/modules/daemon-client/interface";
import type { CommandLineOption } from "./command-line";
import { daemonProblem, problemLine } from "./signing-session";

const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9-]*$/;
const SIGNING_KEY_REQUIRED = "Use one -f with the public key at ~/.jive/ssh/orgs/<organization>.pub";

type OrganizationKey = Pick<OrganizationSshKey, "organization" | "publicKeyFile">;

export function organizationKey(homeDirectory: string, organization: string): e.Result.Result<OrganizationKey, string> {
  if (!ORGANIZATION_SLUG.test(organization)) return e.Result.fail("Invalid organization name. Use lowercase letters, numbers and hyphens");
  const directory = jiveHomePaths(homeDirectory).organizationPublicKeyDirectory;
  return e.Result.succeed({ organization, publicKeyFile: path.join(directory, `${organization}.pub`) });
}

/** Git passes user.signingKey as -f. Accept only the exact path Jive manages for that organization. */
export function signingKey(homeDirectory: string, options: ReadonlyArray<CommandLineOption>): e.Result.Result<OrganizationKey, string> {
  const files = options.filter(({ letter }) => letter === "f");
  const maybeFile = e.Option.flatMap(e.Array.head(files), ({ maybeValue }) => maybeValue);
  if (files.length !== 1 || e.Option.isNone(maybeFile)) return e.Result.fail(SIGNING_KEY_REQUIRED);
  const key = organizationKey(homeDirectory, path.basename(maybeFile.value, ".pub"));
  if (e.Result.isFailure(key) || key.success.publicKeyFile !== maybeFile.value) return e.Result.fail(SIGNING_KEY_REQUIRED);
  return key;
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
