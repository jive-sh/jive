import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { BadPreconditionsError } from "@/errors";
import type { Module } from "@/modules";
import type { NoTerminalToAsk } from "@/modules/prompt/interface";
import { confirmConnectorDisconnect } from "./confirm-connector-disconnect";
import type { DisconnectOperations, RemovalAccount, RemovalPreview, RemovalResult, RemovalTarget } from "./disconnect-operations";
import { ALIAS_PATTERN, CONNECTOR_PACKAGE_PREFIX, DISCONNECT_CONNECTOR_PATTERN, type ParsedDisconnectArgs } from "./schema-args";

interface DisconnectCommand {
  readonly organization: string;
  readonly args: Exclude<ParsedDisconnectArgs, { readonly _tag: "ExplicitConnection" }>;
  readonly operations: DisconnectOperations;
}

const reviewAgain = "Check the organization's connectors and review a fresh preview before trying again.";
const stop = (cause: string, fix = reviewAgain) => new BadPreconditionsError({ cause, fix });
const uncertain = () => stop("The organization did not confirm the full disconnect result. Some changes may have taken effect.");
const blocked = () => stop(
  "A workflow, repository or declared resource depends on this connection or connector.",
  "Move or remove those dependencies, then review a fresh preview.",
);

function sameIds(expected: ReadonlyArray<string>, actual: ReadonlyArray<string>): boolean {
  const ids = new Set(expected);
  return ids.size === expected.length && actual.length === ids.size && actual.every((id) => ids.delete(id));
}

function sameTarget(expected: RemovalTarget, actual: RemovalTarget): boolean {
  return expected.connector === actual.connector && (expected.kind === "account"
    ? actual.kind === "account" && expected.id === actual.id
    : actual.kind === "connector");
}

function hasDependencies(dependencies: RemovalPreview["dependencies"]): boolean {
  return dependencies.workflows.length > 0 || dependencies.repositories.length > 0 || dependencies.declaredResources.length > 0;
}

function validAccounts(scope: Pick<RemovalPreview, "connector" | "mount">, accounts: ReadonlyArray<RemovalAccount>): boolean {
  const refs = new Set<string>();
  for (const row of accounts) {
    if (row.connector !== scope.connector || row.mount !== scope.mount || !ALIAS_PATTERN.test(row.id) ||
        row.ref !== `${scope.connector}.${row.id}` || refs.has(row.ref) ||
        !row.connectionId.startsWith(`${scope.mount}:`) || row.connectionId.length === scope.mount.length + 1 ||
        /[\s\p{Cc}\p{Cf}]/u.test(row.connectionId)) return false;
    refs.add(row.ref);
  }
  return true;
}

type Review = Pick<RemovalPreview, "organization" | "target" | "connector" | "mount" | "packageName" | "accounts" | "confirmedConnectionIds">;

function removalOutcome(review: Review, reply: RemovalResult): string | BadPreconditionsError {
  if (reply.status === "refused") return stop("The organization refused to disconnect the requested accounts. Check your access and the connector's installation.");
  if (reply.organization !== review.organization || !sameTarget(review.target, reply.target)) return uncertain();
  if (reply.status === "installation_changed") {
    if (reply.expectedMount !== review.mount || reply.expectedPackageName !== review.packageName ||
        (reply.currentMount === review.mount && reply.currentPackageName === review.packageName)) return uncertain();
    return stop("The connector installation changed after the preview. Jive stopped before removing anything.");
  }
  if (reply.connector !== review.connector || reply.mount !== review.mount) return uncertain();
  if (reply.status === "blocked_by_dependencies") return hasDependencies(reply.dependencies) ? blocked() : uncertain();
  const expected = review.confirmedConnectionIds;
  if (reply.status === "account_set_changed") {
    if (!sameIds(expected, reply.expectedConnectionIds) || sameIds(expected, reply.currentConnectionIds) ||
        !validAccounts(review, reply.currentAccounts) ||
        !sameIds(reply.currentConnectionIds, reply.currentAccounts.map((row) => row.connectionId))) return uncertain();
    return stop("The accounts changed after the preview. Jive stopped before removing anything.");
  }

  const reviewed = new Map(review.accounts.map((row) => [row.connectionId, row]));
  for (const row of reply.disconnected) {
    const prior = reviewed.get(row.connectionId);
    if (prior === undefined || prior.ref !== row.ref || prior.id !== row.id || prior.mount !== row.mount ||
        prior.connector !== row.connector || prior.account.id !== row.account.id) return uncertain();
  }
  const removed = reply.disconnected.map((row) => row.connectionId);
  if (reply.status === "partial_failure") {
    const remaining = reply.remainingConnectionIds;
    if (review.target.kind !== "connector" || removed.length === 0 || !sameIds(expected, [...removed, ...remaining])) return uncertain();
    const labels = (ids: ReadonlyArray<string>) => review.accounts.filter((row) => ids.includes(row.connectionId)).map((row) => row.ref).join(", ");
    const done = `Disconnected ${labels(removed)}.`;
    if (reply.failedStep === "uninstall" && remaining.length === 0 && reply.failedConnectionId === undefined) {
      return stop(`${done} The connector uninstall failed.`);
    }
    if (reply.failedStep !== "disconnect_account" || reply.failedConnectionId === undefined || !remaining.includes(reply.failedConnectionId)) {
      return uncertain();
    }
    return stop(`${done} Could not disconnect ${labels([reply.failedConnectionId])}. Still connected: ${labels(remaining)}. Uninstall did not start.`);
  }

  if (!sameIds(expected, removed) || !sameIds(expected, reply.connectionIds)) return uncertain();
  const uninstall = reply.uninstall;
  if (review.target.kind === "account") {
    return uninstall.status === "not_requested" ? "Disconnected the selected account. The connector remains installed." : uncertain();
  }
  if (uninstall.status === "not_requested" || uninstall.package !== review.packageName) return uncertain();
  const accounts = removed.length === 0 ? "No accounts needed disconnecting." : "Disconnected all reviewed accounts.";
  if (uninstall.status === "not_installed") return `${accounts} The connector was already absent.`;
  if (uninstall.commit.trim() === "" || uninstall.repository.trim() === "") return uncertain();
  if (uninstall.status === "committed") return `${accounts} The uninstall was committed. Check deployment before assuming the connector is gone.`;
  return uninstall.alreadyPending ? `${accounts} The uninstall was already pending.` : `${accounts} The uninstall is pending.`;
}

