/**
 * Preloaded by run.test.ts before the action's script, so that nothing it does leaves the machine: every request is written down and
 * answered from the test's list, or fails as the test says, `bun install` is the test's own program, and the wait between two
 * attempts is over at once.
 * The settings are beside the repository the script runs in.
 */
import { appendFileSync, readFileSync } from "node:fs";
import * as e from "effect";

const Settings = e.Schema.Struct({
  requests: e.Schema.String,
  bun: e.Schema.String,
  answers: e.Schema.Array(e.Schema.Struct({ url: e.Schema.String, status: e.Schema.Number, body: e.Schema.String })),
  /** Requests to these addresses are written down and then fail as a dropped connection does, with `reason`. */
  rejected: e.Schema.Array(e.Schema.Struct({ url: e.Schema.String, reason: e.Schema.String })),
});
const settings = e.Schema.decodeSync(e.Schema.fromJsonString(Settings))(readFileSync("../settings.json", "utf8"));

process.execPath = settings.bun;

const { fetch } = globalThis;
const answers = [...settings.answers];
globalThis.fetch = Object.assign(
  async (...input: Parameters<typeof fetch>) => {
    const request = new Request(...input);
    const sent = {
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      redirect: request.redirect,
      body: await request.text(),
    };
    appendFileSync(settings.requests, `${JSON.stringify(sent)}\n`);
    const maybeRejected = e.Array.findFirst(settings.rejected, ({ url }) => url === request.url);
    if (e.Option.isSome(maybeRejected)) throw new TypeError(maybeRejected.value.reason);
    const next = answers.findIndex(({ url }) => url === request.url);
    return e.Option.match(e.Array.head(next === -1 ? [] : answers.splice(next, 1)), {
      onNone: () => {
        throw new Error(`the test has no answer for ${request.url}`);
      },
      onSome: ({ status, body }) => new Response(body, { status, headers: { "Content-Type": "application/json" } }),
    });
  },
  { preconnect: fetch.preconnect },
);

const BETWEEN_ATTEMPTS_MS = 1500;
const { sleep } = Bun;
Bun.sleep = (delay) => sleep(delay === BETWEEN_ATTEMPTS_MS ? 1 : delay);
