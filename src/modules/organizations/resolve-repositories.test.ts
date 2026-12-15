import { expect, test } from "bun:test";
import * as e from "effect";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { repositoryChoices, resolveRepositoryOrganizations, type RepositoryConnection } from "./resolve-repositories";

const api = { owner: "team", name: "api" };
const docs = { owner: "team", name: "docs" };
const site = { owner: "team", name: "site" };
const memberships = [
  { name: "Studio", codeRepositories: [api, docs, docs] },
  { name: "Acme", codeRepositories: [api, docs, site] },
  { name: "Acme", codeRepositories: [{ owner: "Team", name: "SITE" }] },
  { name: "Zulu", codeRepositories: [docs] },
];
const gitIdentity = { name: "Pat", email: "pat@example.org" };
const connection = (organization: string, repository: typeof site): RepositoryConnection =>
  ({
    organization, repository, immutableId: repository.name.toLowerCase() === "api" ? "202" : repository.name.toLowerCase() === "docs" ? "203" : "201",
    ownerImmutableId: "15", label: "github:pat", connectionId: "github:pat", gitIdentity,
  });
const inventory = {
  owners: memberships,
  connections: memberships.flatMap(({ name, codeRepositories }) => codeRepositories.map(repo => connection(name, repo))),
};

test("duplicate connections and checkouts count once, with a different set of choices on each row", async () => {
  const questions: Array<string> = [];
  const selected = await e.Effect.runPromise(resolveRepositoryOrganizations({
    rows: e.Result.getOrThrow(repositoryChoices([site, api, { owner: "TEAM", name: "API" }, docs], inventory)),
    prompt: { *ask(question) { questions.push(question); return "2  3"; } },
  }));
  expect(questions).toHaveLength(1);
  expect(questions[0]!.split("\n").filter((line) => line.startsWith("  "))).toEqual([
    "  team/api    1. Acme / github:pat (Pat <pat@example.org>)    2. Studio / github:pat (Pat <pat@example.org>)",
    "  team/docs    1. Acme / github:pat (Pat <pat@example.org>)    2. Studio / github:pat (Pat <pat@example.org>)    3. Zulu / github:pat (Pat <pat@example.org>)",
  ]);
  expect(selected.size).toBe(3);
  expect(selected.get("team/site")).toEqual(connection("Acme", site));
  expect(selected.get("team/api")).toEqual(connection("Studio", api));
  expect(selected.get("team/docs")).toEqual(connection("Zulu", docs));
});

test("two connections to one owner remain separate and a repository with no match is skipped", async () => {
  const first = connection("Acme", site);
  const second = { ...first, label: "sam", connectionId: "github:sam", gitIdentity: { name: "Sam", email: "sam@example.org" } };
  const questions: string[] = [];
  const selected = await e.Effect.runPromise(resolveRepositoryOrganizations({
    rows: e.Result.getOrThrow(repositoryChoices([site, docs], {
      owners: [{ name: "Acme", codeRepositories: [site] }],
      connections: [second, first, first],
    })),
    prompt: { *ask(question) { questions.push(question); return "2"; } },
  }));
  expect(questions).toHaveLength(1);
  expect(questions[0]).toContain("Acme / github:pat (Pat <pat@example.org>)    2. Acme / sam [github:sam] (Sam <sam@example.org>)");
  expect(questions[0]).not.toContain("Studio");
  expect([...selected.values()]).toEqual([second]);
});

test("a confirmed empty row never prompts or inherits another repository's connection", async () => {
  const only = connection("Acme", api);
  const selected = await e.Effect.runPromise(resolveRepositoryOrganizations({
    rows: e.Result.getOrThrow(repositoryChoices([site, api], { owners: memberships, connections: [only] })),
    prompt: { *ask() { throw new Error("Unexpected prompt"); } },
  }));
  expect([...selected.keys()]).toEqual(["team/api"]);
  expect(selected.get("team/api")).toEqual(only);
});

