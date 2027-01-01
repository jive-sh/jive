import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { BadPreconditionsError } from "@/errors";
import { type Module, modules } from "@/modules";
import type { DiscoveredConnection } from "@/modules/jive-server/organization-connectors";
import type { NoTerminalToAsk } from "@/modules/prompt/interface";

interface ReviewedConnection extends Pick<DiscoveredConnection, "ref" | "connectionId"> {
  readonly account: Pick<DiscoveredConnection["account"], "name">;
}

interface ConnectorDisconnect {
  readonly organization: string;
  readonly connector: string;
  readonly connections: ReadonlyArray<ReviewedConnection>;
  readonly yes: boolean;
}

interface ConfirmedDisconnect {
  readonly organization: string;
  readonly connector: string;
  readonly connectionIds: ReadonlyArray<string>;
}

type DisconnectConfirmation = EffectGen<e.Option.Option<ConfirmedDisconnect>, NoTerminalToAsk | BadPreconditionsError, Module.prompt | e.Terminal.Terminal>;

function label(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�").trim();
  return text === "" ? "unknown" : text;
}

/** The caller supplies the complete live list for this connector. Nicknames can be reused while the prompt is open. */
export function* confirmConnectorDisconnect({ organization, connector, connections, yes }: ConnectorDisconnect): DisconnectConfirmation {
  const connectionIds: Array<string> = [];
  const rows: Array<string> = [];
  for (const { connectionId, ref, account } of connections) {
    connectionIds.push(connectionId);
    rows.push(`  ${label(ref)} — ${label(account.name)}`);
  }

  const heading = rows.length === 1 ? "Account to disconnect" : "Accounts to disconnect";
  const list = rows.length === 0 ? "No accounts to disconnect" : [heading, ...rows].join("\n");
  const warning = `Warning: This will uninstall ${label(connector)} from ${label(organization)}.`;
  // The CLI logger can filter messages or ignore a broken pipe. Confirmation requires a successful write, even with --yes.
  const terminal = yield* e.Terminal.Terminal;
  yield* e.pipe(
    terminal.display(`${list}\n${warning}\n`),
    e.Effect.mapError(
      () =>
        new BadPreconditionsError({
          cause: "Cannot show the accounts and uninstall warning because writing to standard output failed.",
          fix: "Run the command again with standard output connected to a terminal or a writable stream.",
        }),
    ),
  );
  if (yes !== true) {
    const prompt = yield* modules.prompt;
    const answer = yield* prompt.ask("Uninstall connector? [y/N]");
    if (!/^(y|yes)$/i.test(answer)) return e.Option.none();
  }
  return e.Option.some({ organization, connector, connectionIds });
}
