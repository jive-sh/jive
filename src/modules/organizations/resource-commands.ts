import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { objectStore } from "jive-abstract-resource-provider-object-store";
import { BadPreconditionsError, UsageError } from "@/errors";
import { modules } from "@/modules";
import { boundRepositoryRead, resourceDirectory, type IResourceDirectory } from "./resource-directory";
import { resourceInput, resourceTarget, validResourceFunction, validResourceOrganization } from "./resource-input";
import { boundResourceCall, callableOperation, idempotentProvision, resourceOperations, validResourceArguments } from "./resource-operations";
import { resourceResult } from "./resource-protocol";

const unsupported = () => new BadPreconditionsError({
  cause: "This organization deployment does not support the requested named resource operation.",
  fix: "Check the organization's deployed resource actions",
});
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
    if (e.Result.isFailure(result)) return result.failure === "unsupported" ? "unsupported" as const : e.Option.none();
    return resourceDirectory({ organization: name, index: result.success, providers: directory.providers });
  });

  return Cli.choose({
    description: "choose an organization's named resource as <provider>.<resource-name>",
    *choices() {
      const maybeResources = yield* resources;
      return maybeResources !== "unsupported" && e.Option.isSome(maybeResources) ? [...maybeResources.value.keys()].sort() : [];
    },
    next(word) {
      const maybeTarget = resourceTarget(word);
      const resolve = e.Effect.gen(function* () {
        if (e.Option.isNone(maybeTarget)) return e.Option.none();
        const maybeResources = yield* resources;
        if (maybeResources === "unsupported") return "unsupported" as const;
        return e.Option.flatMap(maybeResources, (entries) => e.Option.fromUndefinedOr(entries.get(word)));
      });
      return Cli.choose({
        description: "provision or choose an operation declared by the resource provider",
        *choices() {
          const maybeSelected = yield* resolve;
          if (maybeSelected === "unsupported" || e.Option.isNone(maybeSelected)) return [];
          const selected = maybeSelected.value;
          const declared = resourceOperations(selected.type);
          if (!directory.call && selected.binding.provider !== objectStore.kind) {
            const choices = [...declared.keys()];
            if (!Object.hasOwn(selected.type.operations, "provision")) choices.push("provision");
            return choices.sort();
          }
          const choices: string[] = [];
          const support = new Map<string, boolean>();
          for (const [operation, definition] of declared) {
            if (!callableOperation({ selected, operation }) || (operation === "provision" && !idempotentProvision(definition))) continue;
            const command = selected.binding.repository ? "GetRepository" : operation === "provision" ? "Provision" : "Operation";
            if (directory.supports && !support.has(command)) support.set(command, yield* directory.supports({ name, command }));
            if (support.get(command) !== false) choices.push(operation);
          }
          return choices.sort();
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
              if (maybeSelected === "unsupported") return yield* unsupported();
              if (e.Option.isNone(maybeSelected)) return yield* unavailable();
              const { binding, type } = maybeSelected.value;
              const declared = resourceOperations(type).get(operation);
              if (declared && !validResourceArguments({ args: declared.args, input: maybeInput.value })) {
                return yield* usage("The input does not match the provider's arguments for this operation.");
              }
              if (!declared && operation !== "provision") return yield* usage("The provider does not declare that operation for this resource.");
              if (!binding.repository) {
                const request = boundResourceCall({ selected: maybeSelected.value, operation, input: maybeInput.value });
                if (e.Option.isNone(request) || !directory.call) return yield* disabled("This resource operation is unavailable.");
                const call = directory.call.bind(directory);
                const response = yield* e.Effect.result(e.Effect.gen(() => call({ organization: name, request: request.value })));
                if (e.Result.isFailure(response)) return yield* (response.failure === "unsupported" ? unsupported() : unavailable());
                const result = resourceResult({ request: request.value, value: response.success });
                if (e.Option.isNone(result)) return yield* unavailable();
                const stdio = yield* e.Stdio.Stdio;
                return yield* e.Stream.run(e.Stream.make(JSON.stringify(result.value) + "\n"), stdio.stdout());
              }
              if (operation !== "get") return yield* disabled("This resource operation is unavailable.");
              const target = { organization: name, ...maybeTarget.value };
              const observed = yield* e.Effect.result(e.Effect.gen(() => directory.observedRepository(target)));
              if (e.Result.isFailure(observed)) return yield* (observed.failure === "unsupported" ? unsupported() : unavailable());
              const maybeRead = boundRepositoryRead({ organization: name, binding, observation: observed.success });
              if (e.Option.isNone(maybeRead)) return yield* unavailable();
              const request = maybeRead.value;
              const { candidate } = request;
              const recheck = directory.recheckRepository?.bind(directory);
              if (recheck) {
                const current = yield* e.Effect.result(e.Effect.gen(() => recheck({ target, candidate })));
                if (e.Result.isFailure(current)) return yield* (current.failure === "unsupported" ? unsupported() : unavailable());
              } else {
                // Only the legacy directory issues observations against exclusive deployment registrations.
                const client = yield* modules.daemonClient;
                const answer = yield* e.Effect.result(e.Effect.gen(() => client.readRegisteredRepositories(request)));
                if (e.Result.isFailure(answer) || answer.success._tag !== "Recheck" ||
                    answer.success.observationId !== candidate.observationId) return yield* unavailable();
              }
              const maybeCurrent = yield* resolve;
              if (maybeCurrent === "unsupported") return yield* unsupported();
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
