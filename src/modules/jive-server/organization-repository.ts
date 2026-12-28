import { makeFunctionReference, type ApiFromModules, type FunctionArgs, type FunctionReturnType } from "convex/server";
import type { api } from "@jive-sh/server-client";
import type { requiredRepositoryFunctions } from "jive-abstract-organization/app/connectors/required-repositories.js";
import type { signInFunctions } from "jive-abstract-organization/app/connectors/sign-in.js";
import * as e from "effect";
import { CreatedOrganizationValue } from "./contract";

export const OrganizationServers = e.Schema.Array(
  e.Schema.Struct({
    name: e.Schema.String,
    convexServer: e.Schema.OptionFromOptionalKey(CreatedOrganizationValue.fields.convexServer),
  }),
);
export const OrganizationAccess = e.Schema.Struct({ token: e.Schema.NonEmptyString, expiresAt: e.Schema.Finite });
export const OrganizationRole = e.Schema.Struct({ role: e.Schema.Literals(["owner", "member"]) });

export const RequiredResources = e.Schema.Array(
  e.Schema.Struct({
    name: e.Schema.String,
    provider: e.Schema.String,
    type: e.Schema.String,
    label: e.Schema.String,
    chosen: e.Schema.Boolean,
  }),
);
export type RequiredResource = FunctionReturnType<typeof api.organizations.requiredResources>[number];

const Refusal = e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String });
export const ChosenResource = e.Schema.Union([
  e.Schema.Struct({ status: e.Schema.Literal("recorded"), repository: e.Schema.Struct({ owner: e.Schema.String, name: e.Schema.String }) }),
  Refusal,
]);

// These two functions live on each organization's deployment. Like the app, read its connector resource types, enabled
// resources and opaque instance IDs there. Only the core server accepts a session token or records a verified choice.
const Grant = e.Schema.Struct({ provider: e.Schema.String, resourceType: e.Schema.String });
export const ConnectorGroups = e.Schema.Struct({
  canConnect: e.Schema.Boolean,
  categories: e.Schema.Array(
    e.Schema.Struct({
      kind: e.Schema.String,
      connectors: e.Schema.Array(
        e.Schema.Struct({
          mount: e.Schema.NonEmptyString,
          connectHosts: e.Schema.Array(e.Schema.String),
          connect: e.Schema.OptionFromNullOr(e.Schema.Struct({ steps: e.Schema.Array(e.Schema.Struct({ kind: e.Schema.String })) })),
          resourceTypes: e.Schema.OptionFromOptionalKey(e.Schema.Array(e.Schema.String)),
          connections: e.Schema.Array(
            e.Schema.Struct({
              connectionId: e.Schema.NonEmptyString,
              enabled: e.Schema.OptionFromOptionalKey(e.Schema.Array(Grant)),
              // Earlier organization deployments reported enabled types in resources.
              resources: e.Schema.OptionFromOptionalNullOr(e.Schema.Array(e.Schema.Union([Grant, e.Schema.Struct({ type: e.Schema.String })]))),
            }),
          ),
        }),
      ),
    }),
  ),
});
export const RepositoryChoices = e.Schema.Union([
  e.Schema.Struct({
    status: e.Schema.Literal("listed"),
    repositories: e.Schema.Array(
      e.Schema.Struct({
        id: e.Schema.NonEmptyString,
        name: e.Schema.NonEmptyString,
        defaultBranch: e.Schema.String,
      }),
    ),
  }),
  Refusal,
]);

type OrganizationConnectors = ApiFromModules<{
  connectors: Pick<ReturnType<typeof signInFunctions>, "groups"> & Pick<ReturnType<typeof requiredRepositoryFunctions>, "repositoryChoices">;
}>["connectors"];

/** The organization template exports these functions on its own deployment, outside the core server's generated api. */
function connectorFunction<Name extends keyof OrganizationConnectors>(name: Name) {
  type F = OrganizationConnectors[Name];
  return makeFunctionReference<F["_type"], FunctionArgs<F>, FunctionReturnType<F>>(`connectors:${name}`);
}
export const connectorGroups = connectorFunction("groups");
export const repositoryChoices = connectorFunction("repositoryChoices");

// Convex authenticates a bearer before looking up the function. A redacted NoAuthProvider can also mean
// a configured provider rejected the token. Only a separate, exact missing-function reply proves absence.
const NoMatchingProvider = e.Schema.Struct({
  code: e.Schema.Literal("NoAuthProvider"),
  message: e.Schema.Literals([
    "No auth provider found matching the given token",
    "No auth provider found matching the given token (no providers configured). Check convex/auth.config.ts.",
  ]),
});
const decodeNoMatchingProvider = e.Schema.decodeUnknownOption(NoMatchingProvider, { onExcessProperty: "error" });
export const mayCheckMissingGroups = ({ status, body }: { status: number; body: unknown }): boolean =>
  status === 401 && e.Option.isSome(decodeNoMatchingProvider(body));

const missingGroups = "Could not find public function for 'connectors:groups'.";
const missingPath = e.Schema.decodeUnknownOption(
  e.Schema.Struct({
    code: e.Schema.Literal("FunctionPathNotFound"),
    message: e.Schema.Literal(missingGroups),
  }),
  { onExcessProperty: "error" },
);
const missingQuery = e.Schema.decodeUnknownOption(
  e.Schema.Struct({
    status: e.Schema.Literal("error"),
    errorMessage: e.Schema.String.check(
      e.Schema.isPattern(/^\[Request ID: [0-9a-f]{16}\] Server Error\nCould not find public function for 'connectors:groups'\.\n$/),
    ),
  }),
  { onExcessProperty: "error" },
);
export const groupsFunctionMissing = ({ status, body }: { status: number; body: unknown }): boolean =>
  (status === 404 && e.Option.isSome(missingPath(body))) || (status === 200 && e.Option.isSome(missingQuery(body)));

/** The app lists a connector for this requirement only if it provides the type and supports the app's sign-in. */
export function eligibleConnections({
  groups,
  resource,
}: {
  readonly groups: typeof ConnectorGroups.Type;
  readonly resource: RequiredResource;
}): ReadonlySet<string> {
  const connections = new Set<string>();
  const provides = (grant: typeof Grant.Type) => grant.provider === resource.provider && grant.resourceType === resource.type;
  for (const category of groups.categories) {
    if (category.kind !== resource.provider) continue;
    for (const connector of category.connectors) {
      const startsWithDeviceCode = e.Option.exists(connector.connect, ({ steps }) =>
        e.Option.exists(e.Array.head(steps), ({ kind }) => kind === "device-code"),
      );
      const providesType = e.Option.exists(connector.resourceTypes, (types) => types.includes(resource.type));
      if (!connector.connectHosts.includes("app") || !startsWithDeviceCode || !providesType) continue;
      const prefix = `${connector.mount}:`;
      for (const account of connector.connections) {
        const maybeEnabled = e.Option.orElse(account.enabled, () =>
          e.Option.map(account.resources, (resources) => resources.filter((entry) => "provider" in entry)),
        );
        const enabled = e.Option.exists(maybeEnabled, (grants) => grants.some(provides));
        if (enabled && account.connectionId.startsWith(prefix) && account.connectionId.length > prefix.length) {
          connections.add(account.connectionId);
        }
      }
    }
  }
  return connections;
}
