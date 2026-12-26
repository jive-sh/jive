import { expect, test } from "bun:test";
import * as e from "effect";
import type { FunctionReference, FunctionReturnType } from "convex/server";
import { convexToJson, jsonToConvex } from "convex/values";
import type { api } from "@jive-sh/server-client";
import {
  ChosenResource,
  ConnectorGroups,
  OrganizationAccess,
  OrganizationRole,
  OrganizationServers,
  RepositoryChoices,
  RequiredResources,
  connectorGroups,
  repositoryChoices,
} from "./organization-repository";
import {
  AccountValue,
  AddCallerValue,
  ClaimValue,
  ConnectableValue,
  ConnectValue,
  CreatedOrganizationValue,
  OpenedSignInRequestValue,
  PipelineSignInValue,
  ProvisionValue,
  PublicKeyValue,
  SignatureValue,
} from "./contract";
import { ListPasskeysValue, LookupPasskeyValue, OrganizationPasskey, OrganizationSshPublicKeyValue } from "./organization-keys";

/**
 * jive's decoders against `@jive-sh/server-client`, the server's own published types. The type checks fail `tsc` (and
 * so the audit) when the server can answer something a decoder rejects; the round trips run a value of the server's
 * type through `convex_encoded_json` the way a call does, which is where bytes once came back in a shape jive misread.
 */

/** True when every answer the server declares for `F` is one `S` decodes. */
type Decodes<S extends e.Schema.Top, F extends FunctionReference<"query" | "action">> = [FunctionReturnType<F>] extends [S["Encoded"]] ? true : false;

const contract: {
  readonly open: Decodes<typeof OpenedSignInRequestValue, typeof api.signInRequests.open>;
  readonly addCaller: Decodes<typeof AddCallerValue, typeof api.signInRequests.addCaller>;
  readonly claim: Decodes<typeof ClaimValue, typeof api.signInRequests.claim>;
  readonly pipelineSignIn: Decodes<typeof PipelineSignInValue, typeof api.pipelineSessions.signIn>;
  readonly provision: Decodes<typeof ProvisionValue, typeof api.provision.default>;
  readonly createOrganization: Decodes<typeof CreatedOrganizationValue, typeof api.organizations.create>;
  readonly requiredResources: Decodes<typeof RequiredResources, typeof api.organizations.requiredResources>;
  readonly organizationRole: Decodes<typeof OrganizationRole, typeof api.organizationMemberships.list>;
  readonly organizationServers: Decodes<typeof OrganizationServers, typeof api.organizations.list>;
  readonly organizationAccess: Decodes<typeof OrganizationAccess, typeof api.organizations.accessToken>;
  readonly chooseRequiredResource: Decodes<typeof ChosenResource, typeof api.organizations.chooseRequiredResource>;
  readonly organizationConnectorGroups: Decodes<typeof ConnectorGroups, typeof connectorGroups>;
  readonly organizationRepositoryChoices: Decodes<typeof RepositoryChoices, typeof repositoryChoices>;
  readonly account: Decodes<typeof AccountValue, typeof api.accounts.me>;
  readonly publicKey: Decodes<typeof PublicKeyValue, typeof api.ssh.publicKey>;
  readonly sign: Decodes<typeof SignatureValue, typeof api.ssh.sign>;
} = {
  open: true,
  addCaller: true,
  claim: true,
  pipelineSignIn: true,
  provision: true,
  createOrganization: true,
  requiredResources: true,
  organizationRole: true,
  organizationServers: true,
  organizationAccess: true,
  chooseRequiredResource: true,
  organizationConnectorGroups: true,
  organizationRepositoryChoices: true,
  account: true,
  publicKey: true,
  sign: true,
};

/** A value as Convex writes it in an answer. */
const written = e.flow(convexToJson, e.Schema.encodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown)));
/** What `schema` reads from an answer's text. */
const read = <S extends e.Schema.Codec<unknown, unknown>>(schema: S): ((text: string) => S["Type"]) =>
  e.flow(e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.MutableJson)), jsonToConvex, e.Schema.decodeUnknownSync(schema));

test("GitHub readiness lists organization names and sign-in returns one account", () => {
  const ready = { organizations: ["acme", "acme-labs"] };
  const connected = { status: "connected" as const, account: "octocat" };
  expect(read(ConnectableValue)(written(ready))).toEqual(ready);
  expect(read(ConnectValue)(written(connected))).toEqual({ ...connected, previousNotEnded: e.Option.none() });
});

test("every decoder accepts what the server's types say it answers", () => {
  expect(Object.values(contract).every(Boolean)).toBe(true);
});

test("a signature comes back as bytes through convex_encoded_json", () => {
  const signature = new Uint8Array(84).fill(7).buffer;
  const decoded = read(SignatureValue)(written({ signature }));
  expect(new Uint8Array(decoded.signature)).toEqual(new Uint8Array(signature));
});

test("a sign-in request decodes with and without the phone count", () => {
  const opened = { requestId: "r", claimSecret: "s", loginUrl: "https://jive.sh/login?request=r", expiresAt: 1 };
  expect(read(OpenedSignInRequestValue)(written({ ...opened, approvalDevices: 2 })).approvalDevices).toEqual(e.Option.some(2));
  expect(read(OpenedSignInRequestValue)(written(opened)).approvalDevices).toEqual(e.Option.none());
});

test("organization key decoders round-trip through convex_encoded_json", () => {
  const passkey = { credentialId: "AQIDBA", publicKeySpki: "MFkwEw==", rpId: "www.npmjs.com" };
  expect(read(OrganizationPasskey)(written(passkey))).toEqual(passkey);
  expect(read(LookupPasskeyValue)("null")).toEqual(e.Option.none());
  expect(read(LookupPasskeyValue)(written(passkey))).toEqual(e.Option.some(passkey));
  expect(read(ListPasskeysValue)(written([passkey]))).toEqual([passkey]);
  expect(read(OrganizationSshPublicKeyValue)("null")).toEqual(e.Option.none());
  expect(read(OrganizationSshPublicKeyValue)(written({ publicKey: "ssh-ed25519 AAAA jive.sh" }))).toEqual(
    e.Option.some({ publicKey: "ssh-ed25519 AAAA jive.sh" }),
  );
});
