import { expect, test } from "bun:test";
import * as e from "effect";
import { MaybeWorkflowTask, WorkflowCounts } from "./organization-workflows";

const counts = {
  lines: [
    { line: "draft-review", tasks: 2 },
    { line: "revise-review", tasks: 0 },
  ],
  steps: [{ step: "review", tasks: 1 }],
  ends: [],
};

test("counts preserves the manual queue separately from both incoming lines and the running step", () => {
  const manual = [{ step: "review", tasks: 3 }];
  const reply = { ...counts, manual, runLimit: { inProgress: 6 } };
  expect(e.Schema.decodeUnknownSync(WorkflowCounts)(reply)).toEqual({ ...counts, manual });
});

test.each([
  { step: "", tasks: 1 },
  { step: "review", tasks: -1 },
  { step: "review", tasks: 0.5 },
])("counts refuses a malformed manual queue for '$step' with $tasks tasks", (row) => {
  const result = e.Schema.decodeUnknownResult(WorkflowCounts)({ ...counts, manual: [row] });
  expect(e.Result.isFailure(result)).toBe(true);
});

test("task get preserves the manual place after a move without exposing run data", () => {
  const task = {
    id: "abc",
    workflow: "release",
    fields: {},
    files: [],
    places: [{ startedBy: "arrive", place: "manual:review" }],
  };
  const reply = { ...task, stepRuns: [{ worker: "private-worker" }] };
  expect(e.Schema.decodeUnknownSync(MaybeWorkflowTask)(reply)).toEqual(e.Option.some(task));
});
