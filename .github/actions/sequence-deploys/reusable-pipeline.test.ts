import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const WORKFLOW_PATH = resolve(import.meta.dir, "../../workflows/reusable-pipeline.yml");

type JobResult = "success" | "failure" | "cancelled" | "skipped";

interface WorkflowJob {
  readonly id: string;
  readonly needs: ReadonlyArray<string>;
  readonly ifExpr: string | undefined;
}

interface WorkflowDocument {
  readonly jobs: Record<string, { readonly needs?: string | ReadonlyArray<string>; readonly if?: unknown }>;
}

const loadWorkflowJobs = (): ReadonlyArray<WorkflowJob> => {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const parsed = Bun.YAML.parse(raw) as WorkflowDocument;
  return Object.entries(parsed.jobs).map(([id, def]) => ({
    id,
    needs: def.needs === undefined ? [] : typeof def.needs === "string" ? [def.needs] : [...def.needs],
    ifExpr: def.if === undefined ? undefined : String(def.if).trim(),
  }));
};

// ---------------------------------------------------------------------------
// Minimal faithful GitHub Actions expression parser & evaluator
// ---------------------------------------------------------------------------

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "op"; readonly value: "&&" | "||" | "==" | "!=" | "!" }
  | { readonly kind: "punct"; readonly value: "(" | ")" | "[" | "]" | "." | "," };

const unwrapExpression = (expr: string): string => {
  const trimmed = expr.trim();
  if (trimmed.startsWith("${{") && trimmed.endsWith("}}")) {
    return trimmed.slice(3, -2).trim();
  }
  return trimmed;
};

const tokenize = (input: string): ReadonlyArray<Token> => {
  const src = unwrapExpression(input);
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=") {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if (ch === "!") {
      tokens.push({ kind: "op", value: "!" });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "[" || ch === "]" || ch === "." || ch === ",") {
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }
    if (ch === "'") {
      let value = "";
      i++;
      while (i < src.length) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += src[i]!;
        i++;
      }
      tokens.push({ kind: "string", value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let num = "";
      while (i < src.length && /[0-9.]/.test(src[i]!)) {
        num += src[i]!;
        i++;
      }
      tokens.push({ kind: "number", value: Number(num) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < src.length && /[A-Za-z0-9_-]/.test(src[i]!)) {
        ident += src[i]!;
        i++;
      }
      tokens.push({ kind: "ident", value: ident });
      continue;
    }
    throw new Error(`Unexpected character "${ch}" at index ${i} in expression: ${src}`);
  }
  return tokens;
};

type Expr =
  | { readonly kind: "literal"; readonly value: string | number | boolean }
  | { readonly kind: "ident"; readonly name: string }
  | { readonly kind: "member"; readonly object: Expr; readonly property: Expr }
  | { readonly kind: "call"; readonly name: string; readonly args: ReadonlyArray<Expr> }
  | { readonly kind: "not"; readonly operand: Expr }
  | { readonly kind: "binary"; readonly op: "&&" | "||" | "==" | "!="; readonly left: Expr; readonly right: Expr };

