import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { ORG_SESSION_TOKEN_PREFIX } from "@/modules/jive-server/org-session-token";
import { isGitHubOwnerLogin, type DiscoveredCatalog, type DiscoveredConnection } from "@/modules/jive-server/organization-connectors";
import type { PlannedRepository, RepositorySelection } from "./interface";

export type Target = RepositorySelection & Pick<PlannedRepository, "relativePath" | "maybeCommit">;

export interface Choice {
  readonly target: Target;
  readonly candidates: ReadonlyArray<DiscoveredConnection>;
}

export interface Selected {
  readonly target: Target;
  readonly connection: DiscoveredConnection;
}

export const containsCredential = (value: string, sessionToken: string) =>
  value.includes(sessionToken) || value.includes(ORG_SESSION_TOKEN_PREFIX) || /(?:github_pat_|gh[pousr]_)[a-zA-Z0-9_]+/.test(value);

const escapeCharacter = (char: string) => "\\u{" + e.Option.getOrThrow(e.Option.fromUndefinedOr(char.codePointAt(0))).toString(16) + "}";

const label = (value: string) => JSON.stringify(value.trim() === "" ? "unknown" : value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, escapeCharacter);

const connectionLabel = ({ ref, account }: DiscoveredConnection) => label(ref) + " — " + label(account.name);

export const repositoryLabel = ({ repo, organization, relativePath }: Target) =>
  repo.org + "/" + repo.repo + " in " + label(organization) + " at " + label(relativePath === "" ? "." : relativePath);

export const authorLabel = ({ target, connection }: Selected) => repositoryLabel(target) + " using " + connectionLabel(connection);

const gitOwner = (resource: { readonly provider: string; readonly resourceType: string }) =>
  resource.provider === "git-host" && resource.resourceType === "organization";

export function eligibleConnections({
  catalog,
  target,
  now,
  sessionToken,
}: {
  readonly sessionToken: string;
  readonly catalog: DiscoveredCatalog;
  readonly target: Target;
  readonly now: number;
}): e.Result.Result<ReadonlyArray<DiscoveredConnection>, BadPreconditionsError> {
  const incomplete = () =>
    e.Result.fail(
      new BadPreconditionsError({
        cause: "Jive could not confirm which Git host connections are eligible for " + repositoryLabel(target),
        fix: "Check the organization server version, owner declaration and enabled Git host resources, then retry",
      }),
    );
  const maybeResources = e.Option.fromUndefinedOr(catalog.declaredResources);
  if (catalog.organization !== target.organization || e.Option.isNone(maybeResources)) return incomplete();
  const declarations = maybeResources.value.filter(gitOwner);
  if (declarations.some(({ id }) => !isGitHubOwnerLogin(id))) return incomplete();
  const mounts = new Set(declarations.filter(({ id }) => id.toLowerCase() === target.repo.org.toLowerCase()).map(({ connectorMount }) => connectorMount));
  if (mounts.size !== 1) return incomplete();
  const connectors = catalog.connectors.filter(({ mount }) => mounts.has(mount));
  const maybeConnector = e.Array.head(connectors);
  if (e.Option.isNone(maybeConnector) || connectors.length !== 1 || !maybeConnector.value.schemaAvailable) return incomplete();
  const connector = maybeConnector.value;
  if (!connector.providers.some(({ provider, resourceTypes }) => provider === "git-host" && resourceTypes.some(({ name }) => name === "organization"))) {
    return incomplete();
  }

  const ids = new Set<string>();
  const labels = new Set<string>();
  const eligible: DiscoveredConnection[] = [];
  for (const connection of connector.connections) {
    const { mount, connectionId, expiresAt, enabled } = connection;
    const maybeRestricted = e.Option.fromUndefinedOr(connection.enabledRestricted);
    if (
      mount !== connector.mount ||
      connection.connector !== connector.connector ||
      !connectionId.startsWith(mount + ":") ||
      !/^[^:@/\s\p{Cc}\p{Cf}\p{Cs}]+:[^:@/\s\p{Cc}\p{Cf}\p{Cs}]+$/u.test(connectionId) ||
      ids.has(connectionId)
    )
      return incomplete();
    ids.add(connectionId);
    // A legacy empty list could hide a second eligible account. Never auto-select its neighbour.
    if (enabled.length === 0 && e.Option.isNone(maybeRestricted)) return incomplete();
    if (!e.Option.contains(maybeRestricted, false) && !enabled.some(gitOwner)) continue;
    if (e.Option.exists(expiresAt, (expiry) => !Number.isFinite(expiry) || expiry <= now)) continue;
    if ([connection.ref, connection.account.name, connectionId].some((value) => containsCredential(value, sessionToken))) return incomplete();
    const display = connectionLabel(connection);
    if (connection.account.id.trim() === "" || connection.ref.trim() === "" || connection.id.trim() === "" || labels.has(display)) return incomplete();
    labels.add(display);
    eligible.push(connection);
  }
  if (eligible.length === 0) {
    return e.Result.fail(
      new BadPreconditionsError({
        cause: "No active Git host connection is enabled for " + repositoryLabel(target),
        fix: "Connect an account with Git host organization access and retry",
      }),
    );
  }
  return e.Result.succeed(eligible);
}

export function reviewQuestion(ambiguous: ReadonlyArray<Choice>): string {
  const lines = ["Choose Git author connections"];
  for (const { target, candidates } of ambiguous) {
    lines.push(repositoryLabel(target));
    for (const [index, connection] of candidates.entries()) lines.push("  " + (index + 1) + ". " + connectionLabel(connection));
  }
  lines.push("One number per repository in order, separated by spaces (blank to cancel)");
  return lines.join("\n");
}

export function selectConnections({
  choices,
  answer,
}: {
  readonly choices: ReadonlyArray<Choice>;
  readonly answer: string;
}): e.Result.Result<ReadonlyArray<Selected>, BadPreconditionsError> {
  const numbers = answer === "" ? [] : answer.split(/\s+/);
  const invalid = () =>
    e.Result.fail(
      new BadPreconditionsError({
        cause: answer === "" ? "Git author selection was cancelled" : "Jive could not match your choices to the listed Git host connections",
        fix: "Retry and enter one listed number for each repository in order",
      }),
    );
  const selected: Selected[] = [];
  let index = 0;
  for (const { target, candidates } of choices) {
    const maybeNumber = candidates.length === 1 ? e.Option.some("1") : e.Array.get(numbers, index++);
    if (e.Option.isNone(maybeNumber) || !/^[1-9][0-9]*$/.test(maybeNumber.value)) return invalid();
    const maybeConnection = e.Array.get(candidates, Number(maybeNumber.value) - 1);
    if (e.Option.isNone(maybeConnection)) return invalid();
    selected.push({ target, connection: maybeConnection.value });
  }
  return index === numbers.length ? e.Result.succeed(selected) : invalid();
}
