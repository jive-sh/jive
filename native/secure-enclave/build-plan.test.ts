import { describe, expect, test } from "bun:test";
import { rewriteBuildPlanJson } from "./build-plan";

describe("native/secure-enclave/build-plan", () => {
  test("pins assemble.runsOn to macos-latest while keeping all 5 parallel linux AoT tasks", () => {
    const input = JSON.stringify({
      tasks: [
        { id: "darwin-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "darwin-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "windows-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
      ],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
    });

    expect(JSON.parse(rewriteBuildPlanJson(input))).toEqual({
      tasks: [
        { id: "darwin-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "darwin-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "windows-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
      ],
      ordering: "parallel",
      assemble: { runsOn: "macos-latest", requiredSecrets: [] },
    });
  });

  test("preserves pull-request single-target plans and empty-task plans", () => {
    const prInput = JSON.stringify({
      tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
    });
    expect(JSON.parse(rewriteBuildPlanJson(prInput))).toEqual({
      tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
      assemble: { runsOn: "macos-latest", requiredSecrets: [] },
    });

    const emptyInput = JSON.stringify({ tasks: [], ordering: "parallel" });
    expect(JSON.parse(rewriteBuildPlanJson(emptyInput))).toEqual({ tasks: [], ordering: "parallel" });
  });
});
