/** Preloaded by setup-secrets.test.ts before the action's script, so that what it asks Jive goes to the test's own server, and nothing leaves the machine. */
import * as e from "effect";

const { fetch } = globalThis;
const standIn = e.Option.getOrThrow(e.Option.fromUndefinedOr(process.env["STAND_IN_FOR_JIVE"]));
globalThis.fetch = Object.assign(
  async (...[target, ...init]: Parameters<typeof fetch>) => {
    const { origin, pathname, search } = new URL(target instanceof Request ? target.url : target);
    if (origin !== "https://api.jive.sh") throw new Error(`the test has no answer for ${origin}`);
    return fetch(`${standIn}${pathname}${search}`, ...init);
  },
  { preconnect: fetch.preconnect },
);