const parseExpression = (input: string): Expr => {
  const tokens = tokenize(input);
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => {
    const token = tokens[pos];
    if (token === undefined) throw new Error(`Unexpected end of expression: ${input}`);
    pos++;
    return token;
  };
  const expectPunct = (value: "(" | ")" | "[" | "]" | "." | ","): void => {
    const token = consume();
    if (token.kind !== "punct" || token.value !== value) {
      throw new Error(`Expected "${value}", got ${JSON.stringify(token)} in expression: ${input}`);
    }
  };

  const parseOr = (): Expr => {
    let left = parseAnd();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && next.value === "||") {
        consume();
        left = { kind: "binary", op: "||", left, right: parseAnd() };
      } else {
        return left;
      }
    }
  };

  const parseAnd = (): Expr => {
    let left = parseEquality();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && next.value === "&&") {
        consume();
        left = { kind: "binary", op: "&&", left, right: parseEquality() };
      } else {
        return left;
      }
    }
  };

  const parseEquality = (): Expr => {
    let left = parseUnary();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "==" || next.value === "!=")) {
        consume();
        left = { kind: "binary", op: next.value, left, right: parseUnary() };
      } else {
        return left;
      }
    }
  };

  const parseUnary = (): Expr => {
    const next = peek();
    if (next?.kind === "op" && next.value === "!") {
      consume();
      return { kind: "not", operand: parseUnary() };
    }
    return parsePostfix();
  };

  const parsePostfix = (): Expr => {
    let expr = parsePrimary();
    while (true) {
      const next = peek();
      if (next?.kind === "punct" && next.value === ".") {
        consume();
        const prop = consume();
        if (prop.kind !== "ident") throw new Error(`Expected property name after ".", got ${JSON.stringify(prop)}`);
        expr = { kind: "member", object: expr, property: { kind: "literal", value: prop.value } };
      } else if (next?.kind === "punct" && next.value === "[") {
        consume();
        const index = parseOr();
        expectPunct("]");
        expr = { kind: "member", object: expr, property: index };
      } else {
        return expr;
      }
    }
  };

  const parsePrimary = (): Expr => {
    const token = consume();
    if (token.kind === "string" || token.kind === "number") {
      return { kind: "literal", value: token.value };
    }
    if (token.kind === "punct" && token.value === "(") {
      const inner = parseOr();
      expectPunct(")");
      return inner;
    }
    if (token.kind === "ident") {
      if (token.value === "true") return { kind: "literal", value: true };
      if (token.value === "false") return { kind: "literal", value: false };
      const next = peek();
      if (next?.kind === "punct" && next.value === "(") {
        consume();
        const args: Expr[] = [];
        if (!(peek()?.kind === "punct" && peek()?.value === ")")) {
          args.push(parseOr());
          while (peek()?.kind === "punct" && peek()?.value === ",") {
            consume();
            args.push(parseOr());
          }
        }
        expectPunct(")");
        return { kind: "call", name: token.value, args };
      }
      return { kind: "ident", name: token.value };
    }
    throw new Error(`Unexpected token ${JSON.stringify(token)} in expression: ${input}`);
  };

  const ast = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`Trailing tokens in expression: ${JSON.stringify(tokens.slice(pos))}`);
  }
  return ast;
};

const collectStatusFunctions = (expr: Expr, out: Set<string>): void => {
  switch (expr.kind) {
    case "call":
      if (expr.name === "always" || expr.name === "cancelled" || expr.name === "failure" || expr.name === "success") {
        out.add(expr.name);
      }
      for (const arg of expr.args) collectStatusFunctions(arg, out);
      break;
    case "member":
      collectStatusFunctions(expr.object, out);
      collectStatusFunctions(expr.property, out);
      break;
    case "not":
      collectStatusFunctions(expr.operand, out);
      break;
    case "binary":
      collectStatusFunctions(expr.left, out);
      collectStatusFunctions(expr.right, out);
      break;
    case "literal":
    case "ident":
      break;
  }
};

const collectNeedsResultDeps = (expr: Expr, out: Set<string>): void => {
  if (
    expr.kind === "member" &&
    expr.property.kind === "literal" &&
    expr.property.value === "result" &&
    expr.object.kind === "member" &&
    expr.object.object.kind === "ident" &&
    expr.object.object.name === "needs" &&
    expr.object.property.kind === "literal" &&
    typeof expr.object.property.value === "string"
  ) {
    out.add(expr.object.property.value);
  }
  switch (expr.kind) {
    case "call":
      for (const arg of expr.args) collectNeedsResultDeps(arg, out);
      break;
    case "member":
      collectNeedsResultDeps(expr.object, out);
      collectNeedsResultDeps(expr.property, out);
      break;
    case "not":
      collectNeedsResultDeps(expr.operand, out);
      break;
    case "binary":
      collectNeedsResultDeps(expr.left, out);
      collectNeedsResultDeps(expr.right, out);
      break;
    case "literal":
    case "ident":
      break;
  }
};

interface EvalContext {
  readonly cancelled: boolean;
  readonly ancestorResults: ReadonlyMap<string, JobResult>;
  readonly needs: Readonly<Record<string, { readonly result: JobResult; readonly outputs?: Readonly<Record<string, string>> }>>;
  readonly inputs: Readonly<Record<string, string | boolean>>;
  readonly github: Readonly<Record<string, string>>;
}

const ghaTruthy = (value: unknown): boolean => {
  if (value === null || value === undefined || value === false || value === 0 || value === "") return false;
  return true;
};

const ghaEquals = (left: unknown, right: unknown): boolean => {
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  if (left === undefined || left === null) return right === undefined || right === null || right === "";
  if (right === undefined || right === null) return left === "";
  return left === right;
};

