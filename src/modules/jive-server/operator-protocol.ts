import * as e from "effect";
import { ConnectorIndex, packageForConnector, validConnector } from "../organizations/connector-management";
import { MemberOrganizationName } from "../organizations/repository";
import { RepositoryRead } from "../organizations/repository-read";
import { ResourceCall, ResourceResult } from "../organizations/resource-protocol";
import { TaskId, WorkflowName } from "../organizations/workflow-read";

// This schema also ships in the browser's native messaging host. No server or provider imports here.
const name = MemberOrganizationName.check(e.Schema.isTrimmed());
export const WorkflowWord = name.check(e.Schema.isPattern(/^(?!-)/));
const binding = RepositoryRead.members[1].fields.candidate.fields.observationId;
const install = ConnectorIndex.members[0].fields;
const prefix = packageForConnector("");
const Command = e.Schema.Literals(["Create", "MoveTo", "Install", "Uninstall", "GetRepository", "Operation", "Provision"]);
export type OperatorCommand = typeof Command.Type;

export const TaskRequest = e.Schema.Union([
  e.Schema.TaggedStruct("Create", { workflow: WorkflowName, fields: e.Schema.JsonObject, event: e.Schema.optionalKey(WorkflowWord) }),
  e.Schema.TaggedStruct("MoveTo", {
    workflow: WorkflowName, task: TaskId.check(e.Schema.isPattern(/^(?!-|list$|create$)/)), step: WorkflowWord,
  }),
]);
export const IndexRequest = e.Schema.Struct({ name, _tag: e.Schema.Literals(["Install", "Uninstall"]) });
export const ChangeRequest = e.Schema.Union([
  e.Schema.TaggedStruct("Install", {
    name, revision: install.revision,
    package: e.Schema.String.check(e.Schema.makeFilter((value) =>
      value.startsWith(prefix) && validConnector.Install(value.slice(prefix.length)))),
    requested: install.available.value.fields.offers.check(e.Schema.makeFilter((pairs) =>
      new Set(pairs.map(({ resourceType }) => resourceType)).size === pairs.length)),
  }),
  e.Schema.TaggedStruct("Uninstall", {
    name, revision: install.revision, mount: ConnectorIndex.members[1].fields.mounts.value,
  }),
]);
export const GetRepository = e.Schema.TaggedStruct("GetRepository", {
  provider: e.Schema.Literal("git-host"),
  name: e.Schema.String.check(e.Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)),
});

/** A peer can supply names, workflow inputs and a previous selection. It cannot select a server or caller. */
export const OperatorRequest = e.Schema.Union([
  e.Schema.TaggedStruct("CommandSupport", { name, command: Command, binding: e.Schema.optionalKey(binding) }),
  e.Schema.TaggedStruct("WriteTask", { name, request: TaskRequest }),
  e.Schema.TaggedStruct("ConnectorIndex", { query: IndexRequest }),
  e.Schema.TaggedStruct("ChangeConnector", { binding, request: ChangeRequest }),
  e.Schema.TaggedStruct("ResourceIndex", { name, binding: e.Schema.optionalKey(binding) }),
  e.Schema.TaggedStruct("ObserveRepository", { name, binding, request: GetRepository }),
  e.Schema.TaggedStruct("CallResource", { name, binding, request: ResourceCall }),
]);
export type OperatorRequest = typeof OperatorRequest.Type;

export const OperatorFailureStatus = e.Schema.Literals(["refused", "unavailable", "unsupported", "ambiguous"]);
// A running step can begin with a dash because the CLI only displays it.
export const ActiveTaskRun = e.Schema.Struct({ status: e.Schema.Literal("active"), step: name });
export const OperatorFailure = e.Schema.Union([OperatorFailureStatus, ActiveTaskRun]);
export type OperatorFailure = typeof OperatorFailure.Type;

/** ResourceIndex depends on the provider package. Both ends validate it before using this projection. */
export const OperatorReply = e.Schema.Union([
  e.Schema.TaggedStruct("CommandSupport", { command: Command }),
  e.Schema.TaggedStruct("Failure", { reason: OperatorFailure }),
  e.Schema.TaggedStruct("WriteTask", { value: e.Schema.NullOr(TaskId) }),
  e.Schema.TaggedStruct("ConnectorIndex", { binding, value: ConnectorIndex }),
  e.Schema.TaggedStruct("ChangeConnector", { value: e.Schema.Literal("accepted") }),
  e.Schema.TaggedStruct("ResourceIndex", { binding, value: e.Schema.JsonObject }),
  e.Schema.TaggedStruct("ObserveRepository", { value: RepositoryRead.members[1].fields.candidate }),
  e.Schema.TaggedStruct("CallResource", { value: ResourceResult }),
]);
export type OperatorReply = typeof OperatorReply.Type;
