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