const evalAst = (expr: Expr, ctx: EvalContext): unknown => {
  switch (expr.kind) {
    case "literal":
      return expr.value;
    case "ident":
      if (expr.name === "needs") return ctx.needs;
      if (expr.name === "inputs") return ctx.inputs;
      if (expr.name === "github") return ctx.github;
      throw new Error(`Unknown root identifier "${expr.name}"`);
    case "member": {
      const obj = evalAst(expr.object, ctx);
      const prop = evalAst(expr.property, ctx);
      if (obj === null || obj === undefined || typeof obj !== "object") return "";
      const value = (obj as Record<string, unknown>)[String(prop)];
      return value === undefined ? "" : value;
    }
    case "not":
      return !ghaTruthy(evalAst(expr.operand, ctx));
    case "binary": {
      if (expr.op === "&&") {
        const left = evalAst(expr.left, ctx);
        return ghaTruthy(left) ? evalAst(expr.right, ctx) : left;
      }
      if (expr.op === "||") {
        const left = evalAst(expr.left, ctx);
        return ghaTruthy(left) ? left : evalAst(expr.right, ctx);
      }
      const left = evalAst(expr.left, ctx);
      const right = evalAst(expr.right, ctx);
      return expr.op === "==" ? ghaEquals(left, right) : !ghaEquals(left, right);
    }
    case "call": {
      if (expr.name === "always") return true;
      if (expr.name === "cancelled") return ctx.cancelled;
      if (expr.name === "failure") {
        if (ctx.cancelled) return false;
        for (const result of ctx.ancestorResults.values()) {
          if (result === "failure") return true;
        }
        return false;
      }
      if (expr.name === "success") {
        if (ctx.cancelled) return false;
        // GitHub Actions job-level success() returns true iff EVERY direct AND transitive
        // ancestor in the needs graph completed with 'success' (not skipped, failed, or cancelled).
        for (const result of ctx.ancestorResults.values()) {
          if (result !== "success") return false;
        }
        return true;
      }
      if (expr.name === "fromJSON") {
        const arg = evalAst(expr.args[0]!, ctx);
        return JSON.parse(String(arg));
      }
      throw new Error(`Unsupported GitHub Actions function "${expr.name}"`);
    }
  }
};

/**
 * Evaluates a GitHub Actions job's `if:` condition using GitHub Actions' exact implicit `success()`
 * wrapping rule: if no status check function (`always()`, `cancelled()`, `failure()`, `success()`)
 * appears in the job's `if:`, GitHub Actions prepends `success() && (...)` over all transitive ancestors.
 */
const shouldJobRun = (job: WorkflowJob, ctx: EvalContext): boolean => {
  const successCheck: Expr = { kind: "call", name: "success", args: [] };
  if (job.ifExpr === undefined) {
    return ghaTruthy(evalAst(successCheck, ctx));
  }
  const ast = parseExpression(job.ifExpr);
  const statusFns = new Set<string>();
  collectStatusFunctions(ast, statusFns);
  const effectiveAst: Expr =
    statusFns.size > 0 ? ast : { kind: "binary", op: "&&", left: successCheck, right: ast };
  return ghaTruthy(evalAst(effectiveAst, ctx));
};

// ---------------------------------------------------------------------------
// DAG helpers
// ---------------------------------------------------------------------------

const getTransitiveAncestors = (jobId: string, byId: ReadonlyMap<string, WorkflowJob>): ReadonlySet<string> => {
  const visited = new Set<string>();
  const stack = [...(byId.get(jobId)?.needs ?? [])];
  while (stack.length > 0) {
    const dep = stack.pop()!;
    if (visited.has(dep)) continue;
    visited.add(dep);
    const depJob = byId.get(dep);
    if (depJob !== undefined) {
      for (const parent of depJob.needs) stack.push(parent);
    }
  }
  return visited;
};

interface SimulationScenario {
  readonly inputs?: Readonly<Record<string, string | boolean>>;
  readonly github?: Readonly<Record<string, string>>;
  readonly outcomes?: Readonly<Record<string, JobResult>>;
  readonly outputs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly cancelBeforeJob?: string;
}

