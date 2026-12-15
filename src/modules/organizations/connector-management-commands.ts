import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { Cli } from "jive-abstract-library";
import { BadPreconditionsError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { connectorCommands } from "./connector-commands";
import {
  matchingIndex, packageForConnector, selectedResources, validConnector, validOrganization,
  type ConnectorChange, type ConnectorIndex, type ConnectorQuery, type IConnectorManagement,
} from "./connector-management";

const unsupported = () => new BadPreconditionsError({
  cause: "This organization deployment does not support the requested connector operation.",
  fix: "Check the organization's deployed connector actions",
});
const unavailable = () => new BadPreconditionsError({
  cause: "Jive could not confirm this connector change.",
  fix: "Check your sign-in, organization access and the connector's current status",
});

export function connectorCommandsFor({ name, maybeManagement }: {
  readonly name: string;
  readonly maybeManagement: e.Option.Option<IConnectorManagement>;
}) {
  const listed = connectorCommands({ name, daemon: modules.daemonClient });
  if (e.Option.isNone(maybeManagement)) return listed;
  const management = maybeManagement.value;

  function* read(query: ConnectorQuery): EffectGen<e.Option.Option<ConnectorIndex> | "unsupported"> {
    if (!validOrganization(name)) return e.Option.none();
    const result = yield* e.Effect.result(e.Effect.gen(() => management.index(query)));
    if (e.Result.isFailure(result) && result.failure === "unsupported") return "unsupported";
    return e.Result.isFailure(result) ? e.Option.none() : matchingIndex({ query, reply: result.success });
  }

  const command = (query: ConnectorQuery) => Cli.passThroughCommand({
    description: query._tag === "Install"
      ? "install <connector> and choose the resource types it may manage"
      : "uninstall <connector> by its installed mount name",
    *complete({ typed }) {
      if (typed.length > 0) return [];
      const maybeIndex = yield* read(query);
      if (maybeIndex === "unsupported" || e.Option.isNone(maybeIndex)) return [];
      const index = maybeIndex.value;
      return index._tag === "Install" ? index.available.map(({ connector }) => connector) : index.mounts;
    },
    *run({ args }) {
      const [connector] = args;
      if (!validOrganization(name) || args.length !== 1 || connector === undefined || !validConnector[query._tag](connector)) {
        return yield* new UsageError({
          command: validOrganization(name) ? ["org", name, "connector", query._tag.toLowerCase()] : [],
          problems: ["Give an organization and exactly one connector name without flags."],
        });
      }

      // A typed name and a previous completion both need a fresh organization index.
      const maybeIndex = yield* read(query);
      if (maybeIndex === "unsupported") return yield* unsupported();
      if (e.Option.isNone(maybeIndex)) return yield* unavailable();
      const index = maybeIndex.value;
      const { revision } = index;
      let request: ConnectorChange;
      if (index._tag === "Install") {
        const entry = index.available.find((candidate) => candidate.connector === connector);
        if (!entry) return yield* unavailable();
        const question = [
          `Choose the resource types ${connector} may manage for ${name}.`,
          ...entry.offers.map(({ provider, resourceType }, i) => `  [ ] ${i + 1}. ${provider} / ${resourceType}`),
          "This selection grants no access. Enter numbers separated by spaces, or press Enter to cancel.",
        ].join("\n");
        const prompt = yield* modules.prompt;
        const answer = yield* e.Effect.result(e.Effect.gen(() => prompt.ask(question)));
        if (e.Result.isFailure(answer)) return yield* new BadPreconditionsError({
          cause: "Choosing connector resources requires a terminal.",
          fix: "Run the installation in a terminal",
        });
        if (!answer.success.trim()) return yield* new BadPreconditionsError({ cause: "Installation cancelled.", fix: "" });
        const maybeRequested = selectedResources({ offers: entry.offers, answer: answer.success });
        if (e.Option.isNone(maybeRequested)) return yield* new BadPreconditionsError({
          cause: "No valid resource selection was made. Installation cancelled.",
          fix: "Choose at least one listed number and give each number only once",
        });
        request = { _tag: "Install", name, revision, package: packageForConnector(connector), requested: maybeRequested.value };
      } else {
        if (!index.mounts.includes(connector)) return yield* unavailable();
        request = { _tag: "Uninstall", name, revision, mount: connector };
      }
      const result = yield* e.Effect.result(e.Effect.gen(() => management.change(request)));
      if (e.Result.isFailure(result) && result.failure === "unsupported") return yield* unsupported();
      if (e.Result.isFailure(result) || result.success !== "accepted") return yield* unavailable();
    },
  });

  const commands = {
    ...listed,
    install: command({ _tag: "Install", name }),
    uninstall: command({ _tag: "Uninstall", name }),
  };
  const supports = management.supports?.bind(management);
  if (!supports) return commands;
  return Cli.choose({
    description: "list or change the organization's connectors",
    *choices() {
      const choices = ["list"];
      if (validOrganization(name)) {
        if (yield* supports({ name, command: "Install" })) choices.push("install");
        if (yield* supports({ name, command: "Uninstall" })) choices.push("uninstall");
      }
      return choices.sort();
    },
    next(action) {
      if (action === "install" || action === "uninstall" || action === "list") return commands[action];
      return Cli.command({
        description: "choose a connector operation",
        *run() {
          return yield* new UsageError({ command: ["org", name, "connector"], problems: ["Unknown connector operation."] });
        },
      });
    },
  });
}
