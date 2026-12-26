import { makeFunctionReference } from "convex/server";
import * as e from "effect";

/**
 * Function references, HTTP paths, and Effect schemas for the organization CLI v2 connector APIs
 * (`jive-abstract-organization@0.34.0`, `app/connectors/cli.ts`, `app/connectors/cli-tables.ts`,
 * and `app/connectors/functions.ts`).
 */

export const CI_CONNECTORS_DISCOVER_PATH = "/ci/connectors/discover";
export const CI_CONNECTORS_ON_PATH = "/ci/connectors/on";

export const RequestedResource = e.Schema.Struct({
  provider: e.Schema.String,
  resourceType: e.Schema.String,
});
export type RequestedResource = typeof RequestedResource.Type;

export const ConnectInputField = e.Schema.Struct({
  name: e.Schema.String,
  input: e.Schema.Union([
    e.Schema.Struct({ _tag: e.Schema.Literal("FreeText") }),
    e.Schema.Struct({ _tag: e.Schema.Literal("Choice"), options: e.Schema.Array(e.Schema.String) }),
  ]),
});
export type ConnectInputField = typeof ConnectInputField.Type;

export const ConnectDeclaration = e.Schema.Struct({
  inputs: e.Schema.Array(ConnectInputField),
  steps: e.Schema.Array(e.Schema.Struct({
    kind: e.Schema.Literals(["device-code", "oauth-pkce", "done"]),
  })),
});
export type ConnectDeclaration = typeof ConnectDeclaration.Type;

export const ConnectorOffer = e.Schema.Struct({
  provider: e.Schema.String,
  resourceType: e.Schema.String,
  label: e.Schema.String,
  description: e.Schema.String,
  permissions: e.Schema.Array(e.Schema.String),
});
export type ConnectorOffer = typeof ConnectorOffer.Type;

export const SerializedIdArgument = e.Schema.Struct({
  argument: e.Schema.String,
  resourceType: e.Schema.String,
  permission: e.Schema.String,
});
export type SerializedIdArgument = typeof SerializedIdArgument.Type;

export const SerializedObjectField = e.Schema.Struct({
  fieldType: e.Schema.Unknown,
  optional: e.Schema.Boolean,
});
export type SerializedObjectField = typeof SerializedObjectField.Type;

export const SerializedOperation = e.Schema.Struct({
  name: e.Schema.String,
  requires: e.Schema.String,
  authorizeAt: e.Schema.optionalKey(e.Schema.Literal("createdIn")),
  idArguments: e.Schema.Array(SerializedIdArgument),
  args: e.Schema.Record(e.Schema.String, SerializedObjectField),
  returns: e.Schema.Unknown,
});
export type SerializedOperation = typeof SerializedOperation.Type;

export const SerializedResourceType = e.Schema.Struct({
  name: e.Schema.String,
  module: e.Schema.String,
  label: e.Schema.String,
  description: e.Schema.String,
  permissions: e.Schema.Array(e.Schema.String),
  requires: e.Schema.Struct({
    create: e.Schema.String,
    get: e.Schema.String,
    list: e.Schema.String,
    update: e.Schema.String,
    remove: e.Schema.String,
  }),
  spec: e.Schema.Unknown,
  resource: e.Schema.Unknown,
  changes: e.Schema.Unknown,
  parent: e.Schema.Unknown,
  idParts: e.Schema.optionalKey(e.Schema.Array(e.Schema.String)),
  operations: e.Schema.Array(SerializedOperation),
});
export type SerializedResourceType = typeof SerializedResourceType.Type;

export const ConnectorProviderSchema = e.Schema.Struct({
  provider: e.Schema.String,
  resourceTypes: e.Schema.Array(SerializedResourceType),
});
export type ConnectorProviderSchema = typeof ConnectorProviderSchema.Type;

export const DiscoveredConnection = e.Schema.Struct({
  ref: e.Schema.String,
  connector: e.Schema.String,
  id: e.Schema.String,
  mount: e.Schema.String,
  connectionId: e.Schema.String,
  account: e.Schema.Struct({ id: e.Schema.String, name: e.Schema.String }),
  expiresAt: e.Schema.NullOr(e.Schema.Number),
  enabled: e.Schema.Array(RequestedResource),
});
export type DiscoveredConnection = typeof DiscoveredConnection.Type;

export const DiscoveredConnector = e.Schema.Struct({
  connector: e.Schema.String,
  mount: e.Schema.String,
  name: e.Schema.String,
  connect: e.Schema.NullOr(ConnectDeclaration),
  schemaAvailable: e.Schema.Boolean,
  providers: e.Schema.Array(ConnectorProviderSchema),
  offers: e.Schema.Array(ConnectorOffer),
  connections: e.Schema.Array(DiscoveredConnection),
});
export type DiscoveredConnector = typeof DiscoveredConnector.Type;

