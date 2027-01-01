import type { FunctionReference } from "convex/server";
import * as e from "effect";

export interface CreateTaskRequest {
  readonly organization: string;
  readonly workflow: string;
  readonly fields: e.Schema.JsonObject;
  readonly maybeEvent: e.Option.Option<string>;
}

export interface MoveTaskRequest {
  readonly organization: string;
  readonly workflow: string;
  readonly task: string;
  readonly step: string;
}

const unsafeText = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
const DisplayText = e.Schema.NonEmptyString.check(e.Schema.makeFilter((text) => text.trim().length > 0 && !unsafeText.test(text)));

export const isWorkflowText = e.Schema.is(DisplayText);

export const CreatedTask = e.Schema.Struct({ task: DisplayText });
export type CreatedTask = typeof CreatedTask.Type;

export const TaskMove = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("moved"), step: DisplayText }),
  e.Schema.Struct({ status: e.Schema.Literal("running"), step: DisplayText }),
  e.Schema.Struct({ status: e.Schema.Literal("notFound") }),
  e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: DisplayText }),
]);
export type TaskMove = typeof TaskMove.Type;

export function createTaskArgs({ workflow, fields, maybeEvent }: CreateTaskRequest) {
  return e.Option.isSome(maybeEvent) ? { workflow, fields, event: maybeEvent.value } : { workflow, fields };
}

type Mutation<Args extends Record<string, unknown>, Result> = FunctionReference<"mutation", "public", Args & { readonly sessionToken: string }, Result>;

/** Only tests provide these references until the organization SDK publishes them. */
export class WorkflowMutationReferences extends e.Context.Service<
  WorkflowMutationReferences,
  {
    readonly createTask: Mutation<ReturnType<typeof createTaskArgs>, CreatedTask>;
    readonly moveTaskTo: Mutation<Pick<MoveTaskRequest, "workflow" | "task" | "step">, TaskMove>;
  }
>()("@jive-sh/jive/WorkflowMutationReferences") {}

// Convex assigns keys to ordinary objects when encoding. An own __proto__ would disappear or change the prototype.
export function hasPrototypeKey(fields: e.Schema.JsonObject): boolean {
  const pending: Array<e.Schema.JsonObject | e.Schema.JsonArray> = [fields];
  for (const value of pending) {
    if (Object.hasOwn(value, "__proto__")) return true;
    for (const entry of Object.values<e.Schema.Json>(value)) {
      const maybeEntry = e.Option.fromNullOr(entry);
      if (e.Option.isSome(maybeEntry) && typeof maybeEntry.value === "object") pending.push(maybeEntry.value);
    }
  }
  return false;
}
