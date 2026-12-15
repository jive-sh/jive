import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { BadPreconditionsError, UsageError } from "@/errors";
import type { Module } from "@/modules";
import type { IConnectorClient } from "@/modules/daemon-client/connectors";
import { daemonProblem } from "@/modules/ssh-wrappers/signing-session";

export const connectorCommands = ({ name, daemon }: {
  readonly name: string;
  readonly daemon: e.Context.Key<Module.daemonClient, IConnectorClient>;
}) => ({
  list: Cli.command({
    description: "list installed connector mounts, including those with no connected accounts",
    *run({ args }) {
      if (!name.trim() || args.length > 0) {
        return yield* new UsageError({
          command: ["org", name, "connector", "list"],
          problems: ["Give an organization name and no arguments after connector list."],
        });
      }
      const client = yield* daemon;
      const result = yield* e.Effect.result(e.Effect.gen(() => client.listConnectors(name)));
      if (e.Result.isFailure(result)) {
        const error = result.failure;
        return yield* new BadPreconditionsError(error._tag === "DaemonRefused"
          ? { cause: error.message, fix: "Check your sign-in, organization membership and deployed connector query" }
          : daemonProblem(error));
      }
      const stdio = yield* e.Stdio.Stdio;
      yield* e.Stream.run(e.Stream.fromIterable(result.success.map((mount) => `${mount}\n`)), stdio.stdout());
    },
  }),
});
