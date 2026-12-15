import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { BadPreconditionsError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { boundRepositoryRead, resourceDirectory, type IResourceDirectory } from "./resource-directory";
import { resourceInput, resourceTarget, validResourceFunction, validResourceOrganization } from "./resource-input";
import { resourceOperations, validResourceArguments } from "./resource-operations";

const unavailable = () => new BadPreconditionsError({
  cause: "Jive could not confirm the resource and its connection for this sign-in.",
  fix: "Check your organization membership, resource binding and current access",
});
const disabled = (cause: string) => new BadPreconditionsError({ cause, fix: "" });

export function resourceCommands({ name, directory }: { readonly name: string; readonly directory: IResourceDirectory }) {
  const validOrganization = validResourceOrganization(name);
  const usage = (problem: string) => new UsageError({
    command: validOrganization ? ["org", name] : [], problems: [problem],
  });
  const resources = e.Effect.gen(function* () {
    if (!validOrganization) return e.Option.none();
    const client = yield* modules.daemonClient;
    const members = yield* e.Effect.result(e.Effect.gen(() => client.memberOrganizations()));
    if (e.Result.isFailure(members) || members.success.filter((member) => member.name === name).length !== 1) {
      return e.Option.none();
    }
    const result = yield* e.Effect.result(e.Effect.gen(() => directory.index(name)));
    if (e.Result.isFailure(result)) return e.Option.none();
    return resourceDirectory({ organization: name, index: result.success, providers: directory.providers });
  });

  return Cli.choose({
    description: "choose an organization's named resource as <provider>.<resource-name>",
    *choices() {
      const maybeResources = yield* resources;
      return e.Option.isSome(maybeResources) ? [...maybeResources.value.keys()].sort() : [];
    },
    next(word) {
      const maybeTarget = resourceTarget(word);
      const resolve = e.Effect.gen(function* () {
        if (e.Option.isNone(maybeTarget)) return e.Option.none();
        const maybeResources = yield* resources;
        return e.Option.flatMap(maybeResources, (entries) => e.Option.fromUndefinedOr(entries.get(word)));
      });
      return Cli.choose({
        description: "provision or choose an operation declared by the resource provider",
        *choices() {
          const maybeSelected = yield* resolve;
          if (e.Option.isNone(maybeSelected)) return [];
          const names = new Set(resourceOperations(maybeSelected.value.type).keys());
          return [...names.add("provision")].sort();
        },
        next(operation) {
          return Cli.command({
            description: "give the provider's arguments as one JSON object with --input <json>",
            flags: { input: Cli.flag.string() },
            *run({ args, flags }) {
              if (!validOrganization || e.Option.isNone(maybeTarget) || !validResourceFunction(operation) || args.length) {
                return yield* usage("Give an organization, <provider>.<resource-name> and one operation.");
              }
              const maybeInput = resourceInput(flags.input);
              if (e.Option.isNone(maybeInput)) return yield* usage("Give --input a JSON object without caller, connection or identity overrides.");
              const maybeSelected = yield* resolve;
              if (e.Option.isNone(maybeSelected)) return yield* unavailable();
              const { binding, type } = maybeSelected.value;
              const declared = resourceOperations(type).get(operation);
              if (declared && !validResourceArguments({ args: declared.args, input: maybeInput.value })) {
                return yield* usage("The input does not match the provider's arguments for this operation.");
              }
              // A provider's create operation does not establish an idempotent provisioning contract.
              if (operation === "provision") return yield* disabled("Named resource provisioning is unavailable.");
              if (!declared) return yield* usage("The provider does not declare that operation for this resource.");

              // Permission names do not establish that a custom operation is read-only or safe to print.
              if (operation !== "get" || !binding.repository) {
                return yield* disabled("This resource operation is unavailable.");
              }
              const observed = yield* e.Effect.result(e.Effect.gen(() =>
                directory.observedRepository({ organization: name, ...maybeTarget.value })));
              if (e.Result.isFailure(observed)) return yield* unavailable();
              const maybeRead = boundRepositoryRead({ organization: name, binding, observation: observed.success });
              if (e.Option.isNone(maybeRead)) return yield* unavailable();
              const request = maybeRead.value;
              const client = yield* modules.daemonClient;
              const answer = yield* e.Effect.result(e.Effect.gen(() => client.readRegisteredRepositories(request)));
              const { candidate } = request;
              if (e.Result.isFailure(answer) || answer.success._tag !== "Recheck" ||
                  answer.success.observationId !== candidate.observationId) return yield* unavailable();
              const maybeCurrent = yield* resolve;
              if (e.Option.isNone(maybeCurrent) || !e.Equal.equals(maybeCurrent.value.binding, binding)) return yield* unavailable();

              // Only the fields in the daemon's verified repository projection. Never print an observation or a raw reply.
              const result = {
                id: binding.instance, organization: candidate.repository.owner, name: candidate.repository.name,
                immutableId: candidate.immutableId, ownerImmutableId: candidate.ownerImmutableId,
              };
              const stdio = yield* e.Stdio.Stdio;
              yield* e.Stream.run(e.Stream.make(JSON.stringify(result) + "\n"), stdio.stdout());
            },
          });
        },
      });
    },
  });
}
