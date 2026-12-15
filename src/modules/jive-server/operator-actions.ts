import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { ConnectorIndex } from "@/modules/organizations/connector-management";
import { RepositoryRead } from "@/modules/organizations/repository-read";
import { ResourceIndex } from "@/modules/organizations/resource-directory";
import { ResourceCall, ResourceResult } from "@/modules/organizations/resource-protocol";
import { TaskId } from "@/modules/organizations/workflow-read";
import { confirm, unavailable, type OperatorContext } from "./operator-membership";
import {
  ActiveTaskRun, ChangeRequest, GetRepository, IndexRequest, OperatorFailureStatus, TaskRequest, type OperatorFailure,
} from "./operator-protocol";

const strict = { onExcessProperty: "error" } as const;
const observed = RepositoryRead.members[1].fields.candidate.fields;
const Repository = e.Schema.Struct({
  id: e.Schema.NonEmptyString, name: observed.repository.fields.name, organization: observed.repository.fields.owner,
  immutableId: observed.immutableId, ownerImmutableId: observed.ownerImmutableId,
});

const ActionFailure = e.Schema.Union([e.Schema.Struct({ status: OperatorFailureStatus }), ActiveTaskRun]);
type Probe<R extends { readonly _tag: string }> = { readonly _tag: "Support"; readonly operation: R["_tag"] };
type Reply<R extends { readonly _tag: string }, A> =
  | { status: "supported"; version: 1; operation: R["_tag"] }
  | { status: "ok"; value: A }
  | typeof ActionFailure.Type;

const failed = e.Schema.decodeUnknownOption(ActionFailure, strict);
const supported = e.Schema.decodeUnknownOption(e.Schema.Struct({
  status: e.Schema.Literal("supported"), version: e.Schema.Literal(1), operation: e.Schema.NonEmptyString,
}), strict);

/** A fixed Convex action and its complete wire contract. No path, bearer or capability comes from the CLI. */
function mounted<R extends { readonly _tag: string }, A>(input: {
  readonly path: string;
  readonly request: e.Schema.Codec<R, unknown>;
  readonly value: e.Schema.Codec<A, unknown>;
}) {
  const fn = makeFunctionReference<"action", { request: R | Probe<R> }, Reply<R, A>>(input.path);
  const success = e.Schema.decodeUnknownOption(e.Schema.Struct({ status: e.Schema.Literal("ok"), value: input.value }), strict);
  const requestOf = e.Schema.decodeUnknownOption(input.request, strict);

  function* send(context: OperatorContext, request: R | Probe<R>): EffectGen<unknown, OperatorFailure> {
    yield* confirm(context);
    const answer = yield* e.Effect.result(e.Effect.gen(() => context.call({
      kind: "action", fn, args: { request }, destination: context.destination,
    })));
    // After dispatch a stale or lost answer cannot establish the outcome of a write.
    const checked = yield* e.Effect.result(e.Effect.gen(() => confirm(context)));
    if (e.Result.isFailure(checked)) return yield* unavailable;
    if (e.Result.isFailure(answer)) {
      // A deployment can change between discovery and execution. Match only this mount.
      if (answer.failure._tag === "JiveServerRefused" && answer.failure.call === input.path) {
        const missing = "Could not find public function for '" + input.path + "'.";
        const reason = answer.failure.reason.replace(/^(?:Convex returned HTTP 404: |\[Request ID: [0-9a-f]{16}\] Server Error\n)/, "");
        if (reason.trim() === missing) return yield* e.Effect.fail("unsupported" as const);
      }
      return yield* unavailable;
    }
    const text = JSON.stringify(answer.success);
    if (!text || text.includes(context.destination.bearer) || text.includes(context.session.sessionToken) ||
        text.includes(context.member.membershipCheck) ||
        e.Option.exists(context.original, ({ membershipCheck }) => text.includes(membershipCheck))) return yield* unavailable;
    const error = failed(answer.success);
    if (e.Option.isSome(error)) {
      const failure = error.value;
      if ((failure.status === "active" || failure.status === "ambiguous") && request._tag !== "MoveTo") return yield* unavailable;
      return yield* e.Effect.fail(failure.status === "active" ? failure : failure.status);
    }
    return answer.success;
  }

  function* probe(context: OperatorContext, operation: R["_tag"]): EffectGen<void, OperatorFailure> {
    const reply = supported(yield* send(context, { _tag: "Support", operation }));
    if (e.Option.isNone(reply) || reply.value.operation !== operation) return yield* e.Effect.fail("unsupported" as const);
  }

  function* run(context: OperatorContext, operation: R): EffectGen<A, OperatorFailure> {
    const parsed = requestOf(operation);
    if (e.Option.isNone(parsed)) return yield* unavailable;
    yield* probe(context, parsed.value._tag);
    const answer = success(yield* send(context, parsed.value));
    if (e.Option.isNone(answer)) return yield* unavailable;
    return answer.value.value;
  }

  return { probe, run };
}

export const writeTask = mounted({
  path: "workflows:writeTask", request: TaskRequest, value: e.Schema.NullOr(TaskId),
});
export const connectorIndex = mounted({
  path: "dependencies:connectorIndex", request: IndexRequest, value: ConnectorIndex,
});
export const changeConnector = mounted({
  path: "dependencies:changeConnector", request: ChangeRequest, value: e.Schema.Literal("accepted"),
});
export const resourceIndex = mounted({
  path: "namedResources:index", request: e.Schema.TaggedStruct("Index", {}), value: ResourceIndex,
});
export const callResource = mounted({
  path: "namedResources:call", request: ResourceCall, value: ResourceResult,
});
export const getRepository = mounted({
  path: "namedResources:call", request: GetRepository, value: Repository,
});
