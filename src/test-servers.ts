import * as e from "effect";
import { FetchHttpClient } from "effect/http";

/** For tests: whatever jive asks over HTTP is answered here, so nothing leaves this machine. */

export interface FakeRequest {
  readonly method: string;
  readonly url: string;
  readonly maybeAuthorization: e.Option.Option<string>;
  readonly redirect: string;
  /** The body as sent, and the JSON object it holds. */
  readonly text: string;
  readonly body: Readonly<Record<string, unknown>>;
}

const decodeBody = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));

/** A `fetch` that `answer` answers, recording each request, and the layer that gives it to jive's HTTP client. */
export function fakeServers(answer: (request: FakeRequest) => Response | Promise<Response>) {
  const requests: Array<FakeRequest> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    async (...[target, ...init]: Parameters<typeof globalThis.fetch>) => {
      const sent = target instanceof Request ? new Request(target, ...init) : new Request(String(target), ...init);
      const text = await sent.text();
      const request: FakeRequest = {
        method: sent.method,
        url: sent.url,
        maybeAuthorization: e.Option.fromNullOr(sent.headers.get("authorization")),
        redirect: sent.redirect,
        text,
        body: text === "" ? {} : decodeBody(text),
      };
      requests.push(request);
      return answer(request);
    },
    // The fake reaches no network, so it preconnects to nothing.
    { preconnect: () => {} },
  );
  // The fetch goes along with the client: jive's own layers hold the same client, built once, which would keep the real one.
  return { requests, layer: e.pipe(FetchHttpClient.layer, e.Layer.provideMerge(e.Layer.succeed(FetchHttpClient.Fetch, fetch))) };
}

const decodeCall = e.Schema.decodeUnknownSync(e.Schema.Struct({ path: e.Schema.String, args: e.Schema.Record(e.Schema.String, e.Schema.Unknown) }));

/** The Convex function a request calls, with its arguments as they are encoded. */
export const convexCall = ({ body }: FakeRequest) => decodeCall(body);

/** Convex answering `value`, which is written as it is: bytes are `{ $bytes: <base64> }`. */
export const convexSuccess = (value: unknown): Response => Response.json({ status: "success", value });
