import { describe, expect, test } from "bun:test";
import { rewriteBuildPlanJson } from "./build-plan";

describe("native/secure-enclave/build-plan", () => {
  for (const targets of [["base", "darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"], ["base", "linux-x64"], []]) {
    test(`only the base package needs macOS for ${targets.length} tasks`, () => {
      const tasks = targets.map((id) => ({ id, runsOn: "ubuntu-latest", requiredSecrets: [] }));
      const plan = { tasks, ordering: "parallel" };
      const expected = targets.length === 0 ? [] : [{ id: "base", runsOn: "macos-latest", requiredSecrets: [] }, ...tasks.slice(1)];
      expect(JSON.parse(rewriteBuildPlanJson(JSON.stringify(plan)))).toEqual({ tasks: expected, ordering: "parallel" });
    });
  }
});
