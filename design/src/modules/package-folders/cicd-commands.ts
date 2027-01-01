const hooks = ["build:plan", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"];
const steps = new Set(hooks.map((hook) => hook.replace(":", "-")));

// Keep separators inside quoted arguments out of the command list. Never execute a package script.
const statements = /#[^\n]*|(?:[^"'\\#;&|\n]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g;
const invocation = /^(?:env\s+)?(?:\w+=\S+\s+)*(?:bun\s+(?:run\s+)?)?(\S+)\s+cicd\s+(\S+)/;

interface HookInputs {
  readonly scripts: Readonly<Record<string, string>>;
  readonly entrypoints: ReadonlyMap<string, string>;
}

export const cicdCommands = ({ scripts, entrypoints }: HookInputs): ReadonlySet<string> => {
  const commands = new Set<string>();
  for (const hook of hooks) {
    const script = scripts[`jive:cicd:${hook}`];
    if (script === undefined) continue;
    for (const [statement] of script.matchAll(statements)) {
      const match = invocation.exec(statement.trim());
      if (match === null) continue;
      const [, executable = "", step = ""] = match;
      if (!steps.has(step)) continue;
      const command = executable.replace(/^(["'])(.*)\1$/, "$2").replace(/^\.\//, "").replace(/^node_modules\/\.bin\//, "");
      // A bootstrapping abstract runs its own entrypoint from source.
      const local = entrypoints.get(command);
      commands.add(local === undefined ? command : local);
    }
  }
  return commands;
};
