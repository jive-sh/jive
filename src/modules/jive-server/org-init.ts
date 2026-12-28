import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import type { CreatedOrganizationValue } from "./contract";
import { ConnectDeclaration, DeviceStepValue } from "./organization-connectors";

/**
 * Typed `@jive-sh/server` function references and Effect schemas for initializing an organization from a connected
 * `git-host` repository (`pendingGitHostConnections:*` and `organizations:create` with `repository` +
 * `pendingConnectionId`).
 *
 * Defined with `makeFunctionReference` so `@jive-sh/jive` works against newer `@jive-sh/server` deployments before
 * `@jive-sh/server-client` publishes generated bindings, and fails with a clear upgrade message against older ones.
 */

export const DeployingRepository = e.Schema.Struct({
  owner: e.Schema.NonEmptyString,
  name: e.Schema.NonEmptyString,
  immutableId: e.Schema.NonEmptyString,
  ownerImmutableId: e.Schema.NonEmptyString,
});
export type DeployingRepository = typeof DeployingRepository.Type;

export const PendingGitHostConnector = e.Schema.Struct({
  system: e.Schema.NonEmptyString,
  name: e.Schema.NonEmptyString,
  packageName: e.Schema.NonEmptyString,
  mount: e.Schema.NonEmptyString,
  connect: ConnectDeclaration,
});
export type PendingGitHostConnector = typeof PendingGitHostConnector.Type;

export const PendingGitHostConnectorsValue = e.Schema.Array(PendingGitHostConnector);

export const PendingGitHostConnectionSummary = e.Schema.Struct({
  id: e.Schema.NonEmptyString,
  system: e.Schema.NonEmptyString,
  mount: e.Schema.NonEmptyString,
  packageName: e.Schema.NonEmptyString,
  account: e.Schema.Struct({ id: e.Schema.String, name: e.Schema.String }),
  expiresAt: e.Schema.Number,
  attachedOrganizationId: e.Schema.OptionFromOptionalKey(e.Schema.String),
});
export type PendingGitHostConnectionSummary = typeof PendingGitHostConnectionSummary.Type;

export const PendingGitHostConnectionsValue = e.Schema.Array(PendingGitHostConnectionSummary);

export const OAuthStepValue = e.Schema.Struct({
  kind: e.Schema.Literal("oauth-pkce"),
  authorizationUrl: e.Schema.String,
  expiresAt: e.Schema.Number,
  pollAfterMs: e.Schema.Number,
});
export type OAuthStep = typeof OAuthStepValue.Type;

export const PendingGitHostSignInValue = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("waiting"),
    requestId: e.Schema.NonEmptyString,
    step: e.Schema.Union([DeviceStepValue, OAuthStepValue]),
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("completed"),
    step: e.Schema.Struct({
      kind: e.Schema.Literal("done"),
      connectionId: e.Schema.NonEmptyString,
    }),
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("refused"),
    reason: e.Schema.String,
  }),
]);
export type PendingGitHostSignInResult = typeof PendingGitHostSignInValue.Type;

export const PendingGitHostRepository = e.Schema.Struct({
  owner: e.Schema.NonEmptyString,
  name: e.Schema.NonEmptyString,
  fullName: e.Schema.NonEmptyString,
  immutableId: e.Schema.NonEmptyString,
  ownerImmutableId: e.Schema.NonEmptyString,
  ownerType: e.Schema.Literals(["user", "organization"]),
  visibility: e.Schema.Literals(["public", "private"]),
  defaultBranch: e.Schema.String,
  url: e.Schema.String,
  canPush: e.Schema.Boolean,
});
export type PendingGitHostRepository = typeof PendingGitHostRepository.Type;

export const PendingGitHostRepositoriesValue = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("ok"),
    account: e.Schema.Struct({ id: e.Schema.String, name: e.Schema.String }),
    repositories: e.Schema.Array(PendingGitHostRepository),
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("refused"),
    reason: e.Schema.String,
  }),
]);
export type PendingGitHostRepositoriesResult = typeof PendingGitHostRepositoriesValue.Type;

const StartSignInArguments = e.Schema.Struct({
  sessionToken: e.Schema.String,
  system: e.Schema.String,
  inputs: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
});
export const encodeStartSignInArguments = e.Schema.encodeSync(StartSignInArguments);

const ListRepositoriesArguments = e.Schema.Struct({
  sessionToken: e.Schema.String,
  pendingConnectionId: e.Schema.String,
  owner: e.Schema.OptionFromOptionalKey(e.Schema.String),
});
export const encodeListRepositoriesArguments = e.Schema.encodeSync(ListRepositoriesArguments);

export const pendingGitHostOptions = makeFunctionReference<"query", { sessionToken: string }, typeof PendingGitHostConnectorsValue.Encoded>(
  "pendingGitHostConnections:options",
);

export const pendingGitHostList = makeFunctionReference<"query", { sessionToken: string }, typeof PendingGitHostConnectionsValue.Encoded>(
  "pendingGitHostConnections:list",
);

export const pendingGitHostStartSignIn = makeFunctionReference<"action", typeof StartSignInArguments.Encoded, typeof PendingGitHostSignInValue.Encoded>(
  "pendingGitHostConnections:startSignIn",
);

export const pendingGitHostPollSignIn = makeFunctionReference<
  "action",
  { sessionToken: string; system: string; requestId: string },
  typeof PendingGitHostSignInValue.Encoded
>("pendingGitHostConnections:pollSignIn");

export const pendingGitHostListRepositories = makeFunctionReference<
  "action",
  typeof ListRepositoriesArguments.Encoded,
  typeof PendingGitHostRepositoriesValue.Encoded
>("pendingGitHostConnections:listRepositories");

type CreateOrganizationWithRepositoryArgs = {
  sessionToken: string;
  name: string;
  convexServer: { hosting: "managed" } | { hosting: "selfHosted"; url: string; adminKey: string };
  repository: DeployingRepository;
  pendingConnectionId: string;
};

export const organizationsCreateWithRepository = makeFunctionReference<
  "action",
  CreateOrganizationWithRepositoryArgs,
  typeof CreatedOrganizationValue.Encoded
>("organizations:create");

/** Whether Convex refused a call because the server deployment does not define `functionName` yet. */
export const isMissingServerFunction = (reason: string, functionName: string): boolean =>
  reason.includes("Could not find public function") && reason.includes(functionName);