test("a daemon observation survives the choice for recheck without appearing in the prompt", async () => {
  const first = { ...connection("Acme", api), observationId: "a".repeat(64) };
  const second = { ...connection("Studio", api), observationId: "b".repeat(64) };
  const questions: string[] = [];
  const selected = await e.Effect.runPromise(resolveRepositoryOrganizations({
    rows: e.Result.getOrThrow(repositoryChoices([api], { owners: memberships, connections: [first, second, second] })),
    prompt: { *ask(question) { questions.push(question); return "2"; } },
  }));
  expect(questions).toHaveLength(1);
  expect(questions[0]).not.toContain(first.observationId);
  expect(questions[0]).not.toContain(second.observationId);
  expect(selected.get("team/api")).toEqual(second);
});

test.each([
  { reason: "unrelated connection", connections: [connection("Studio", site)] },
  { reason: "an unowned alternative", connections: [connection("Acme", site), connection("Studio", site)] },
  { reason: "an unexpected repository without an owner", connections: [
    connection("Acme", site), connection("Acme", { owner: "team", name: "unexpected" }),
  ] },
  { reason: "an invalid observation", connections: [{ ...connection("Acme", site), observationId: "not-an-observation" }] },
  { reason: "different observations of one choice", connections: [
    { ...connection("Acme", site), observationId: "a".repeat(64) }, { ...connection("Acme", site), observationId: "b".repeat(64) },
  ] },
  { reason: "the same observation on different choices", connections: [
    { ...connection("Acme", api), observationId: "a".repeat(64) }, { ...connection("Studio", api), observationId: "a".repeat(64) },
  ] },
  { reason: "conflicting repository IDs", connections: [
    connection("Acme", site), { ...connection("Acme", site), immutableId: "304", connectionId: "github:sam" },
  ] },
  { reason: "the same repository ID under another name", connections: [
    connection("Acme", site), { ...connection("Acme", docs), immutableId: "201" },
  ] },
  { reason: "the same GitHub owner with two IDs", connections: [
    connection("Acme", site), { ...connection("Acme", docs), ownerImmutableId: "16" },
  ] },
  { reason: "different labels for one account across repositories", connections: [
    connection("Acme", site), { ...connection("Acme", docs), label: "another" },
  ] },
  { reason: "conflicting identities for one connection", connections: [
    connection("Acme", site), { ...connection("Acme", site), gitIdentity: { ...gitIdentity, email: "other@example.org" } },
  ] },
  { reason: "missing email", connections: [{ ...connection("Acme", site), gitIdentity: { ...gitIdentity, email: "" } }] },
  { reason: "invalid email", connections: [{ ...connection("Acme", site), gitIdentity: { ...gitIdentity, email: "name@" } }] },
  { reason: "control character", connections: [{ ...connection("Acme", site), connectionId: "github:\npat" }] },
])("rejects the batch before prompting for $reason", ({ connections }) => {
  const result = repositoryChoices([api, docs, site], { owners: memberships, connections });
  expect(result).toEqual(e.Result.fail(expect.objectContaining({ _tag: "BadPreconditionsError" })));
});

test.each([
  { reason: "cancelled", answer: "" },
  { reason: "missing row", answer: "1" },
  { reason: "extra row", answer: "1 1 2" },
  { reason: "choice out of range on the first row", answer: "3 1" },
  { reason: "choice out of range on the last row", answer: "1 0" },
  { reason: "fraction", answer: "1 1.2" },
  { reason: "no terminal" },
])("a batch with $reason fails once without returning a partial selection", async (input) => {
  let asked = 0;
  const selection = await e.Effect.runPromise(e.Effect.result(resolveRepositoryOrganizations({
    rows: e.Result.getOrThrow(repositoryChoices([site, api, docs], inventory)),
    prompt: { *ask() {
      asked++;
      if (input.answer === undefined) return yield* new NoTerminalToAsk();
      return input.answer;
    } },
  })));
  expect(asked).toBe(1);
  expect(selection).toEqual(e.Result.fail(expect.objectContaining({ _tag: "BadPreconditionsError" })));
});
