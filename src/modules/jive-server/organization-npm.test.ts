import { expect, test } from "bun:test";
import * as e from "effect";
import { modules } from "@/modules";
import { convexSuccess, fakeServers } from "@/test-servers";
import { JiveServerImpl } from "./impl";

const npmPath = "/ci/package-registry/provision";

interface Directory {
  /** Whether the directory is too old to find an organization by the repository. */
  readonly isOld: boolean;
  readonly maybeOrganization: e.Option.Option<string>;
  readonly recordedUrl: string;
}
const DIRECTORY: Directory = { isOld: false, maybeOrganization: e.Option.none(), recordedUrl: "https://acme-org.convex.cloud" };

async function provision({ isOld, maybeOrganization, recordedUrl }: Directory, maybeRefusal: e.Option.Option<Response> = e.Option.none()) {
  const audiences: Array<string> = [];
  const { requests, layer } = fakeServers(({ body }) => {
    if (body["path"] === "organizationBuildPlan:authenticatedOrganization") {
      if (e.Option.isSome(maybeRefusal)) return maybeRefusal.value;
      return isOld
        ? Response.json(
            { status: "error", errorMessage: "Could not find public function for 'organizationBuildPlan:authenticatedOrganization'." },
            { status: 400 },
          )
        : convexSuccess({ name: "acme", url: recordedUrl });
    }
    if (body["path"] === "organizationBuildPlan:authenticatedUrl") return convexSuccess(recordedUrl);
    return Response.json({ status: "ready", instanceId: "npm:@acme/example", instance: {} });
  });
  const result = await e.Effect.runPromise(
    e.pipe(
      e.Effect.gen(function* () {
        return yield* (yield* modules.jiveServer).provisionOrganizationNpm({
          packageName: "@acme/example",
          maybeOrganization,
          maybeRepositoryOwner: e.Option.some("Acme"),
          *idToken(audience) {
            audiences.push(audience);
            return `signed-for-${audience}`;
          },
        });
      }),
      e.Effect.result,
      e.Effect.provide(e.pipe(JiveServerImpl.Layer, e.Layer.provideMerge(layer))),
    ),
  );
  return { result, audiences, requests };
}

test("uses separate signed audiences for the directory and the organization's provisioning route", async () => {
  const { result, audiences, requests } = await provision(DIRECTORY);
  expect(result).toEqual(e.Result.succeed({ _tag: "Ready", instanceId: "npm:@acme/example", outputs: {} }));
  expect(audiences).toEqual(["https://api.jive.sh", "jive-organization:acme"]);
  expect(requests).toMatchObject([
    { body: { path: "organizationBuildPlan:authenticatedOrganization", args: {} }, maybeAuthorization: e.Option.some("Bearer signed-for-https://api.jive.sh") },
    {
      url: `https://acme-org.convex.site${npmPath}`,
      maybeAuthorization: e.Option.some("Bearer signed-for-jive-organization:acme"),
      text: '{"packageName":"@acme/example"}',
      redirect: "error",
    },
  ]);
});

test("a directory without repository discovery can resolve the GitHub owner by name", async () => {
  const { result, requests } = await provision({ ...DIRECTORY, isOld: true });
  expect(e.Result.isSuccess(result)).toBe(true);
  expect(requests).toMatchObject([
    { body: { path: "organizationBuildPlan:authenticatedOrganization" } },
    { body: { path: "organizationBuildPlan:authenticatedUrl", args: { name: "acme" } } },
    { url: `https://acme-org.convex.site${npmPath}` },
  ]);
});

test("a tag alone cannot trigger owner lookup or npm provisioning", async () => {
  const tag = "Could not find public function for 'organizationBuildPlan:authenticatedOrganization'.";
  const reply = Response.json({ status: "error", errorMessage: "Server Error", errorData: { tag, message: "Access denied" } }, { status: 560 });
  const { result, audiences, requests } = await provision(DIRECTORY, e.Option.some(reply));
  expect(e.Result.isFailure(result) && result.failure).toMatchObject({ _tag: "JiveServerRefused", reason: `${tag}: Access denied` });
  expect(audiences).toEqual(["https://api.jive.sh"]);
  expect(requests).toHaveLength(1);
});

test("an invalid deployment origin gets no organization token or npm request", async () => {
  const { result, audiences, requests } = await provision({ ...DIRECTORY, maybeOrganization: e.Option.some("custom"), recordedUrl: "https://example.com/" });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(audiences).toEqual(["https://api.jive.sh"]);
  expect(requests).toMatchObject([{ body: { path: "organizationBuildPlan:authenticatedUrl", args: { name: "custom" } } }]);
});
