import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { createHash, randomBytes } from "node:crypto";
import { packageForConnector, type ConnectorChange, type ConnectorIndex } from "@/modules/organizations/connector-management";
import { installedResourceProviders, resourceDirectory, type ResourceIndex } from "@/modules/organizations/resource-directory";
import { boundResourceCall } from "@/modules/organizations/resource-operations";
import { resourceResult } from "@/modules/organizations/resource-protocol";
import { repositoryId } from "@/modules/organizations/resolve-repositories";
import {
  callResource, changeConnector, connectorIndex, getRepository, resourceIndex, writeTask,
} from "./operator-actions";
import {
  person, refused, sessionBinding, unavailable, type MemberOperation, type Membership,
  type OperatorAccess, type OperatorCall, type OperatorContext,
} from "./operator-membership";
import { OperatorRequest, type OperatorFailure, type OperatorReply } from "./operator-protocol";

const decode = e.Schema.decodeUnknownOption(OperatorRequest, { onExcessProperty: "error" });
const digest = (value: ConnectorIndex | ResourceIndex) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface Selection {
  readonly session: string;
  readonly member: Membership;
  readonly index: string;
  readonly kind: "ResourceIndex" | "ConnectorIndex";
}

function offered({ index, change }: { readonly index: ConnectorIndex; readonly change: ConnectorChange }) {
  if (index.name !== change.name || index.revision !== change.revision) return false;
  if (change._tag === "Uninstall") return index._tag === "Uninstall" && index.mounts.includes(change.mount);
  if (index._tag !== "Install") return false;
  const candidate = index.available.find(({ connector }) => packageForConnector(connector) === change.package);
  if (!candidate || !change.requested.length) return false;
  const selected = candidate.offers.filter((offer) => change.requested.some((one) => e.Equal.equals(one, offer)));
  return e.Equal.equals(selected, change.requested);
}

export function operatorOrganization(operation: OperatorRequest) {
  if (operation._tag === "ConnectorIndex") return operation.query.name;
  if (operation._tag === "ChangeConnector") return operation.request.name;
  return operation.name;
}

/** A daemon restart invalidates all pending selections. No session token, JWT or grant is cached. */
export class ManagedOperators {
  private readonly pending = new Map<string, Selection>();

  constructor(private readonly providers = installedResourceProviders) {}

  private remember(input: { readonly context: OperatorContext; readonly index: ConnectorIndex | ResourceIndex }) {
    const { context, index } = input;
    // Completion can abandon a selection at any time. Bound the outstanding, short-lived references.
    if (this.pending.size >= 1024) {
      const oldest = this.pending.keys().next();
      if (!oldest.done) this.pending.delete(oldest.value);
    }
    const binding = randomBytes(32).toString("hex");
    this.pending.set(binding, {
      member: context.member, session: sessionBinding(context), index: digest(index),
      kind: "bindings" in index ? "ResourceIndex" : "ConnectorIndex",
    });
    return binding;
  }

