import { expect, test } from "bun:test";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import {
  ConnectorIndex, matchingIndex, type ConnectorChange, type ConnectorQuery, type IConnectorManagement,
} from "./connector-management";
import { connectorCommandsFor } from "./connector-management-commands";

const scope = { name: "acme", revision: "index-1" };
const repository = { provider: "git-host", resourceType: "repository" };
const organization = { provider: "git-host", resourceType: "organization" };
const site = { provider: "static-site-host", resourceType: "site" };
const github = { connector: "github", offers: [organization, repository, site] };
const install = { _tag: "Install", ...scope, available: [github] } as const;
const uninstall = { _tag: "Uninstall", ...scope, mounts: ["github", "gitHostGithub", "taskBoardJira"] } as const;
const observed = { account: "person-1", repository: "repository-1", owner: "owner-1", head: "head-1" };

// This fixture records requests only. It has no credentials, repository, grant writer or removal policy.
class Organization implements IConnectorManagement {
  readonly queries: ConnectorQuery[] = [];
  readonly requests: ConnectorChange[] = [];
  readonly accepted: ConnectorChange[] = [];
  signedIn = true;
  authorized = true;
  readonly current = { ...observed };
  revision = scope.revision;
  installations: ConnectorIndex = install;
  removals: ConnectorIndex = uninstall;

  *index(query: ConnectorQuery): ReturnType<IConnectorManagement["index"]> {
    this.queries.push(query);
    if (!this.signedIn || query.name !== scope.name) return yield* e.Effect.fail("refused" as const);
    return query._tag === "Install" ? this.installations : this.removals;
  }

  *change(request: ConnectorChange): ReturnType<IConnectorManagement["change"]> {
    this.requests.push(request);
    if (!this.signedIn || !this.authorized || !e.Equal.equals(this.current, observed) ||
        request.name !== scope.name || request.revision !== this.revision) {
      return yield* e.Effect.fail("refused" as const);
    }
    this.accepted.push(request);
    return "accepted";
  }
}

async function run(input: {
  readonly words: ReadonlyArray<string>;
  readonly name?: string;
  readonly complete?: boolean;
  readonly answer?: string;
  readonly duringPrompt?: (source: Organization) => void;
  readonly source?: Organization;
  readonly listOnly?: boolean;
}) {
  const source = input.source ?? new Organization();
  const maybeManagement = input.listOnly ? e.Option.none<IConnectorManagement>() : e.Option.some(source);
  const questions: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sink = (lines: string[]) => e.Sink.forEach((chunk: string | Uint8Array) =>
    e.Effect.sync(() => { lines.push(String(chunk)); }));
  const cli = Cli.make("connector-fixture", {
    org: Cli.choose({
      *choices() { return [scope.name]; },
      next: (name) => ({ connector: connectorCommandsFor({ name, maybeManagement }) }),
    }),
  });
  const args = [...(input.complete ? ["--compgen"] : []), "org", input.name ?? scope.name, "connector", ...input.words];
  const result = await e.Effect.runPromise(e.pipe(
    Cli.run(cli, { version: "0.0.0-test" }),
    e.Effect.provide(DaemonClientImpl.mockLayer({ *listConnectors() { return uninstall.mounts; } })),
    e.Effect.provide(TerminalPromptImpl.mockLayer({
      *ask(question) {
        questions.push(question);
        input.duringPrompt?.(source);
        if (input.answer === undefined) return yield* new NoTerminalToAsk();
        return input.answer;
      },
    })),
    e.Effect.provide(e.Stdio.layerTest({
      args: e.Effect.succeed(args), stdout: () => sink(stdout), stderr: () => sink(stderr),
    })),
    e.Effect.result,
  ));
  return { result, source, questions, stdout: stdout.join(""), stderr: stderr.join("") };
}

test("the installed tree remains list-only without injected management", async () => {
  const choices = await run({ words: [""], complete: true, listOnly: true });
  expect(choices.stdout.split("\t")[0]).toBe("list");
  expect(choices.stdout.trim().split("\n")).toHaveLength(1);
  for (const verb of ["install", "uninstall"]) {
    const { result, source } = await run({ words: [verb, "github"], listOnly: true });
    expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "CliError", exitCode: 2 })));
    expect(source.queries).toEqual([]);
  }
  for (const listOnly of [true, false]) {
    const listed = await run({ words: ["list"], listOnly });
    expect(listed.stdout).toBe("github\ngitHostGithub\ntaskBoardJira\n");
    expect(listed.source.queries).toEqual([]);
  }
});

