import { makeFunctionReference } from "convex/server";
import * as e from "effect";
import { OnActionArgsSchema, type ConnectorActionCall } from "jive-abstract-organization/app/connectors/on-client.js";

export {
  connectorsOn,
  OnResultSchema as OnResultValue,
  ResolvedConnectionSchema as ResolvedConnectionValue,
  type DecodedOnResult as OnResult,
  type ResolvedConnection,
} from "jive-abstract-organization/app/connectors/on-client.js";

export const RequestedResource = e.Schema.Struct({
  provider: e.Schema.String,
  resourceType: e.Schema.String,
});
export type RequestedResource = typeof RequestedResource.Type;

export const ConnectInputField = e.Schema.Struct({
  name: e.Schema.String,
  input: e.Schema.Union([
    e.Schema.Struct({ _tag: e.Schema.Literal("FreeText") }),
    e.Schema.Struct({
      _tag: e.Schema.Literal("Choice"),
      options: e.Schema.Array(e.Schema.String),
    }),
  ]),
  label: e.Schema.optionalKey(e.Schema.String),
  description: e.Schema.optionalKey(e.Schema.String),
  optional: e.Schema.optionalKey(e.Schema.Boolean),
  secret: e.Schema.optionalKey(e.Schema.Boolean),
  file: e.Schema.optionalKey(e.Schema.Boolean),
  multiline: e.Schema.optionalKey(e.Schema.Boolean),
});
export type ConnectInputField = typeof ConnectInputField.Type;

export const ConnectDeclaration = e.Schema.Struct({
  instructions: e.Schema.optionalKey(e.Schema.String),
  inputs: e.Schema.Array(ConnectInputField),
  steps: e.Schema.Array(
    e.Schema.Struct({
      kind: e.Schema.Literals(["device-code", "oauth-pkce", "done"]),
    }),
  ),
});
export type ConnectDeclaration = typeof ConnectDeclaration.Type;

export const ConnectOption = e.Schema.Struct({
  id: e.Schema.String,
  label: e.Schema.String,
  description: e.Schema.String,
  instructions: e.Schema.optionalKey(e.Schema.String),
  inputs: e.Schema.Array(ConnectInputField),
  steps: e.Schema.Array(
    e.Schema.Struct({
      kind: e.Schema.Literals(["device-code", "oauth-pkce", "done"]),
    }),
  ),
});
export type ConnectOption = typeof ConnectOption.Type;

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
  authorizeAt: e.Schema.OptionFromOptionalKey(e.Schema.Literal("createdIn")),
  idArguments: e.Schema.Array(SerializedIdArgument),
  args: e.Schema.Record(e.Schema.String, SerializedObjectField),
  returns: e.Schema.Unknown,
});
export type SerializedOperation = typeof SerializedOperation.Type;

const CliName = e.Schema.String.check(e.Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]+)*$/));

const ResourceCliNames = e.Schema.Struct({
  name: CliName,
  actions: e.Schema.Record(e.Schema.String, e.Schema.Struct({ name: CliName, args: e.Schema.Record(e.Schema.String, CliName) })),
});

// Retain the provider's deployment contract in discovery and the completion cache.
// Only the organization deployment can invoke this hook.
const DeploySetup = e.Schema.Struct({
  requires: e.Schema.String,
  authorizeAt: e.Schema.optionalKey(e.Schema.Literal("createdIn")),
  resourceArguments: e.Schema.Array(
    e.Schema.Struct({
      argument: e.Schema.String,
      provider: e.Schema.String,
      resourceType: e.Schema.String,
      optional: e.Schema.Boolean,
    }),
  ),
  args: e.Schema.Record(e.Schema.String, SerializedObjectField),
  returns: e.Schema.Unknown,
});

export const SerializedResourceType = e.Schema.Struct({
  name: e.Schema.String,
  cli: e.Schema.optionalKey(ResourceCliNames),
  setup: e.Schema.optionalKey(DeploySetup),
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
  idParts: e.Schema.OptionFromOptionalKey(e.Schema.Array(e.Schema.String)),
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
  expiresAt: e.Schema.OptionFromNullOr(e.Schema.Number),
  enabled: e.Schema.Array(RequestedResource),
  enabledRestricted: e.Schema.optionalKey(e.Schema.Boolean),
}).check(e.Schema.makeFilter((entry) => entry.enabled.length === 0 || !e.Option.contains(e.Option.fromUndefinedOr(entry.enabledRestricted), false)));
export type DiscoveredConnection = typeof DiscoveredConnection.Type;