  *execute(input: MemberOperation & {
    readonly access: OperatorAccess;
    readonly call: OperatorCall;
  }): EffectGen<OperatorReply, OperatorFailure> {
    const request = decode(input.operation);
    if (e.Option.isNone(request)) return yield* refused;
    const operation = request.value;
    const name = operatorOrganization(operation);
    const issued = person({ name, access: input.access });
    if (e.Option.isNone(issued) || input.access.expiresAt > input.session.expiresAt) return yield* refused;
    const { member, destination } = issued.value;
    for (const [binding, selection] of this.pending) {
      if (selection.member.expiresAt <= Date.now()) this.pending.delete(binding);
    }
    const previous = "binding" in operation && operation.binding !== undefined
      ? this.pending.get(operation.binding) : undefined;
    const context: OperatorContext = {
      ...input, member, destination, original: e.Option.fromUndefinedOr(previous?.member),
    };
    if ("binding" in operation && operation.binding !== undefined &&
        (!previous || previous.session !== sessionBinding(context) ||
          previous.kind !== (operation._tag === "ChangeConnector" ? "ConnectorIndex" : "ResourceIndex"))) {
      return yield* refused;
    }

    switch (operation._tag) {
      case "CommandSupport": {
        const { command } = operation;
        // Completion only. Never use this answer to skip the action probe on the actual command.
        switch (command) {
          case "Create":
          case "MoveTo":
            if (previous || member.role !== "owner") return yield* refused;
            yield* writeTask.probe(context, command);
            break;
          case "Install":
          case "Uninstall":
            if (previous || member.role !== "owner") return yield* refused;
            yield* connectorIndex.probe(context, command);
            yield* changeConnector.probe(context, command);
            break;
          case "GetRepository":
          case "Operation":
          case "Provision":
            if (!previous) return yield* refused;
            if (command === "GetRepository") yield* getRepository.probe(context, command);
            else yield* callResource.probe(context, command);
            break;
        }
        return { _tag: "CommandSupport", command };
      }
      case "WriteTask": {
        // Owner-only in the draft. The organization still authorizes each write in its transaction.
        if (member.role !== "owner") return yield* refused;
        const value = yield* writeTask.run(context, operation.request);
        if ((operation.request._tag === "MoveTo") !== (value === null)) return yield* unavailable;
        return { _tag: "WriteTask", value };
      }
      case "ConnectorIndex": {
        if (member.role !== "owner") return yield* refused;
        // A deployment can list mounts while lacking the evidence needed for removal.
        // Do not offer a selection or prompt unless it can handle the matching change.
        yield* changeConnector.probe(context, operation.query._tag);
        const value = yield* connectorIndex.run(context, operation.query);
        if (value.name !== name || value._tag !== operation.query._tag) return yield* refused;
        if (value._tag === "Install" && value.available.some(({ offers }) =>
          new Set(offers.map(({ resourceType }) => resourceType)).size !== offers.length)) return yield* refused;
        return { _tag: "ConnectorIndex", binding: this.remember({ context, index: value }), value };
      }
      case "ChangeConnector": {
        if (!previous || member.role !== "owner") return yield* refused;
        // Consume before any suspension. Even a timeout or a dropped reply cannot replay this approval.
        this.pending.delete(operation.binding);
        const change = operation.request;
        const index = yield* connectorIndex.run(context, { name, _tag: change._tag });
        if (previous.index !== digest(index) || !offered({ index, change })) return yield* refused;
        return { _tag: "ChangeConnector", value: yield* changeConnector.run(context, change) };
      }
      case "ResourceIndex":
      case "ObserveRepository":
      case "CallResource": {
        if (operation._tag === "CallResource") {
          if (!previous) return yield* refused;
          // Consume the selection before the first suspension, including on a lost reply.
          this.pending.delete(operation.binding);
        }
        const value = yield* resourceIndex.run(context, { _tag: "Index" });
        if (value.organization !== name || (previous && previous.index !== digest(value))) return yield* refused;
        const entries = resourceDirectory({ organization: name, index: value, providers: this.providers });
        if (e.Option.isNone(entries)) return yield* refused;
        if (operation._tag === "ResourceIndex") {
          const binding = operation.binding ?? this.remember({ context, index: value });
          return { _tag: "ResourceIndex", binding, value };
        }
        if (operation._tag === "CallResource") {
          const { request } = operation;
          const { binding } = request;
          const selected = entries.value.get(binding.provider + "." + binding.name);
          if (!selected || !e.Equal.equals(selected.binding, binding)) return yield* refused;
          const checked = boundResourceCall({
            selected, operation: request._tag === "Provision" ? "provision" : request.operation, input: request.input,
          });
          if (e.Option.isNone(checked) || !e.Equal.equals(checked.value, request)) return yield* refused;
          const answer = yield* callResource.run(context, checked.value);
          const result = resourceResult({ request, value: answer });
          if (e.Option.isNone(result)) return yield* unavailable;
          const latest = yield* resourceIndex.run(context, { _tag: "Index" });
          if (!e.Equal.equals(value, latest)) return yield* unavailable;
          return { _tag: "CallResource", value: result.value };
        }
        const target = operation.request;
        const selected = entries.value.get(target.provider + "." + target.name);
        if (!selected?.binding.repository || selected.binding.type !== "repository") return yield* refused;
        const { binding } = selected;
        const repo = yield* getRepository.run(context, target);
        const repository = { owner: repo.organization, name: repo.name };
        if (repo.id !== binding.instance || repositoryId(repository) !== repo.id ||
            repo.immutableId !== binding.repository?.immutableId ||
            repo.ownerImmutableId !== binding.repository.ownerImmutableId) return yield* refused;
        const latest = yield* resourceIndex.run(context, { _tag: "Index" });
        if (!e.Equal.equals(value, latest)) return yield* refused;
        // The same deployment can publish more than one name for a repository. Bind the exact name,
        // connection and immutable IDs to this selection, independently of deployment registrations.
        const observationId = createHash("sha256").update(JSON.stringify({
          selection: operation.binding, binding, repository,
        })).digest("hex");
        return { _tag: "ObserveRepository", value: {
          organization: name, repository, immutableId: repo.immutableId, ownerImmutableId: repo.ownerImmutableId,
          connectionId: binding.connection, label: binding.connection, observationId,
        } };
      }
    }
  }
}
