import { RELAYED_REQUESTS, type ResponseEnvelope } from "../protocol";

/** What the native host does with one message from Chrome: a line for the daemon, or its own refusal to send back. */
export type RelayDecision =
  | { readonly _tag: "Relay"; readonly line: string }
  | { readonly _tag: "Refuse"; readonly response: ResponseEnvelope };

const relayed = new Set<unknown>(RELAYED_REQUESTS);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * Relays a message only when its request is one the extension sends (`RELAYED_REQUESTS`). What goes to the daemon is the
 * parsed message written again, never Chrome's text, so the daemon decodes exactly the request checked here: no repeated
 * key and no line break can make it read another. Only the request's tag is looked at.
 */
export function relayDecision(text: string): RelayDecision {
  const refuse = (requestId: string, message: string): RelayDecision => ({ _tag: "Refuse", response: { requestId, response: { _tag: "Failed", message } } });
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return refuse("", "jive-native-host could not read that message");
  }
  if (!isRecord(message)) return refuse("", "jive-native-host could not read that message");
  const requestId = typeof message["requestId"] === "string" ? message["requestId"] : "";
  const request = message["request"];
  if (!isRecord(request) || !relayed.has(request["_tag"])) return refuse(requestId, "jive-native-host relays only what the Jive extension asks");
  return { _tag: "Relay", line: JSON.stringify(message) };
}
