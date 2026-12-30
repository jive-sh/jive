import { makeFunctionReference } from "convex/server";
import * as e from "effect";

// A package can be published by anyone. Completion is a line protocol, with tabs separating descriptions.
const Word = e.Schema.NonEmptyString.check(e.Schema.isMaxLength(256), e.Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u));
const Identifier = Word.check(e.Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/));
const Version = Word.check(e.Schema.isPattern(/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/));
export const CompletionField = e.Schema.Struct({
  name: Identifier,
  input: e.Schema.Union([
    e.Schema.TaggedStruct("FreeText", {}),
    e.Schema.TaggedStruct("Choice", { options: e.Schema.Array(Word).check(e.Schema.isMaxLength(512)) }),
    e.Schema.TaggedStruct("Number", {}),
    e.Schema.TaggedStruct("Boolean", {}),
    e.Schema.TaggedStruct("Json", {}),
  ]),
});
export type CompletionField = typeof CompletionField.Type;
const inputs = e.Schema.Array(CompletionField).check(e.Schema.isMaxLength(256));
const packageName = (prefix: string) => Word.check(e.Schema.isPattern(new RegExp("^" + prefix + "[a-z0-9][a-z0-9._-]*$")));
const workflowPackageName = packageName("jive-agentic-workflow-");
export const CompletionPackage = e.Schema.Union([
  e.Schema.Struct({ kind: e.Schema.Literal("abstraction"), name: packageName("jive-abstract-"), version: Version, inputs }),
  e.Schema.Struct({
    kind: e.Schema.Literal("connector"),
    name: packageName("jive-connector-"),
    version: Version,
    methods: e.Schema.Array(e.Schema.Struct({ id: Identifier, inputs })).check(e.Schema.isMaxLength(128)),
  }),
  e.Schema.Struct({
    kind: e.Schema.Literal("workflow"),
    name: workflowPackageName,
    version: Version,
    workflows: e.Schema.Array(e.Schema.Struct({ name: Identifier, inputs })).check(e.Schema.isMaxLength(256)),
  }),
]);
export type CompletionPackage = typeof CompletionPackage.Type;
export const CompletionIndex = e.Schema.Struct({ format: e.Schema.Literal(1), packages: e.Schema.Array(CompletionPackage).check(e.Schema.isMaxLength(2048)) });
export type CompletionIndex = typeof CompletionIndex.Type;

// The registered workflow's graph version is independent of its npm package version.
const packageIdentity = e.Schema.Struct({ name: Word, version: Word });
export const InstalledWorkflows = e.Schema.Array(
  e.Schema.Struct({ name: Identifier, registered: e.Schema.optionalKey(e.Schema.NullOr(e.Schema.Struct({ package: e.Schema.optionalKey(packageIdentity) }))) }),
);
export const workflowList = makeFunctionReference<"query", { readonly sessionToken: string }, typeof InstalledWorkflows.Encoded>("workflowView:list");
export const WorkflowSummary = e.Schema.Struct({ name: Identifier, packageName: e.Schema.optionalKey(Word), version: e.Schema.optionalKey(Word) });
export type WorkflowSummary = typeof WorkflowSummary.Type;
export const WorkflowSummaries = e.Schema.Array(WorkflowSummary);
export type WorkflowSummaries = typeof WorkflowSummaries.Type;