export const ProviderDefault = e.Schema.Struct({
  provider: e.Schema.String,
  ref: e.Schema.String,
  connector: e.Schema.String,
  id: e.Schema.String,
  mount: e.Schema.String,
  connectionId: e.Schema.String,
  source: e.Schema.Literals(["configured", "first-connected"]),
});
export type ProviderDefault = typeof ProviderDefault.Type;

export const DiscoveredBinding = e.Schema.Struct({
  scopeKind: e.Schema.Literals(["repository", "workflow"]),
  scopeId: e.Schema.String,
  provider: e.Schema.String,
  resource: e.Schema.optionalKey(e.Schema.String),
  ref: e.Schema.String,
  connectionId: e.Schema.String,
});
export type DiscoveredBinding = typeof DiscoveredBinding.Type;

export const DiscoveredCatalog = e.Schema.Struct({
  status: e.Schema.Literal("discovered"),
  organization: e.Schema.String,
  canManage: e.Schema.Boolean,
  connectors: e.Schema.Array(DiscoveredConnector),
  defaults: e.Schema.Record(e.Schema.String, ProviderDefault),
  bindings: e.Schema.Array(DiscoveredBinding),
});
export type DiscoveredCatalog = typeof DiscoveredCatalog.Type;

const RefusedValue = e.Schema.Struct({
  status: e.Schema.Literal("refused"),
  reason: e.Schema.String,
});

export const DiscoverResultValue = e.Schema.Union([DiscoveredCatalog, RefusedValue]);
export type DiscoverResult = typeof DiscoverResultValue.Type;

export const DeviceStepValue = e.Schema.Struct({
  kind: e.Schema.Literal("device-code"),
  verificationUrl: e.Schema.String,
  verificationUrlComplete: e.Schema.optionalKey(e.Schema.String),
  userCode: e.Schema.String,
  expiresAt: e.Schema.Number,
  pollAfterMs: e.Schema.Number,
});
export type DeviceStep = typeof DeviceStepValue.Type;

export const ConnectResultValue = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("installing"),
    connector: e.Schema.String,
    package: e.Schema.String,
    version: e.Schema.String,
    commit: e.Schema.String,
    repository: e.Schema.String,
    alreadyPending: e.Schema.Boolean,
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("waiting"),
    connector: e.Schema.String,
    mount: e.Schema.String,
    id: e.Schema.String,
    ref: e.Schema.String,
    requestId: e.Schema.String,
    step: DeviceStepValue,
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("connected"),
    connector: e.Schema.String,
    mount: e.Schema.String,
    id: e.Schema.String,
    ref: e.Schema.String,
    connectionId: e.Schema.String,
    account: e.Schema.Struct({ id: e.Schema.String, name: e.Schema.String }),
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("needsGitHost"),
    reason: e.Schema.String,
  }),
  RefusedValue,
]);
export type ConnectResult = typeof ConnectResultValue.Type;

export const DisconnectResultValue = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("disconnected"),
    connectionId: e.Schema.String,
    ref: e.Schema.optionalKey(e.Schema.String),
  }),
  RefusedValue,
]);
export type DisconnectResult = typeof DisconnectResultValue.Type;

export const ResolvedConnectionValue = e.Schema.Struct({
  ref: e.Schema.String,
  connector: e.Schema.String,
  id: e.Schema.String,
  mount: e.Schema.String,
  connectionId: e.Schema.String,
  source: e.Schema.Literals(["explicit", "binding", "default"]),
});
export type ResolvedConnection = typeof ResolvedConnectionValue.Type;

export const OnResultValue = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("answered"),
    connection: ResolvedConnectionValue,
    result: e.Schema.Unknown,
  }),
  e.Schema.Struct({
    status: e.Schema.Literal("refused"),
    reason: e.Schema.String,
    connection: e.Schema.optionalKey(ResolvedConnectionValue),
  }),
]);
export type OnResult = typeof OnResultValue.Type;

export const connectorsDiscover = makeFunctionReference<
  "query",
  Record<string, never>,
  DiscoverResult
>("connectors:discover");

export const connectorsConnect = makeFunctionReference<
  "action",
  {
    connector: string;
    id?: string;
    inputs?: Record<string, string>;
    requested?: Array<{ provider: string; resourceType: string }>;
    blob?: string;
    reach?: Array<string>;
  },
  ConnectResult
>("connectors:connect");

export const connectorsPollConnect = makeFunctionReference<
  "action",
  {
    connector: string;
    requestId: string;
    id?: string;
  },
  ConnectResult
>("connectors:pollConnect");

export const connectorsDisconnect = makeFunctionReference<
  "action",
  {
    connection?: string;
    connectionId?: string;
    forgetUnreadable?: boolean;
  },
  DisconnectResult
>("connectors:disconnect");

export const connectorsOn = makeFunctionReference<
  "action",
  {
    provider: string;
    resource: string;
    action: string;
    connector?: string;
    workflow?: string;
    args?: unknown;
  },
  OnResult
>("connectors:on");
