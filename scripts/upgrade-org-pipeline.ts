import * as e from "effect";

/** Upgrades the standard caller in a coordinator-owned checkout. Custom callers require an explicit migration. */
export function upgradeCaller(source: string): string {
  const caller = "    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main\n";
  const dispatch = "  workflow_dispatch:\n";
  const group = "  group: ${{ github.workflow }}-${{ github.ref }}\n";
  const inputs = ["package", "version", "expected_head"];
  const declared = dispatch + "    inputs:\n" + inputs.map((name) => `      ${name}:\n        type: string\n`).join("");
  const passed = caller + "    with:\n" + inputs.map((name) => `      ${name}: \${{ inputs.${name} || '' }}\n`).join("");
  const grouped =
    "  group: ${{ github.workflow }}-${{ github.ref }}${{ (inputs.package != '' || inputs.version != '' || inputs.expected_head != '') && format('-prepare-{0}', github.run_id) || '' }}\n";
  if (source.includes(declared) && source.includes(passed) && source.includes(grouped)) return source;
  if (
    [caller, dispatch, group].some((line) => source.split(line).length !== 2) ||
    source.includes(dispatch + "    ") ||
    source.includes(caller + "    with:")
  ) {
    throw new Error("Expected the standard unmodified organization pipeline caller");
  }
  return source.replace(dispatch, declared).replace(caller, passed).replace(group, grouped);
}

if (import.meta.main) {
  const maybePath = e.Option.filter(e.Array.get(process.argv, 2), (path) => path.endsWith("/.github/workflows/pipeline.yml"));
  if (e.Option.isNone(maybePath)) throw new Error("Expected the path to the organization pipeline caller");
  const file = Bun.file(maybePath.value);
  const before = await file.text();
  const after = upgradeCaller(before);
  if (after !== before) await Bun.write(file, after);
}
