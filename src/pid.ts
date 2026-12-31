import * as e from "effect";

/** Parses pidfile text strictly as a positive safe integer PID. */
export function parsePid(raw: string): e.Option.Option<number> {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return e.Option.none();
  return e.Option.liftPredicate(Number(trimmed), (pid) => Number.isSafeInteger(pid) && pid > 0);
}
