import * as e from "effect";
import { gitHost } from "jive-abstract-resource-provider-git-host";
import type { IDaemonClient } from "@/modules/daemon-client/interface";
import type { IConnectorManagement } from "@/modules/organizations/connector-management";
import { installedResourceProviders, ResourceIndex, type IResourceDirectory } from "@/modules/organizations/resource-directory";
import type { IWorkflowTaskWriter } from "@/modules/organizations/workflow-task-write";
import type { OperatorCommand, OperatorReply } from "./operator-protocol";

const unavailable = e.Effect.fail("unavailable" as const);
const refused = e.Effect.fail("refused" as const);
const indexOf = e.Schema.decodeUnknownOption(ResourceIndex, { onExcessProperty: "error" });

function failure(reply: OperatorReply) {
  if (reply._tag !== "Failure" || reply.reason === "active" || reply.reason === "ambiguous") return unavailable;
  return e.Effect.fail(reply.reason);
}

/** Each CLI invocation has its own selections. Nothing persists between completion and execution. */
export function installedOperators(client: Pick<IDaemonClient, "operate">) {
  const writer: IWorkflowTaskWriter = {
    *write({ name, request }) {
      const reply = yield* client.operate({ _tag: "WriteTask", name, request });
      if (reply._tag === "Failure") {
        if (request._tag === "Create" && (reply.reason === "active" || reply.reason === "ambiguous")) return yield* unavailable;
        return yield* e.Effect.fail(reply.reason);
      }
      if (reply._tag !== "WriteTask" || (request._tag === "MoveTo") !== (reply.value === null)) return yield* unavailable;
      return reply.value;
    },
  };

  let selection = e.Option.none<Extract<OperatorReply, { _tag: "ConnectorIndex" }>>();
  const connectors: IConnectorManagement = {
    *index(query) {
      selection = e.Option.none();
      const reply = yield* client.operate({ _tag: "ConnectorIndex", query });
      if (reply._tag !== "ConnectorIndex") return yield* failure(reply);
      if (reply.value.name !== query.name || reply.value._tag !== query._tag) return yield* refused;
      selection = e.Option.some(reply);
      return reply.value;
    },
    *change(request) {
      const current = selection;
      selection = e.Option.none();
      if (e.Option.isNone(current)) return yield* refused;
      const { binding, value } = current.value;
      if (value._tag !== request._tag || value.name !== request.name || value.revision !== request.revision) return yield* refused;
      const reply = yield* client.operate({ _tag: "ChangeConnector", request, binding });
      if (reply._tag !== "ChangeConnector") return yield* failure(reply);
      return reply.value;
    },
  };

  let resource = e.Option.none<{ readonly organization: string; readonly binding: string }>();
  const directory: IResourceDirectory = {
    providers: installedResourceProviders,
    *index(name) {
      if (e.Option.isSome(resource) && resource.value.organization !== name) return yield* refused;
      const reply = yield* client.operate({
        _tag: "ResourceIndex", name, ...(e.Option.isSome(resource) ? { binding: resource.value.binding } : {}),
      });
      if (reply._tag !== "ResourceIndex") return yield* failure(reply);
      const index = indexOf(reply.value);
      if (e.Option.isNone(index) || index.value.organization !== name ||
          e.Option.exists(resource, (selected) => selected.binding !== reply.binding)) return yield* refused;
      resource = e.Option.some({ organization: name, binding: reply.binding });
      return index.value;
    },
    *call({ organization, request }) {
      const current = resource;
      resource = e.Option.none();
      if (e.Option.isNone(current) || current.value.organization !== organization) return yield* refused;
      const reply = yield* client.operate({
        _tag: "CallResource", name: organization, binding: current.value.binding, request,
      });
      if (reply._tag !== "CallResource") return yield* failure(reply);
      return reply.value;
    },
    *observedRepository({ organization, provider, name }) {
      if (provider !== gitHost.kind || e.Option.isNone(resource) || resource.value.organization !== organization) return yield* refused;
      const reply = yield* client.operate({
        _tag: "ObserveRepository", name: organization, binding: resource.value.binding,
        request: { _tag: "GetRepository", provider: "git-host", name },
      });
      if (reply._tag !== "ObserveRepository") return yield* failure(reply);
      if (reply.value.organization !== organization) return yield* refused;
      return reply.value;
    },
    *recheckRepository({ target, candidate }) {
      const current = yield* directory.observedRepository(target);
      if (!e.Equal.equals(current, candidate)) return yield* refused;
    },
  };
  function* supports({ name, command }: { readonly name: string; readonly command: OperatorCommand }) {
    const named = command === "GetRepository" || command === "Operation" || command === "Provision";
    if (named && (e.Option.isNone(resource) || resource.value.organization !== name)) return false;
    const reply = yield* client.operate({
      _tag: "CommandSupport", name, command,
      ...(named && e.Option.isSome(resource) ? { binding: resource.value.binding } : {}),
    });
    return reply._tag === "CommandSupport" && reply.command === command;
  }

  return {
    maybeConnectorManagement: e.Option.some({ ...connectors, supports }),
    maybeResourceDirectory: e.Option.some({ ...directory, supports }),
    maybeTaskWriter: e.Option.some({ ...writer, supports }),
  };
}
