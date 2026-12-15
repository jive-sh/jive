import { expect, test } from "bun:test";
import type { FunctionReturnType } from "convex/server";
import * as e from "effect";
import { ConnectorGroups, type connectorGroups } from "@/modules/jive-server/organization-repository";
import { ConnectorMounts, installedConnectorMounts } from "./connector-list";

type Groups = FunctionReturnType<typeof connectorGroups>;
const github = {
  mount: "github", name: "GitHub", system: "github", connect: null, connectHosts: [], offers: [],
  resourceTypes: ["repository"],
  connections: [
    { connectionId: "github:a", accountName: "first", resources: null, enabled: [] },
    { connectionId: "github:b", accountName: "second", resources: null, enabled: [] },
  ],
};
const groups = {
  canConnect: false,
  categories: [
    { kind: "git-host", name: "Git host", connectors: [github, { ...github, mount: "gitHostGithub", connections: [] }] },
    { kind: "static-site-host", name: "Static site host", connectors: [{ ...github, resourceTypes: ["site"] }] },
    { kind: "compute", name: "Compute", connectors: [{
      mount: "computeDigitalOcean", system: "digitalocean", name: "DigitalOcean", resourceTypes: ["worker"],
      connect: null, connectHosts: [], offers: [], connections: [],
    }] },
  ],
} satisfies Groups;

test("a member sees each installed mount once across providers, even during migration or without a connection", () => {
  const mounts = installedConnectorMounts(e.Schema.decodeUnknownSync(ConnectorGroups)(groups));
  const expected = ["computeDigitalOcean", "gitHostGithub", "github"];
  expect(mounts).toEqual(e.Option.some(expected));
  const wire = e.Schema.fromJsonString(ConnectorMounts);
  expect(e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(expected))).toEqual(expected);
});

test("a deployment with no connector groups has an empty list", () => {
  expect(installedConnectorMounts({ canConnect: true, categories: [] })).toEqual(e.Option.some([]));
});

test.each([
  { name: "a blank name", mount: " " },
  { name: "a second line", mount: "github\nextra" },
  { name: "a terminal escape", mount: "\u001b[2J" },
  { name: "a directional override", mount: "host\u202esite" },
])("rejects the entire list for $name", ({ mount }) => {
  expect(installedConnectorMounts({
    canConnect: false, categories: [{ kind: "git-host", connectors: [github, { ...github, mount }] }],
  })).toEqual(e.Option.none());
});
