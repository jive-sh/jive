import type { EffectGen } from "effective-modules";
import type { WorkflowAnswer, WorkflowRead } from "@/modules/organizations/workflow-read";
import type { DaemonDidNotAnswer, DaemonNotRunning, DaemonRefused } from "./interface";

type ReadFailure = DaemonNotRunning | DaemonDidNotAnswer | DaemonRefused;

export interface IWorkflowClient {
  listWorkflows(name: string): EffectGen<ReadonlyArray<string>, ReadFailure>;
  readWorkflow(read: WorkflowRead): EffectGen<WorkflowAnswer, ReadFailure>;
}
