import * as e from "effect";
import type { fakeServers } from "@/test-servers";
import { WorkflowClientFactory, type WorkflowTransport } from "@/modules/jive-server/workflow-client";
import {
  createWorkflowViewClient,
  type WorkflowViewMutationArgs,
  type WorkflowViewMutationReference,
  type WorkflowViewQueryArgs,
  type WorkflowViewQueryReference,
} from "./fixtures/jive-abstract-organization/385860f67980e74039f9ed33945048f2a4b65278/workflow-view.test";

// The SDK invokes a Promise runner outside the command fiber. Bind the same fake fetch on both sides.
export function workflowClient(layer: ReturnType<typeof fakeServers>["layer"]) {
  return e.Layer.succeed(WorkflowClientFactory, (run) => {
    const execute = async (call: WorkflowTransport) => {
      const result = await e.Effect.runPromise(
        e.pipe(
          e.Effect.gen(() => run(call)),
          e.Effect.provide(layer),
          e.Effect.result,
        ),
      );
      return e.Result.isSuccess(result) ? result.success : Promise.reject(result.failure);
    };
    return createWorkflowViewClient({
      query: (reference: WorkflowViewQueryReference, args: WorkflowViewQueryArgs) => execute({ kind: "query", reference, args }),
      mutation: (reference: WorkflowViewMutationReference, args: WorkflowViewMutationArgs) => execute({ kind: "mutation", reference, args }),
    });
  });
}
