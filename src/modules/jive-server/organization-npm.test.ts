import { expect, test } from "bun:test";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { modules } from "@/modules";
import { JiveServerImpl } from "./impl";

const npmPath = "/ci/package-registry/provision";

async function provision(input: { oldDirectory?: boolean; explicitOrganization?: string; recordedUrl?: string } = {}) {
  const audiences: string[] = [];
  const requests: Array<{ url: string; authorization: string | null; body: unknown; redirect: string }> = [];
  const recordedUrl = input.recordedUrl ?? "https://acme-org.convex.cloud";
  const fetch: typeof globalThis.fetch = Object.assign(async (
    target: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1],
  ) => {
    const request = target instanceof Request ? new Request(target, init) : new Request(String(target), init);
    requests.push({ url: request.url, authorization: request.headers.get("authorization"), body: await request.json(), redirect: request.redirect });
    const body = requests.at(-1)!.body as { path?: string };
    if (body.path === "organizationBuildPlan:authenticatedOrganization") {
      return input.oldDirectory
        ? Response.json({ status: "error", errorMessage: "Could not find public function for 'organizationBuildPlan:authenticatedOrganization'." }, { status: 400 })
        : Response.json({ status: "success", value: { name: "acme", url: recordedUrl } });
    }
    if (body.path === "organizationBuildPlan:authenticatedUrl") return Response.json({ status: "success", value: recordedUrl });
    return Response.json({ status: "ready", instanceId: "npm:@acme/example", instance: {} });
  }, { preconnect: globalThis.fetch.preconnect });
  const result = await e.Effect.runPromise(e.pipe(
    e.Effect.gen(function* () {
      return yield* (yield* modules.jiveServer).provisionOrganizationNpm({
        packageName: "@acme/example",
        maybeOrganization: e.Option.fromNullishOr(input.explicitOrganization),
        maybeRepositoryOwner: e.Option.some("Acme"),
        *idToken(audience) {
          audiences.push(audience);
          return `signed-for-${audience}`;
        },
      });
    }),
    e.Effect.result,
    e.Effect.provide(JiveServerImpl.Layer.pipe(e.Layer.provide(FetchHttpClient.layer))),
    e.Effect.provideService(FetchHttpClient.Fetch, fetch),
  ));
  return { result, audiences, requests };
}

test("uses separate signed audiences for the directory and the organization's provisioning route", async () => {
  const { result, audiences, requests } = await provision();
  expect(result).toEqual(e.Result.succeed({ _tag: "Ready", instanceId: "npm:@acme/example", outputs: {} }));
  expect(audiences).toEqual(["https://api.jive.sh", "jive-organization:acme"]);
  expect(requests).toHaveLength(2);
  expect(requests[0]?.body).toMatchObject({ path: "organizationBuildPlan:authenticatedOrganization", args: {} });
  expect(requests[0]?.authorization).toBe("Bearer signed-for-https://api.jive.sh");
  expect(requests[1]).toEqual({
    url: `https://acme-org.convex.site${npmPath}`, authorization: "Bearer signed-for-jive-organization:acme",
    body: { packageName: "@acme/example" }, redirect: "error",
  });
});

test("a directory without repository discovery can resolve the GitHub owner by name", async () => {
  const { result, requests } = await provision({ oldDirectory: true });
  expect(e.Result.isSuccess(result)).toBe(true);
  expect(requests[1]?.body).toMatchObject({ path: "organizationBuildPlan:authenticatedUrl", args: { name: "acme" } });
  expect(requests[2]?.url).toBe(`https://acme-org.convex.site${npmPath}`);
});

test("an invalid deployment origin gets no organization token or npm request", async () => {
  const { result, audiences, requests } = await provision({ explicitOrganization: "custom", recordedUrl: "https://example.com/" });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(audiences).toEqual(["https://api.jive.sh"]);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body).toMatchObject({ path: "organizationBuildPlan:authenticatedUrl", args: { name: "custom" } });
});