test("install starts unchecked and sends only selected resource pairs in offer order", async () => {
  const { result, questions, source } = await run({ words: ["install", "github"], answer: "3  1" });
  expect(result).toEqual(e.Result.succeed(undefined));
  expect(questions).toEqual([[
    "Choose the resource types github may manage for acme.",
    "  [ ] 1. git-host / organization",
    "  [ ] 2. git-host / repository",
    "  [ ] 3. static-site-host / site",
    "This selection grants no access. Enter numbers separated by spaces, or press Enter to cancel.",
  ].join("\n")]);
  expect(source.queries).toEqual([{ _tag: "Install", name: scope.name }]);
  expect(source.accepted).toEqual([{ _tag: "Install", ...scope, package: "jive-connector-github", requested: [organization, site] }]);
});

test("uninstall selects the exact mount, with no resource, account or deletion options", async () => {
  const { result, questions, source } = await run({ words: ["uninstall", "gitHostGithub"] });
  expect(result).toEqual(e.Result.succeed(undefined));
  expect(questions).toEqual([]);
  expect(source.accepted).toEqual([{ _tag: "Uninstall", ...scope, mount: "gitHostGithub" }]);
});

test.each([
  { words: ["install", ""], expected: "github\n" },
  { words: ["uninstall", "git"], expected: "github\ngitHostGithub\n" },
  { words: ["uninstall", "taskBoardJira", ""], expected: "" },
])("Tab uses only the organization's index for $words", async ({ words, expected }) => {
  const { source, stdout, questions } = await run({ words, complete: true });
  expect(stdout).toBe(expected);
  expect(questions).toEqual([]);
  expect(source.requests).toEqual([]);
});

test.each([
  { words: ["install"] }, { words: ["install", ""] }, { words: ["install", "--", "github"] },
  { words: ["install", "github", "--grant", "read"] }, { words: ["install", "github", "--"] },
  { words: ["install", "jive-connector-github"] }, { words: ["install", "github@latest"] },
  { words: ["install", "@other/github"] }, { words: ["install", "git--hub"] },
  { words: ["install", "x".repeat(215 - "jive-connector-".length)] },
  { words: ["uninstall"] }, { words: ["uninstall", "github", "jira"] },
  { words: ["uninstall", "github", "--force"] }, { words: ["uninstall", "github:a"] },
  { words: ["uninstall", "../github"] }, { words: ["uninstall", "git\nhub"] },
  { words: ["install", "github"], name: " " }, { words: ["uninstall", "github"], name: "acme\u202e" },
])("invalid syntax stops before discovery for $words", async (input) => {
  const { result, source, questions } = await run(input);
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "UsageError" })));
  expect(source.queries).toEqual([]);
  expect(source.requests).toEqual([]);
  expect(questions).toEqual([]);
});

test.each([
  { label: "no terminal" }, { label: "cancel", answer: "" }, { label: "spaces", answer: "  " },
  { label: "duplicate", answer: "1 1" }, { label: "unknown", answer: "1 4" },
  { label: "zero", answer: "0" }, { label: "expression", answer: "1e0" },
  { label: "partial number", answer: "1,2" }, { label: "all", answer: "*" },
])("no install request for $label", async (input) => {
  const { result, source } = await run({ ...input, words: ["install", "github"] });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(source.requests).toEqual([]);
});

test.each([
  { words: ["install", "github"], name: "other" }, { words: ["uninstall", "github"], name: "other" },
  { words: ["install", "other"] }, { words: ["uninstall", "jira"] },
])("an unlisted typed target cannot authorize $words", async (input) => {
  const { result, questions, source } = await run({ ...input, answer: "1" });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(questions).toEqual([]);
  expect(source.requests).toEqual([]);
});

