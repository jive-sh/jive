import { afterAll, describe, expect, test } from "bun:test";
import { currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { upgradeCaller } from "./upgrade-org-pipeline";

const scratch = mkdtempSync(join(tmpdir(), "upgrade-caller-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const STANDARD = `name: CI/CD Pipeline

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

on:
  push:
  workflow_dispatch:

jobs:
  pipeline:
    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main
    secrets: inherit
`;
const UPGRADED = `name: CI/CD Pipeline

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}\${{ (inputs.package != '' || inputs.version != '' || inputs.expected_head != '') && format('-prepare-{0}', github.run_id) || '' }}
  cancel-in-progress: true

on:
  push:
  workflow_dispatch:
    inputs:
      package:
        type: string
      version:
        type: string
      expected_head:
        type: string

jobs:
  pipeline:
    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main
    with:
      package: \${{ inputs.package || '' }}
      version: \${{ inputs.version || '' }}
      expected_head: \${{ inputs.expected_head || '' }}
    secrets: inherit
`;

describe("the standard caller", () => {
  test("is given the inputs of a dependency's preparation, once", () => {
    expect(upgradeCaller(STANDARD)).toBe(UPGRADED);
    expect(upgradeCaller(UPGRADED)).toBe(UPGRADED);
  });

  test.each([
    { name: "no dispatch", caller: STANDARD.replace("  workflow_dispatch:\n", "") },
    { name: "inputs of its own", caller: STANDARD.replace("  workflow_dispatch:\n", "  workflow_dispatch:\n    inputs: {}\n") },
    { name: "values it passes already", caller: STANDARD.replace("@main\n", "@main\n    with:\n      a: b\n") },
    { name: "another group", caller: STANDARD.replace("-${{ github.ref }}", "") },
    { name: "two callers", caller: `${STANDARD}    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main\n` },
    { name: "another branch of the pipeline", caller: STANDARD.replace("@main", "@next") },
  ])("with $name is refused", ({ caller }) => {
    expect(() => upgradeCaller(caller)).toThrow("Expected the standard unmodified organization pipeline caller");
  });
});

describe("the script", () => {
  const run = (...args: ReadonlyArray<string>) => {
    const { exitCode, stderr } = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "upgrade-org-pipeline.ts"), ...args], {
      env: currentEnvironment(),
      stdout: "pipe",
      stderr: "pipe",
    });
    return { exitCode, stderr: stderr.toString() };
  };

  test("rewrites a pipeline.yml, and leaves one that is upgraded as it is", () => {
    const folder = join(scratch, ".github/workflows");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "pipeline.yml");
    writeFileSync(file, STANDARD);
    expect(run(file)).toEqual({ exitCode: 0, stderr: "" });
    expect(readFileSync(file, "utf8")).toBe(UPGRADED);
    const { mtimeMs } = statSync(file);
    expect(run(file)).toEqual({ exitCode: 0, stderr: "" });
    expect(statSync(file).mtimeMs).toBe(mtimeMs);
  });

  test("refuses anything that isn't the path to one", () => {
    const other = join(scratch, "pipeline.yml");
    writeFileSync(other, STANDARD);
    for (const args of [[], [""], [other]]) {
      const { exitCode, stderr } = run(...args);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Expected the path to the organization pipeline caller");
    }
    expect(readFileSync(other, "utf8")).toBe(STANDARD);
  });
});
