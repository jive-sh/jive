import { expect, test } from "bun:test";
import { preparationArtifacts, preparationSourceFiles } from "../.github/actions/prepare-dependency-lock/preparation-artifacts.js";

const baseOrgFiles = {
  "package.json": `${JSON.stringify({ name: "acme-org", dependencies: {} }, null, 2)}\n`,
  "src/convex/installed.ts": [
    'import type { InstalledConnector } from "jive-abstract-organization/app/connectors/inventory";',
    'export const connectors: ReadonlyArray<InstalledConnector> = [',
    '];',
    'export const workflowNames = [',
    '] as const;',
    '',
  ].join("\n"),
  "src/convex/convex.config.ts": [
    'import { defineApp } from "convex/server";',
    'export default {',
    '  components: {',
    '  },',
    '};',
    '',
  ].join("\n"),
  "src/convex/installedWorkflows.ts": [
    'import type { WorkflowDefinition } from "@jive-sh/workflow-platform";',
    'export const workflows: ReadonlyArray<WorkflowDefinition> = [',
    '];',
    '',
  ].join("\n"),
};

test("preparationSourceFiles returns the edited files for connectors and workflows", () => {
  expect(preparationSourceFiles("jive-connector-github")).toEqual([
    "package.json",
    "src/convex/installed.ts",
    "src/convex/convex.config.ts",
  ]);
  expect(preparationSourceFiles("jive-agentic-workflow-example")).toEqual([
    "package.json",
    "src/convex/installed.ts",
    "src/convex/installedWorkflows.ts",
  ]);
});

test.each([
  {
    name: "migrated jive-resource-provider-* connector",
    providerPackage: "jive-resource-provider-git-host",
    providerVersion: "0.1.0",
  },
  {
    name: "legacy jive-abstract-resource-provider-* connector during transition",
    providerPackage: "jive-abstract-resource-provider-git-host",
    providerVersion: "0.3.0",
  },
])("preparationArtifacts accepts a $name", ({ providerPackage, providerVersion }) => {
  const result = preparationArtifacts(baseOrgFiles, {
    name: "jive-connector-github",
    version: "0.12.0",
    dependencies: {
      "jive-abstract-connector": "0.11.0",
      [providerPackage]: providerVersion,
    },
    jive: {
      connector: {
        identity: "githubConnector",
        component: "github",
        environment: ["REQUIRE_ACCOUNT_ACTIVATION"],
      },
    },
    exports: undefined,
  });

  expect(JSON.parse(result.manifest).dependencies).toEqual({
    "jive-connector-github": "0.12.0",
  });
  expect(result.config["src/convex/installed.ts"]).toContain('import { githubConnector } from "jive-connector-github"');
  expect(result.config["src/convex/installed.ts"]).toContain('{ mount: "github", identity: githubConnector, requestedResources: true, modelGroups: false, movesFrom: [] }');
  expect(result.config["src/convex/convex.config.ts"]).toContain('import github from "jive-connector-github/convex.config.js"');
  expect(result.config["src/convex/convex.config.ts"]).toContain('github: { component: github, env: { REQUIRE_ACCOUNT_ACTIVATION: "true" } }');
});

test("preparationArtifacts rejects a connector without a resource provider dependency", () => {
  expect(() =>
    preparationArtifacts(baseOrgFiles, {
      name: "jive-connector-github",
      version: "0.12.0",
      dependencies: {
        "jive-abstract-connector": "0.11.0",
      },
      jive: {
        connector: {
          identity: "githubConnector",
          component: "github",
          environment: [],
        },
      },
      exports: undefined,
    }),
  ).toThrow("jive-resource-provider-<kind>");
});