/** Only the two new command forms use a preview. Explicit references retain their existing action. */
export function* reviewDisconnect({ organization, args, operations }: DisconnectCommand): EffectGen<
  string,
  BadPreconditionsError | NoTerminalToAsk,
  Module.prompt | e.Terminal.Terminal
> {
  const target: RemovalTarget = args._tag === "Account"
    ? { kind: "account", connector: args.connector, id: args.id }
    : { kind: "connector", connector: args.connector };
  const yes = args._tag === "Connector" && args.yes;
  const accessError = () => stop(
    "Jive could not verify the same personal session and permission to manage this organization's connectors.",
    "Sign in as an organization owner outside CI and review a fresh preview.",
  );
  function* currentAccess() {
    const result = yield* e.Effect.result(e.Effect.gen(() => operations.access(organization)));
    if (e.Result.isFailure(result) || e.Option.isNone(result.success)) return yield* accessError();
    const { session, callerKind, organizations, catalog } = result.success.value;
    if (callerKind !== "user" || session.sessionToken.trim() === "" || !organizations.includes(organization) ||
        catalog.organization !== organization || !catalog.canManage) return yield* accessError();
    const name = target.connector.toLowerCase();
    const matches = catalog.connectors.filter(({ connector, mount }) =>
      mount === target.connector || connector === name || CONNECTOR_PACKAGE_PREFIX + connector === name);
    const installed = e.Array.head(matches);
    if (matches.length !== 1 || e.Option.isNone(installed)) return yield* stop("Jive could not identify one installed connector for this request.");
    return { session: { ...session }, ...installed.value };
  }

  const access = yield* currentAccess();
  const preview = yield* e.Effect.result(e.Effect.gen(() => operations.preview({ organization, target: { ...target }, session: { ...access.session } })));
  if (e.Result.isFailure(preview)) return yield* stop("Jive could not obtain a verified disconnect preview from the organization.");
  const reply = preview.success;
  if (reply.status === "refused") return yield* stop("The organization refused the disconnect preview. Check your access and the connector's installation.");
  const { connector, mount, packageName, accounts, confirmedConnectionIds, dependencies } = reply;
  const ids = accounts.map((row) => row.connectionId);
  const secret = access.session.sessionToken;
  const sensitive = (label: string) => label.includes(secret) || /jive_org_[\w-]+/i.test(label);
  if (organization.trim() === "" || sensitive(organization) || sensitive(connector) ||
      reply.organization !== organization || !sameTarget(target, reply.target) ||
      connector !== access.connector || mount !== access.mount || !DISCONNECT_CONNECTOR_PATTERN.test(connector) ||
      !DISCONNECT_CONNECTOR_PATTERN.test(mount) || packageName !== CONNECTOR_PACKAGE_PREFIX + connector ||
      reply.willUninstall !== (target.kind === "connector") || !validAccounts(reply, accounts) ||
      !sameIds(ids, confirmedConnectionIds) || accounts.some((row) => sensitive(row.ref)) ||
      (target.kind === "account" && (accounts.length !== 1 || !accounts.every((row) => row.id === target.id)))) {
    return yield* stop("The disconnect preview did not match the requested organization, installation or accounts.");
  }
  if (reply.blocked || hasDependencies(dependencies) || accounts.some((row) => row.usedBy.length > 0)) return yield* blocked();

  // Copy the entire decision before the terminal yields. Even an empty set is bound to this installation.
  const review: Review = {
    organization, target, connector, mount, packageName, confirmedConnectionIds: ids,
    accounts: accounts.map((row) => ({
      ...row,
      account: { id: row.account.id, name: sensitive(row.account.name) ? "[redacted]" : row.account.name },
    })),
  };
  if (target.kind === "connector") {
    const confirmation = yield* confirmConnectorDisconnect({ organization, connector, connections: review.accounts, yes });
    if (e.Option.isNone(confirmation)) return "Cancelled. No accounts or connectors were removed.";
    if (!sameIds(ids, confirmation.value.connectionIds)) return yield* stop("The displayed accounts did not match the preview.");
  }
  const live = yield* currentAccess();
  if (live.session.sessionToken !== secret) return yield* accessError();
  if (live.connector !== connector || live.mount !== mount) return yield* stop("The connector installation changed after the preview.");
  const action = yield* e.Effect.result(e.Effect.gen(() => operations.execute({
    session: live.session, organization, target: { ...target }, expectedMount: mount, expectedPackageName: packageName, expectedConnectionIds: [...ids],
  })));
  if (e.Result.isFailure(action)) return yield* uncertain();
  const outcome = removalOutcome(review, action.success);
  if (typeof outcome !== "string") return yield* outcome;
  return outcome;
}