export const DiscoveredConnector = e.Schema.Struct({
  connector: e.Schema.String,
  mount: e.Schema.String,
  name: e.Schema.String,
  connect: e.Schema.OptionFromNullOr(ConnectDeclaration),
  connectOptions: e.Schema.OptionFromOptionalKey(e.Schema.Array(ConnectOption)),
  schemaAvailable: e.Schema.Boolean,
  providers: e.Schema.Array(ConnectorProviderSchema),
  connections: e.Schema.Array(DiscoveredConnection),
});
export type DiscoveredConnector = typeof DiscoveredConnector.Type;

/**
 * Effective connection options for a discovered connector, supporting both `0.83.0+` servers (`connectOptions`) and
 * older organization servers that only return single-option `connect`.
 */
export function discoveredConnectOptionsOf(connector: DiscoveredConnector): ReadonlyArray<ConnectOption> {
  if (e.Option.isSome(connector.connectOptions)) {
    return connector.connectOptions.value;
  }
  return e.Option.match(connector.connect, {
    onNone: () => [],
    onSome: (declaration) => [
      {
        id: "default",
        label: "Default",
        description: "Connect with the default sign-in method.",
        ...e.Record.getSomes({ instructions: e.Option.fromUndefinedOr(declaration.instructions) }),
        inputs: declaration.inputs,
        steps: declaration.steps,
      },
    ],
  });
}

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
  resource: e.Schema.OptionFromOptionalKey(e.Schema.String),
  ref: e.Schema.String,
  connectionId: e.Schema.String,
  unavailable: e.Schema.optionalKey(e.Schema.Literal(true)),
});
export type DiscoveredBinding = typeof DiscoveredBinding.Type;

const DeclaredResource = e.Schema.Struct({
  ...RequestedResource.fields,
  connectorMount: e.Schema.NonEmptyString,
  id: e.Schema.NonEmptyString,
  immutableId: e.Schema.OptionFromOptionalKey(e.Schema.String),
  name: e.Schema.OptionFromOptionalKey(e.Schema.String),
});

export const DiscoveredCatalog = e.Schema.Struct({
  status: e.Schema.Literal("discovered"),
  organization: e.Schema.String,
  canManage: e.Schema.Boolean,
  connectors: e.Schema.Array(DiscoveredConnector),
  defaults: e.Schema.Record(e.Schema.String, ProviderDefault),
  bindings: e.Schema.Array(DiscoveredBinding),
  declaredResources: e.Schema.optionalKey(e.Schema.Array(DeclaredResource)),
});
export type DiscoveredCatalog = typeof DiscoveredCatalog.Type;

const RefusedValue = e.Schema.Struct({
  status: e.Schema.Literal("refused"),
  reason: e.Schema.String,
});

export const DiscoverResultValue = e.Schema.Union([DiscoveredCatalog, RefusedValue]);
export type DiscoverResult = typeof DiscoverResultValue.Type;

/** Only this lookup requires declarations. Older catalogs still support ordinary connector discovery. */
export const DeclaredResourcesResultValue = e.Schema.Union([
  e.Schema.Struct({
    status: DiscoveredCatalog.fields.status,
    organization: DiscoveredCatalog.fields.organization,
    declaredResources: e.Schema.Array(DeclaredResource),
  }),
  RefusedValue,
]);

export const isGitHubOwnerLogin = e.Schema.is(e.Schema.String.check(e.Schema.isMaxLength(39), e.Schema.isPattern(/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/)));

export const DeviceStepValue = e.Schema.Struct({
  kind: e.Schema.Literal("device-code"),
  verificationUrl: e.Schema.String,
  verificationUrlComplete: e.Schema.OptionFromOptionalKey(e.Schema.String),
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
    ref: e.Schema.OptionFromOptionalKey(e.Schema.String),
  }),
  RefusedValue,
]);
export type DisconnectResult = typeof DisconnectResultValue.Type;