test("completion cannot authorize a later change after sign-out", async () => {
  const source = new Organization();
  expect((await run({ words: ["install", ""], complete: true, source })).stdout).toBe("github\n");
  source.signedIn = false;
  const denied = await run({ words: ["install", "github"], answer: "1", source });
  expect(e.Result.isFailure(denied.result)).toBe(true);
  expect(source.queries).toHaveLength(2);
  expect(denied.questions).toEqual([]);
  expect(source.requests).toEqual([]);
  expect((await run({ words: ["install", ""], complete: true, source })).stdout).toBe("");
});

test.each([
  { label: "sign-out", duringPrompt(source: Organization) { source.signedIn = false; } },
  { label: "lost permission", duringPrompt(source: Organization) { source.authorized = false; } },
  { label: "account replacement", duringPrompt(source: Organization) { source.current.account = "person-2"; } },
  { label: "repository replacement", duringPrompt(source: Organization) { source.current.repository = "repository-2"; } },
  { label: "repository transfer", duringPrompt(source: Organization) { source.current.owner = "owner-2"; } },
  { label: "branch movement", duringPrompt(source: Organization) { source.current.head = "head-2"; } },
  { label: "a changed index", duringPrompt(source: Organization) { source.revision = "index-2"; } },
])("the authority refuses the original selection after $label without fallback", async ({ duringPrompt }) => {
  const { result, source, stdout } = await run({ words: ["install", "github"], answer: "2", duringPrompt });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(stdout).toBe("");
  expect(source.requests).toEqual([{ _tag: "Install", ...scope, package: "jive-connector-github", requested: [repository] }]);
  expect(source.accepted).toEqual([]);
});

test("a removal refusal is final, even with another mount for the same system", async () => {
  const source = new Organization();
  source.authorized = false;
  const { result } = await run({ words: ["uninstall", "github"], source });
  expect(e.Result.isFailure(result)).toBe(true);
  expect(source.requests).toEqual([{ _tag: "Uninstall", ...scope, mount: "github" }]);
  expect(source.accepted).toEqual([]);
});

test("strict index decoding rejects foreign, malformed and ambiguous offers before completion or prompting", async () => {
  const query = { _tag: "Install", name: scope.name } as const;
  const wire = e.Schema.fromJsonString(ConnectorIndex);
  for (const index of [install, uninstall]) {
    expect(e.Schema.decodeUnknownSync(wire)(e.Schema.encodeSync(wire)(index))).toEqual(index);
  }
  for (const reply of [null, {}, { ...install, revision: "" }, { ...install, available: null }]) {
    expect(matchingIndex({ query, reply })).toEqual(e.Option.none());
  }
  const sensitive = "fixture-private-value";
  const extra = { ...install, credential: sensitive };
  const checked = { ...site, checked: true };
  const source = new Organization();
  for (const index of [
    uninstall, extra, { ...install, name: "another" }, { ...install, available: [github, github] },
    { ...install, available: [{ ...github, offers: [] }] },
    { ...install, available: [{ ...github, offers: [checked] }] },
    { ...install, available: [{ ...github, offers: [site, { ...site }] }] },
    { ...install, available: [{ ...github, offers: [{ ...site, provider: "bad\n" + sensitive }] }] },
    { ...install, available: [github, { ...github, connector: "bad\t" + sensitive }] },
  ]) {
    source.installations = index;
    const completion = await run({ words: ["install", ""], complete: true, source });
    expect(completion.stdout).toBe("");
    const { result, stdout, stderr, questions } = await run({ words: ["install", "github"], answer: "1", source });
    expect(e.Result.isFailure(result)).toBe(true);
    expect(questions).toEqual([]);
    expect(JSON.stringify({ result, stdout, stderr, questions })).not.toContain(sensitive);
  }
  expect(source.requests).toEqual([]);
});

test("duplicate or unsafe removal names invalidate the whole index", async () => {
  const source = new Organization();
  for (const mounts of [["github", "github"], ["github", "bad\u001b[2J"]]) {
    source.removals = { ...uninstall, mounts };
    expect((await run({ words: ["uninstall", ""], complete: true, source })).stdout).toBe("");
    expect(e.Result.isFailure((await run({ words: ["uninstall", "github"], source })).result)).toBe(true);
  }
  expect(source.requests).toEqual([]);
});
