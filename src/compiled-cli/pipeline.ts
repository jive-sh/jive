import { api, convexUrl } from "@jive-sh/server-client";
import { getFunctionName } from "convex/server";
import * as e from "effect";
import { JIVE_API_AUDIENCE } from "@/modules/jive-server/interface";

export const job = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.invalid/token?job=fixture",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-secret",
};

const directoryToken = "fixture-directory-secret";
const organizationToken = "fixture-organization-secret";
const sessionToken = "fixture-pipeline-secret";
const success = (value: object) => Response.json({ status: "success", value });
const denied = () => new Response(null, { status: 403 });

/** The compiled process has no live HTTP transport. Accept only the two publishing job protocols. */
export const pipelineFetch: typeof globalThis.fetch = Object.assign(async (
  target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
) => {
  const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
  const authorization = request.headers.get("authorization");
  if (request.method === "GET" && authorization === "Bearer " + job.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    const audience = (name: string) => job.ACTIONS_ID_TOKEN_REQUEST_URL + "&audience=" + encodeURIComponent(name);
    if (request.url === audience(JIVE_API_AUDIENCE)) return Response.json({ value: directoryToken });
    if (request.url === audience("jive-organization:acme")) return Response.json({ value: organizationToken });
  }
  if (request.method !== "POST" || request.redirect !== "error") return denied();
  const body: unknown = await request.json();
  const matches = (call: { path: string; args: object }) => e.Equal.equals(body, { ...call, format: "convex_encoded_json" });
  if (request.url === convexUrl + "/api/action") {
    if (authorization === "Bearer " + directoryToken && matches({ path: getFunctionName(api.pipelineSessions.signIn), args: {} })) {
      return success({ status: "signedIn", sessionToken, expiresAt: Date.now() + 3_600_000 });
    }
    if (authorization === null && matches({
      path: getFunctionName(api.provision.default),
      args: { sessionToken, kind: "convex-deployment", instance: { name: "acme" } },
    })) {
      return success({ status: "ready", instanceId: "deployment", instance: {}, outputs: { url: "https://acme.invalid" } });
    }
  }
  if (request.url === convexUrl + "/api/query" && authorization === "Bearer " + directoryToken &&
      matches({ path: "organizationBuildPlan:authenticatedOrganization", args: {} })) {
    return success({ name: "acme", url: "https://acme-org.convex.cloud" });
  }
  if (request.url === "https://acme-org.convex.site/ci/package-registry/provision" &&
      authorization === "Bearer " + organizationToken && e.Equal.equals(body, { packageName: "@acme/example" })) {
    return Response.json({ status: "ready", instanceId: "npm", instance: {} });
  }
  return denied();
}, { preconnect() {} });