const simulatePipelineDag = (
  jobs: ReadonlyArray<WorkflowJob>,
  scenario: SimulationScenario,
): ReadonlyMap<string, JobResult> => {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const results = new Map<string, JobResult>();
  const inputs: Record<string, string | boolean> = {
    package: "",
    version: "",
    expected_head: "",
    prepare_workspace_in_deploy: false,
    ...scenario.inputs,
  };
  const github: Record<string, string> = {
    event_name: "push",
    ref: "refs/heads/main",
    ref_name: "main",
    ...scenario.github,
  };

  // Evaluate jobs in topological order.
  const remaining = new Set(jobs.map((j) => j.id));
  while (remaining.size > 0) {
    let progressed = false;
    for (const jobId of [...remaining]) {
      const job = byId.get(jobId)!;
      if (!job.needs.every((dep) => results.has(dep))) continue;
      remaining.delete(jobId);
      progressed = true;

      const ancestors = getTransitiveAncestors(jobId, byId);
      const ancestorResults = new Map<string, JobResult>();
      for (const anc of ancestors) ancestorResults.set(anc, results.get(anc)!);

      const needsCtx: Record<string, { readonly result: JobResult; readonly outputs: Readonly<Record<string, string>> }> = {};
      for (const dep of job.needs) {
        needsCtx[dep] = {
          result: results.get(dep)!,
          outputs: scenario.outputs?.[dep] ?? {},
        };
      }

      const cancelled = scenario.cancelBeforeJob === jobId;
      const runs = shouldJobRun(job, {
        cancelled,
        ancestorResults,
        needs: needsCtx,
        inputs,
        github,
      });
      results.set(jobId, runs ? (scenario.outcomes?.[jobId] ?? "success") : "skipped");
    }
    if (!progressed) throw new Error(`Cycle detected in workflow DAG: ${[...remaining].join(", ")}`);
  }
  return results;
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const LEGACY_PACKAGE_CONFIG = JSON.stringify({
  cicd: { runsOnPullRequests: true, runsOn: "ubuntu-latest", deploy: { previews: false, sequentially: false, verb: "Publish", branches: { main: ["latest"] } } },
});

describe("reusable-pipeline.yml DAG invariants", () => {
  const jobs = loadWorkflowJobs();
  const byId = new Map(jobs.map((job) => [job.id, job]));

  test("every job with any conditional direct or transitive ancestor declares a status check function (always/cancelled/failure)", () => {
    for (const job of jobs) {
      const ancestors = getTransitiveAncestors(job.id, byId);
      const conditionalAncestors = [...ancestors].filter((ancId) => byId.get(ancId)?.ifExpr !== undefined);
      if (conditionalAncestors.length === 0) continue;

      expect(job.ifExpr, `job "${job.id}" has conditional ancestors [${conditionalAncestors.join(", ")}] and must define if:`).toBeDefined();
      const ast = parseExpression(job.ifExpr!);
      const statusFns = new Set<string>();
      collectStatusFunctions(ast, statusFns);
      const hasOverride = statusFns.has("always") || statusFns.has("cancelled") || statusFns.has("failure");
      expect(
        hasOverride,
        `job "${job.id}" has conditional ancestors [${conditionalAncestors.join(", ")}] but its if: has no always()/cancelled()/failure() status check function`,
      ).toBe(true);
    }
  });

  test("every job using always() or cancelled() explicitly constrains needs.<dep>.result for every direct dependency", () => {
    for (const job of jobs) {
      if (job.ifExpr === undefined) continue;
      const ast = parseExpression(job.ifExpr);
      const statusFns = new Set<string>();
      collectStatusFunctions(ast, statusFns);
      if (!statusFns.has("always") && !statusFns.has("cancelled")) continue;

      const checkedDeps = new Set<string>();
      collectNeedsResultDeps(ast, checkedDeps);
      for (const dep of job.needs) {
        expect(
          checkedDeps.has(dep),
          `job "${job.id}" uses always()/cancelled() and needs "${dep}", so its if: must explicitly check needs.${dep}.result`,
        ).toBe(true);
      }
    }
  });

  test("no job using always() or cancelled() can run when any direct dependency failed or was cancelled", () => {
    const contextVariants: ReadonlyArray<{
      readonly label: string;
      readonly mode: string;
      readonly prepareWorkspaceInDeploy: boolean;
    }> = [
      { label: "plan", mode: "plan", prepareWorkspaceInDeploy: false },
      { label: "plan+deferred", mode: "plan", prepareWorkspaceInDeploy: true },
      { label: "legacy", mode: "legacy", prepareWorkspaceInDeploy: false },
      { label: "legacy+deferred", mode: "legacy", prepareWorkspaceInDeploy: true },
    ];

    for (const job of jobs) {
      if (job.ifExpr === undefined) continue;
      const ast = parseExpression(job.ifExpr);
      const statusFns = new Set<string>();
      collectStatusFunctions(ast, statusFns);
      if (!statusFns.has("always") && !statusFns.has("cancelled")) continue;

      for (const variant of contextVariants) {
        for (const badDep of job.needs) {
          for (const badResult of ["failure", "cancelled"] as const) {
            const needs: Record<string, { readonly result: JobResult; readonly outputs: Record<string, string> }> = {};
            const ancestorResults = new Map<string, JobResult>();
            for (const dep of job.needs) {
              const result: JobResult = dep === badDep ? badResult : "success";
              ancestorResults.set(dep, result);
              needs[dep] = {
                result,
                outputs:
                  dep === "context"
                    ? { mode: variant.mode, "has-build-tasks": "true", "package-config": LEGACY_PACKAGE_CONFIG }
                    : dep === "read-deploy-plan"
                      ? { "will-deploy": "true" }
                      : {},
              };
            }
            const runs = shouldJobRun(job, {
              cancelled: false,
              ancestorResults,
              needs,
              inputs: {
                package: "",
                version: "",
                expected_head: "",
                prepare_workspace_in_deploy: variant.prepareWorkspaceInDeploy,
              },
              github: { event_name: "push", ref: "refs/heads/main", ref_name: "main" },
            });
            expect(
              runs,
              `job "${job.id}" (${variant.label}) must not run when needs.${badDep}.result == '${badResult}'`,
            ).toBe(false);
          }
        }
      }
    }
  });
});

describe("reusable-pipeline.yml deploy & end-to-end DAG evaluation", () => {
  const jobs = loadWorkflowJobs();
  const deployJob = jobs.find((j) => j.id === "deploy")!;

  test("(a) legacy mode (assemble=skipped, build-legacy=success, read-deploy-plan=success, will-deploy=true) runs deploy", () => {
    const results = simulatePipelineDag(jobs, {
      outputs: {
        context: { mode: "legacy", "has-build-tasks": "false", "package-config": LEGACY_PACKAGE_CONFIG },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(results.get("context")).toBe("success");
    expect(results.get("build")).toBe("skipped");
    expect(results.get("assemble")).toBe("skipped");
    expect(results.get("build-legacy")).toBe("success");
    expect(results.get("read-deploy-plan")).toBe("success");
    expect(results.get("deploy")).toBe("success");
  });

  test("(b) plan mode (build-legacy=skipped, assemble=success, read-deploy-plan=success, will-deploy=true) runs deploy", () => {
    const results = simulatePipelineDag(jobs, {
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(results.get("context")).toBe("success");
    expect(results.get("build")).toBe("success");
    expect(results.get("assemble")).toBe("success");
    expect(results.get("build-legacy")).toBe("skipped");
    expect(results.get("read-deploy-plan")).toBe("success");
    expect(results.get("deploy")).toBe("success");
  });

  test("(b2) plan mode with prepare_workspace_in_deploy=true on main skips build and still runs assemble, read-deploy-plan, and deploy", () => {
    const results = simulatePipelineDag(jobs, {
      inputs: { prepare_workspace_in_deploy: true },
      github: { event_name: "push", ref: "refs/heads/main", ref_name: "main" },
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(results.get("build")).toBe("skipped");
    expect(results.get("assemble")).toBe("success");
    expect(results.get("build-legacy")).toBe("skipped");
    expect(results.get("read-deploy-plan")).toBe("success");
    expect(results.get("deploy")).toBe("success");
  });

  test("(b3) will-deploy=false skips deploy in both legacy and plan modes", () => {
    const contextVariants: ReadonlyArray<Readonly<Record<string, string>>> = [
      { mode: "legacy", "has-build-tasks": "false", "package-config": LEGACY_PACKAGE_CONFIG },
      { mode: "plan", "has-build-tasks": "true" },
    ];
    for (const contextOutputs of contextVariants) {
      const results = simulatePipelineDag(jobs, {
        outputs: {
          context: contextOutputs,
          "read-deploy-plan": { "will-deploy": "false" },
        },
      });
      expect(results.get("read-deploy-plan")).toBe("success");
      expect(results.get("deploy")).toBe("skipped");
    }
  });

  test("(c) failed build-legacy, build, assemble, context, or read-deploy-plan never runs deploy", () => {
    const failedBuildLegacy = simulatePipelineDag(jobs, {
      outcomes: { "build-legacy": "failure" },
      outputs: {
        context: { mode: "legacy", "has-build-tasks": "false", "package-config": LEGACY_PACKAGE_CONFIG },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(failedBuildLegacy.get("read-deploy-plan")).toBe("skipped");
    expect(failedBuildLegacy.get("deploy")).toBe("skipped");

    const failedBuild = simulatePipelineDag(jobs, {
      outcomes: { build: "failure" },
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(failedBuild.get("assemble")).toBe("skipped");
    expect(failedBuild.get("read-deploy-plan")).toBe("skipped");
    expect(failedBuild.get("deploy")).toBe("skipped");

    const failedAssemble = simulatePipelineDag(jobs, {
      outcomes: { assemble: "failure" },
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(failedAssemble.get("read-deploy-plan")).toBe("skipped");
    expect(failedAssemble.get("deploy")).toBe("skipped");

    const failedReadDeployPlan = simulatePipelineDag(jobs, {
      outcomes: { "read-deploy-plan": "failure" },
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(failedReadDeployPlan.get("deploy")).toBe("skipped");

    const failedContext = simulatePipelineDag(jobs, {
      outcomes: { context: "failure" },
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(failedContext.get("build")).toBe("skipped");
    expect(failedContext.get("assemble")).toBe("skipped");
    expect(failedContext.get("build-legacy")).toBe("skipped");
    expect(failedContext.get("read-deploy-plan")).toBe("skipped");
    expect(failedContext.get("deploy")).toBe("skipped");
  });

  test("(d) cancelled workflow prevents deploy, read-deploy-plan, and assemble from running", () => {
    const cancelledBeforeDeploy = simulatePipelineDag(jobs, {
      cancelBeforeJob: "deploy",
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(cancelledBeforeDeploy.get("read-deploy-plan")).toBe("success");
    expect(cancelledBeforeDeploy.get("deploy")).toBe("skipped");

    const cancelledBeforeReadPlan = simulatePipelineDag(jobs, {
      cancelBeforeJob: "read-deploy-plan",
      outputs: {
        context: { mode: "legacy", "has-build-tasks": "false", "package-config": LEGACY_PACKAGE_CONFIG },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(cancelledBeforeReadPlan.get("read-deploy-plan")).toBe("skipped");
    expect(cancelledBeforeReadPlan.get("deploy")).toBe("skipped");

    const cancelledBeforeAssemble = simulatePipelineDag(jobs, {
      cancelBeforeJob: "assemble",
      outputs: {
        context: { mode: "plan", "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(cancelledBeforeAssemble.get("assemble")).toBe("skipped");
    expect(cancelledBeforeAssemble.get("read-deploy-plan")).toBe("skipped");
    expect(cancelledBeforeAssemble.get("deploy")).toBe("skipped");
  });

  test("prepare-dependency dispatch skips context and all downstream jobs", () => {
    const results = simulatePipelineDag(jobs, {
      inputs: { package: "@jive-sh/jive", version: "0.20.0", expected_head: "deadbeef" },
      github: { event_name: "workflow_dispatch", ref: "refs/heads/main", ref_name: "main" },
    });
    expect(results.get("prepare-dependency")).toBe("success");
    expect(results.get("context")).toBe("skipped");
    expect(results.get("build")).toBe("skipped");
    expect(results.get("assemble")).toBe("skipped");
    expect(results.get("build-legacy")).toBe("skipped");
    expect(results.get("read-deploy-plan")).toBe("skipped");
    expect(results.get("deploy")).toBe("skipped");
  });

  test("deploy condition directly enforces prepare_workspace_in_deploy main-branch guard", () => {
    const runsOnPr = shouldJobRun(deployJob, {
      cancelled: false,
      ancestorResults: new Map([
        ["context", "success"],
        ["build", "skipped"],
        ["assemble", "success"],
        ["build-legacy", "skipped"],
        ["read-deploy-plan", "success"],
      ]),
      needs: {
        context: { result: "success" },
        "read-deploy-plan": { result: "success", outputs: { "will-deploy": "true" } },
      },
      inputs: { prepare_workspace_in_deploy: true },
      github: { event_name: "pull_request", ref: "refs/pull/1/merge" },
    });
    expect(runsOnPr).toBe(false);
  });
});