export const connectorsDiscover = makeFunctionReference<"query", { readonly sessionToken: string }, DiscoverResult>("connectors:discover");

const ConnectArguments = e.Schema.Struct({
  connector: e.Schema.String,
  id: e.Schema.OptionFromOptionalKey(e.Schema.String),
  method: e.Schema.OptionFromOptionalKey(e.Schema.String),
  inputs: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
  requested: e.Schema.OptionFromOptionalKey(e.Schema.Array(RequestedResource)),
  blob: e.Schema.OptionFromOptionalKey(e.Schema.String),
  reach: e.Schema.OptionFromOptionalKey(e.Schema.Array(e.Schema.String)),
});
const encodeConnectArguments = e.Schema.encodeSync(ConnectArguments);

export const connectorsConnect = makeFunctionReference<"action", typeof ConnectArguments.Encoded & { readonly sessionToken: string }, ConnectResult>(
  "connectors:connect",
);

/** What connecting an account takes, besides who asks it of which organization. */
export interface ConnectRequest {
  readonly connector: string;
  readonly maybeId: e.Option.Option<string>;
  readonly maybeMethod: e.Option.Option<string>;
  readonly inputs: Readonly<Record<string, string>>;
  readonly requested: ReadonlyArray<RequestedResource>;
  /** A credential to connect with at once. Never logged. */
  readonly maybeBlob: e.Option.Option<string>;
  readonly reach: ReadonlyArray<string>;
}

/** `connectors:connect`'s arguments: what the request leaves empty is left out. */
export const connectArguments = ({ connector, maybeId, maybeMethod, inputs, requested, maybeBlob, reach }: ConnectRequest) =>
  encodeConnectArguments({
    connector,
    id: maybeId,
    method: maybeMethod,
    inputs: e.Option.liftPredicate(inputs, (given) => Object.keys(given).length > 0),
    requested: e.Option.liftPredicate(requested, (given) => given.length > 0),
    blob: maybeBlob,
    reach: e.Option.liftPredicate(reach, (given) => given.length > 0),
  });

export const connectorsPollConnect = makeFunctionReference<
  "action",
  {
    readonly connector: string;
    readonly requestId: string;
    readonly id: string;
    readonly sessionToken: string;
  },
  ConnectResult
>("connectors:pollConnect");

const DisconnectArguments = e.Schema.Struct({
  connection: e.Schema.String,
  forgetUnreadable: e.Schema.OptionFromOptionalKey(e.Schema.Literal(true)),
});
const encodeDisconnectArguments = e.Schema.encodeSync(DisconnectArguments);

export const connectorsDisconnect = makeFunctionReference<"action", typeof DisconnectArguments.Encoded & { readonly sessionToken: string }, DisconnectResult>(
  "connectors:disconnect",
);

/** `connectors:disconnect`'s arguments, which name `forgetUnreadable` only when it is asked for. */
export const disconnectArguments = ({ connection, forgetUnreadable }: { readonly connection: string; readonly forgetUnreadable: boolean }) =>
  encodeDisconnectArguments({
    connection,
    forgetUnreadable: forgetUnreadable ? e.Option.some(true) : e.Option.none(),
  });

/** CLI callers always supply an action payload. The transport owns authentication. */
export type OnRequest = Pick<ConnectorActionCall, "provider" | "resource" | "action" | "maybeConnector"> & {
  readonly args: unknown;
};

const encodeOnArguments = e.Schema.encodeSync(
  e.Schema.Struct(e.Struct.pick(OnActionArgsSchema.fields, ["provider", "resource", "action", "connector", "workflow", "args"])),
);

/** Both transports send only action inputs. CI jobs omit the workflow and use repository bindings. */
export const onArguments = ({ provider, resource, action, args, maybeConnector, maybeWorkflow }: OnRequest & Pick<ConnectorActionCall, "maybeWorkflow">) =>
  encodeOnArguments({
    provider,
    resource,
    action,
    args: e.Option.some(args),
    connector: maybeConnector,
    workflow: maybeWorkflow,
  });
