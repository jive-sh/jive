import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as e from "effect";

const WORKFLOW_PATH = resolve(import.meta.dir, "../../workflows/reusable-pipeline.yml");

type JobResult = "success" | "failure" | "cancelled" | "skipped";

interface WorkflowStep {
  readonly maybeName: e.Option.Option<string>;
  readonly maybeIfExpr: e.Option.Option<string>;
  readonly maybeUses: e.Option.Option<string>;
  readonly maybeRun: e.Option.Option<string>;
  readonly withInputs: Readonly<Record<string, string>>;
  readonly env: Readonly<Record<string, string>>;
}

interface WorkflowJob {
  readonly id: string;
  readonly needs: ReadonlyArray<string>;
  readonly maybeIfExpr: e.Option.Option<string>;
  readonly maybeRunsOn: e.Option.Option<unknown>;
  readonly permissions: Readonly<Record<string, string>>;
  readonly steps: ReadonlyArray<WorkflowStep>;
}

const WorkflowStepDefinition = e.Schema.Struct({
  name: e.Schema.OptionFromOptionalKey(e.Schema.String),
  if: e.Schema.OptionFromOptionalKey(e.Schema.Union([e.Schema.String, e.Schema.Boolean, e.Schema.Number])),
  uses: e.Schema.OptionFromOptionalKey(e.Schema.String),
  run: e.Schema.OptionFromOptionalKey(e.Schema.String),
  with: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.Unknown)),
  env: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
});

const WorkflowJobDefinition = e.Schema.Struct({
  needs: e.Schema.OptionFromOptionalKey(e.Schema.Union([e.Schema.String, e.Schema.Array(e.Schema.String)])),
  if: e.Schema.OptionFromOptionalKey(e.Schema.Union([e.Schema.String, e.Schema.Boolean, e.Schema.Number])),
  "runs-on": e.Schema.OptionFromOptionalKey(e.Schema.Unknown),
  permissions: e.Schema.OptionFromOptionalKey(e.Schema.Record(e.Schema.String, e.Schema.String)),
  steps: e.Schema.OptionFromOptionalKey(e.Schema.Array(WorkflowStepDefinition)),
});

const WorkflowDocument = e.Schema.Struct({
  jobs: e.Schema.Record(e.Schema.String, WorkflowJobDefinition),
});

const loadWorkflowJobs = (): ReadonlyArray<WorkflowJob> => {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const parsed = e.Schema.decodeUnknownSync(WorkflowDocument)(Bun.YAML.parse(raw));
  return Object.entries(parsed.jobs).map(([id, def]) => ({
    id,
    needs: e.Option.match(def.needs, {
      onNone: () => [],
      onSome: (needs) => (typeof needs === "string" ? [needs] : [...needs]),
    }),
    maybeIfExpr: e.Option.map(def.if, (value) => String(value).trim()),
    maybeRunsOn: def["runs-on"],
    permissions: e.Option.getOrElse(def.permissions, () => ({})),
    steps: e.Option.match(def.steps, {
      onNone: () => [],
      onSome: (steps) =>
        steps.map((step) => ({
          maybeName: step.name,
          maybeIfExpr: e.Option.map(step.if, (value) => String(value).trim()),
          maybeUses: step.uses,
          maybeRun: step.run,
          withInputs: e.Option.match(step.with, {
            onNone: () => ({}),
            onSome: (record) => Object.fromEntries(Object.entries(record).map(([k, v]) => [k, String(v)])),
          }),
          env: e.Option.getOrElse(step.env, () => ({})),
        })),
    }),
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
    const ch = src.charAt(i);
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
        const current = src.charAt(i);
        if (current === "'") {
          if (src.charAt(i + 1) === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += current;
        i++;
      }
      tokens.push({ kind: "string", value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let num = "";
      while (i < src.length && /[0-9.]/.test(src.charAt(i))) {
        num += src.charAt(i);
        i++;
      }
      tokens.push({ kind: "number", value: Number(num) });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let ident = "";
      while (i < src.length && /[A-Za-z0-9_-]/.test(src.charAt(i))) {
        ident += src.charAt(i);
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

  const peek = (): e.Option.Option<Token> => e.Option.fromUndefinedOr(tokens[pos]);
  const consume = (): Token =>
    e.Option.match(peek(), {
      onNone: () => {
        throw new Error(`Unexpected end of expression: ${input}`);
      },
      onSome: (token) => {
        pos++;
        return token;
      },
    });
  const expectPunct = (value: "(" | ")" | "[" | "]" | "." | ","): void => {
    const token = consume();
    if (token.kind !== "punct" || token.value !== value) {
      throw new Error(`Expected "${value}", got ${JSON.stringify(token)} in expression: ${input}`);
    }
  };
  const isNextOp = (op: "&&" | "||" | "==" | "!=" | "!"): boolean => e.Option.exists(peek(), (token) => token.kind === "op" && token.value === op);
  const isNextPunct = (punct: "(" | ")" | "[" | "]" | "." | ","): boolean =>
    e.Option.exists(peek(), (token) => token.kind === "punct" && token.value === punct);

  const parseOr = (): Expr => {
    let left = parseAnd();
    while (isNextOp("||")) {
      consume();
      left = { kind: "binary", op: "||", left, right: parseAnd() };
    }
    return left;
  };

  const parseAnd = (): Expr => {
    let left = parseEquality();
    while (isNextOp("&&")) {
      consume();
      left = { kind: "binary", op: "&&", left, right: parseEquality() };
    }
    return left;
  };

  const parseEquality = (): Expr => {
    let left = parseUnary();
    while (true) {
      const maybeNext = peek();
      if (e.Option.isSome(maybeNext) && maybeNext.value.kind === "op" && (maybeNext.value.value === "==" || maybeNext.value.value === "!=")) {
        consume();
        left = { kind: "binary", op: maybeNext.value.value, left, right: parseUnary() };
      } else {
        return left;
      }
    }
  };

  const parseUnary = (): Expr => {
    if (isNextOp("!")) {
      consume();
      return { kind: "not", operand: parseUnary() };
    }
    return parsePostfix();
  };

  const parsePostfix = (): Expr => {
    let expr = parsePrimary();
    while (true) {
      if (isNextPunct(".")) {
        consume();
        const prop = consume();
        if (prop.kind !== "ident") throw new Error(`Expected property name after ".", got ${JSON.stringify(prop)}`);
        expr = { kind: "member", object: expr, property: { kind: "literal", value: prop.value } };
      } else if (isNextPunct("[")) {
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
      if (isNextPunct("(")) {
        consume();
        const args: Expr[] = [];
        if (!isNextPunct(")")) {
          args.push(parseOr());
          while (isNextPunct(",")) {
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

type EvalValue = string | number | boolean | ReadonlyArray<EvalValue> | { readonly [key: string]: EvalValue };

type NeedsEntry = {
  readonly result: JobResult;
  readonly outputs: Readonly<Record<string, string>>;
};

interface EvalContext {
  readonly cancelled: boolean;
  readonly ancestorResults: ReadonlyMap<string, JobResult>;
  readonly needs: Readonly<Record<string, NeedsEntry>>;
  readonly inputs: Readonly<Record<string, string | boolean>>;
  readonly github: Readonly<Record<string, string>>;
}

const UnknownArray = e.Schema.Array(e.Schema.Unknown);
const UnknownRecord = e.Schema.Record(e.Schema.String, e.Schema.Unknown);

const toEvalValue = (raw: unknown): EvalValue => {
  const maybeValue = e.Option.fromNullishOr(raw);
  if (e.Option.isNone(maybeValue)) return "";
  const value = maybeValue.value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  const maybeArray = e.Schema.decodeUnknownOption(UnknownArray)(value);
  if (e.Option.isSome(maybeArray)) return maybeArray.value.map((item) => toEvalValue(item));
  const maybeRecord = e.Schema.decodeUnknownOption(UnknownRecord)(value);
  if (e.Option.isSome(maybeRecord)) {
    const record: Record<string, EvalValue> = {};
    for (const [k, v] of Object.entries(maybeRecord.value)) {
      record[k] = toEvalValue(v);
    }
    return record;
  }
  return "";
};

const ghaTruthy = (value: EvalValue): boolean => {
  if (value === false || value === 0 || value === "") return false;
  return true;
};

const ghaEquals = (left: EvalValue, right: EvalValue): boolean => {
  if (typeof left === "string" && typeof right === "string") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
};

const isEvalArray = (value: EvalValue): value is ReadonlyArray<EvalValue> => Array.isArray(value);

const evalAst = (expr: Expr, ctx: EvalContext): EvalValue => {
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
      if (isEvalArray(obj)) {
        const idx = Number(prop);
        return Number.isInteger(idx) ? e.Option.getOrElse(e.Option.fromUndefinedOr(obj[idx]), () => "") : "";
      }
      if (typeof obj === "object") {
        return e.Option.getOrElse(e.Record.get(obj, String(prop)), () => "");
      }
      return "";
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
        const maybeFirstArg = e.Option.fromUndefinedOr(expr.args[0]);
        if (e.Option.isNone(maybeFirstArg)) {
          throw new Error("fromJSON requires one argument");
        }
        const arg = evalAst(maybeFirstArg.value, ctx);
        const parsed = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Unknown))(String(arg));
        return toEvalValue(parsed);
      }
      if (expr.name === "toJSON") {
        const maybeFirstArg = e.Option.fromUndefinedOr(expr.args[0]);
        if (e.Option.isNone(maybeFirstArg)) {
          throw new Error("toJSON requires one argument");
        }
        return JSON.stringify(evalAst(maybeFirstArg.value, ctx));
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
  return e.Option.match(job.maybeIfExpr, {
    onNone: () => ghaTruthy(evalAst(successCheck, ctx)),
    onSome: (ifExpr) => {
      const ast = parseExpression(ifExpr);
      const statusFns = new Set<string>();
      collectStatusFunctions(ast, statusFns);
      const effectiveAst: Expr = statusFns.size > 0 ? ast : { kind: "binary", op: "&&", left: successCheck, right: ast };
      return ghaTruthy(evalAst(effectiveAst, ctx));
    },
  });
};

// ---------------------------------------------------------------------------
// DAG helpers
// ---------------------------------------------------------------------------

const getRequiredMapEntry = <V>(map: ReadonlyMap<string, V>, key: string, label: string): V =>
  e.Option.match(e.Option.fromUndefinedOr(map.get(key)), {
    onNone: () => {
      throw new Error(`Missing ${label} "${key}"`);
    },
    onSome: (value) => value,
  });

const getJobResult = (results: ReadonlyMap<string, JobResult>, jobId: string): e.Option.Option<JobResult> => e.Option.fromUndefinedOr(results.get(jobId));

const getTransitiveAncestors = (jobId: string, byId: ReadonlyMap<string, WorkflowJob>): ReadonlySet<string> => {
  const visited = new Set<string>();
  const maybeStart = e.Option.fromUndefinedOr(byId.get(jobId));
  const stack: Array<string> = e.Option.match(maybeStart, {
    onNone: () => [],
    onSome: (job) => [...job.needs],
  });
  while (stack.length > 0) {
    const maybeDep = e.Option.fromUndefinedOr(stack.pop());
    if (e.Option.isNone(maybeDep)) break;
    const dep = maybeDep.value;
    if (visited.has(dep)) continue;
    visited.add(dep);
    const maybeDepJob = e.Option.fromUndefinedOr(byId.get(dep));
    if (e.Option.isSome(maybeDepJob)) {
      for (const parent of maybeDepJob.value.needs) stack.push(parent);
    }
  }
  return visited;
};

interface SimulationScenario {
  readonly inputs: Readonly<Record<string, string | boolean>>;
  readonly github: Readonly<Record<string, string>>;
  readonly outcomes: Readonly<Record<string, JobResult>>;
  readonly outputs: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly maybeCancelBeforeJob: e.Option.Option<string>;
}

const DEFAULT_SCENARIO: SimulationScenario = {
  inputs: {},
  github: {},
  outcomes: {},
  outputs: {},
  maybeCancelBeforeJob: e.Option.none(),
};

const simulatePipelineDag = (jobs: ReadonlyArray<WorkflowJob>, scenario: SimulationScenario): ReadonlyMap<string, JobResult> => {
  const byId = new Map(jobs.map((job) => [job.id, job] as const));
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
      const job = getRequiredMapEntry(byId, jobId, "workflow job");
      if (!job.needs.every((dep) => results.has(dep))) continue;
      remaining.delete(jobId);
      progressed = true;

      const ancestors = getTransitiveAncestors(jobId, byId);
      const ancestorResults = new Map<string, JobResult>();
      for (const anc of ancestors) {
        ancestorResults.set(anc, getRequiredMapEntry(results, anc, "ancestor result"));
      }

      const needsCtx: Record<string, NeedsEntry> = {};
      for (const dep of job.needs) {
        needsCtx[dep] = {
          result: getRequiredMapEntry(results, dep, "dependency result"),
          outputs: e.Option.getOrElse(e.Record.get(scenario.outputs, dep), () => ({})),
        };
      }

      const cancelled = e.Option.exists(scenario.maybeCancelBeforeJob, (target) => target === jobId);
      const runs = shouldJobRun(job, {
        cancelled,
        ancestorResults,
        needs: needsCtx,
        inputs,
        github,
      });
      const outcome = e.Option.getOrElse(e.Record.get(scenario.outcomes, jobId), () => "success" as const);
      results.set(jobId, runs ? outcome : "skipped");
    }
    if (!progressed) throw new Error(`Cycle detected in workflow DAG: ${[...remaining].join(", ")}`);
  }
  return results;
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("reusable-pipeline.yml DAG invariants", () => {
  const jobs = loadWorkflowJobs();
  const byId = new Map(jobs.map((job) => [job.id, job] as const));

  test("runs strictly in unified build:plan + deploy:plan mode with build-legacy retired", () => {
    expect(byId.has("build-legacy")).toBe(false);
    expect(jobs.map((job) => job.id)).toEqual(["prepare-dependency", "context", "build", "assemble", "read-deploy-plan", "deploy"]);
    expect(getRequiredMapEntry(byId, "read-deploy-plan", "workflow job").needs).toEqual(["context", "assemble"]);
  });

  test("assemble job runs unconditionally on ubuntu-latest with Setup Secrets (phase=build), zero build hooks, minimal permissions, and zero telemetry", () => {
    const assembleJob = getRequiredMapEntry(byId, "assemble", "workflow job");
    expect(assembleJob.maybeRunsOn).toEqual(e.Option.some("ubuntu-latest"));
    expect(assembleJob.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });

    const stepNames = e.Array.getSomes(assembleJob.steps.map((step) => step.maybeName));
    expect(stepNames).toEqual([
      "Checkout Repo",
      "Setup Bun",
      "Install Dependencies",
      "Download Platform Outputs",
      "Setup Secrets",
      "Sequence Deploys",
      "Upload Artifacts",
      "Encode Outputs",
    ]);

    const maybeSetupSecrets = e.Option.fromUndefinedOr(assembleJob.steps.find((step) => e.Option.exists(step.maybeName, (name) => name === "Setup Secrets")));
    expect(e.Option.isSome(maybeSetupSecrets)).toBe(true);
    if (e.Option.isSome(maybeSetupSecrets)) {
      const setupSecrets = maybeSetupSecrets.value;
      expect(setupSecrets.maybeIfExpr).toEqual(e.Option.some("${{ !inputs.prepare_workspace_in_deploy }}"));
      expect(setupSecrets.maybeUses).toEqual(e.Option.some("jive-sh/jive/.github/actions/setup-secrets@main"));
      expect(setupSecrets.withInputs).toEqual({
        secrets: "${{ secrets.SECRETS || toJSON(secrets) }}",
        phase: "build",
        "required-secrets": "${{ toJSON(fromJSON(needs.context.outputs['build-plan']).assembleRequiredSecrets || fromJSON('[]')) }}",
      });

      const maybeRequiredSecretsExpr = e.Record.get(setupSecrets.withInputs, "required-secrets");
      expect(e.Option.isSome(maybeRequiredSecretsExpr)).toBe(true);
      if (e.Option.isSome(maybeRequiredSecretsExpr)) {
        const evalRequiredSecrets = (buildPlanJson: string) =>
          evalAst(parseExpression(maybeRequiredSecretsExpr.value), {
            cancelled: false,
            ancestorResults: new Map(),
            needs: {
              context: {
                result: "success",
                outputs: { "build-plan": buildPlanJson },
              },
            },
            inputs: {},
            github: {},
          });

        expect(
          evalRequiredSecrets(
            '{"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assembleRequiredSecrets":["CONVEX_DEPLOY_KEY"]}',
          ),
        ).toBe('["CONVEX_DEPLOY_KEY"]');
        expect(
          evalRequiredSecrets('{"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel","assembleRequiredSecrets":[]}'),
        ).toBe("[]");
        // Resilience when build-plan lacks assembleRequiredSecrets (e.g. unupdated load-context@main).
        expect(evalRequiredSecrets('{"tasks":[{"id":"base","runsOn":"ubuntu-latest","requiredSecrets":[]}],"ordering":"parallel"}')).toBe("[]");
      }
    }

    for (const step of assembleJob.steps) {
      expect(e.Option.exists(step.maybeRun, (run) => run.includes("jive:cicd:build"))).toBe(false);
      expect(e.Record.has(step.env, "JIVE_BUILD_TARGET")).toBe(false);
    }

    const rawWorkflow = readFileSync(WORKFLOW_PATH, "utf8");
    expect(rawWorkflow).not.toContain("assemble.runsOn");
    expect(rawWorkflow).not.toContain("assemble.requiredSecrets");
    expect(rawWorkflow.toLowerCase()).not.toContain("telemetry");
  });

  test("every job with any conditional direct or transitive ancestor declares a status check function (always/cancelled/failure)", () => {
    for (const job of jobs) {
      const ancestors = getTransitiveAncestors(job.id, byId);
      const conditionalAncestors = [...ancestors].filter((ancId) =>
        e.Option.exists(e.Option.fromUndefinedOr(byId.get(ancId)), (anc) => e.Option.isSome(anc.maybeIfExpr)),
      );
      if (conditionalAncestors.length === 0) continue;

      expect(e.Option.isSome(job.maybeIfExpr), `job "${job.id}" has conditional ancestors [${conditionalAncestors.join(", ")}] and must define if:`).toBe(true);
      if (e.Option.isNone(job.maybeIfExpr)) continue;
      const ast = parseExpression(job.maybeIfExpr.value);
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
      if (e.Option.isNone(job.maybeIfExpr)) continue;
      const ast = parseExpression(job.maybeIfExpr.value);
      const statusFns = new Set<string>();
      collectStatusFunctions(ast, statusFns);
      if (!statusFns.has("always") && !statusFns.has("cancelled")) continue;

      const checkedDeps = new Set<string>();
      collectNeedsResultDeps(ast, checkedDeps);
      for (const dep of job.needs) {
        expect(checkedDeps.has(dep), `job "${job.id}" uses always()/cancelled() and needs "${dep}", so its if: must explicitly check needs.${dep}.result`).toBe(
          true,
        );
      }
    }
  });

  test("no job using always() or cancelled() can run when any direct dependency failed or was cancelled", () => {
    const contextVariants: ReadonlyArray<{
      readonly label: string;
      readonly prepareWorkspaceInDeploy: boolean;
    }> = [
      { label: "standard", prepareWorkspaceInDeploy: false },
      { label: "deferred", prepareWorkspaceInDeploy: true },
    ];

    for (const job of jobs) {
      if (e.Option.isNone(job.maybeIfExpr)) continue;
      const ast = parseExpression(job.maybeIfExpr.value);
      const statusFns = new Set<string>();
      collectStatusFunctions(ast, statusFns);
      if (!statusFns.has("always") && !statusFns.has("cancelled")) continue;

      for (const variant of contextVariants) {
        for (const badDep of job.needs) {
          for (const badResult of ["failure", "cancelled"] as const) {
            const needs: Record<string, NeedsEntry> = {};
            const ancestorResults = new Map<string, JobResult>();
            for (const dep of job.needs) {
              const result: JobResult = dep === badDep ? badResult : "success";
              ancestorResults.set(dep, result);
              needs[dep] = {
                result,
                outputs: dep === "context" ? { "has-build-tasks": "true" } : dep === "read-deploy-plan" ? { "will-deploy": "true" } : {},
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
            expect(runs, `job "${job.id}" (${variant.label}) must not run when needs.${badDep}.result == '${badResult}'`).toBe(false);
          }
        }
      }
    }
  });
});

describe("reusable-pipeline.yml deploy & end-to-end DAG evaluation", () => {
  const jobs = loadWorkflowJobs();
  const deployJob = e.Option.match(e.Option.fromUndefinedOr(jobs.find((j) => j.id === "deploy")), {
    onNone: () => {
      throw new Error('Workflow must define a "deploy" job');
    },
    onSome: (job) => job,
  });

  test("(a) unified plan mode (build=success, assemble=success, read-deploy-plan=success, will-deploy=true) runs deploy", () => {
    const results = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(results, "context")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "build")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "assemble")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "read-deploy-plan")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "deploy")).toEqual(e.Option.some("success"));
  });

  test("(a2) empty build plan (has-build-tasks=false) skips build, assemble, read-deploy-plan, and deploy cleanly", () => {
    const results = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outputs: {
        context: { "has-build-tasks": "false" },
      },
    });
    expect(getJobResult(results, "context")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "build")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "assemble")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "deploy")).toEqual(e.Option.some("skipped"));
  });

  test("(b) prepare_workspace_in_deploy=true on main skips build and still runs assemble, read-deploy-plan, and deploy", () => {
    const results = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      inputs: { prepare_workspace_in_deploy: true },
      github: { event_name: "push", ref: "refs/heads/main", ref_name: "main" },
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(results, "build")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "assemble")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "read-deploy-plan")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "deploy")).toEqual(e.Option.some("success"));
  });

  test("(b2) will-deploy=false skips deploy", () => {
    const results = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "false" },
      },
    });
    expect(getJobResult(results, "read-deploy-plan")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "deploy")).toEqual(e.Option.some("skipped"));
  });

  test("(c) failed build, assemble, context, or read-deploy-plan never runs deploy", () => {
    const failedBuild = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outcomes: { build: "failure" },
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(failedBuild, "assemble")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(failedBuild, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(failedBuild, "deploy")).toEqual(e.Option.some("skipped"));

    const failedAssemble = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outcomes: { assemble: "failure" },
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(failedAssemble, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(failedAssemble, "deploy")).toEqual(e.Option.some("skipped"));

    const failedReadDeployPlan = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outcomes: { "read-deploy-plan": "failure" },
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(failedReadDeployPlan, "deploy")).toEqual(e.Option.some("skipped"));

    const failedContext = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      outcomes: { context: "failure" },
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(failedContext, "build")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(failedContext, "assemble")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(failedContext, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(failedContext, "deploy")).toEqual(e.Option.some("skipped"));
  });

  test("(d) cancelled workflow prevents deploy, read-deploy-plan, and assemble from running", () => {
    const cancelledBeforeDeploy = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      maybeCancelBeforeJob: e.Option.some("deploy"),
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(cancelledBeforeDeploy, "read-deploy-plan")).toEqual(e.Option.some("success"));
    expect(getJobResult(cancelledBeforeDeploy, "deploy")).toEqual(e.Option.some("skipped"));

    const cancelledBeforeReadPlan = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      maybeCancelBeforeJob: e.Option.some("read-deploy-plan"),
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(cancelledBeforeReadPlan, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(cancelledBeforeReadPlan, "deploy")).toEqual(e.Option.some("skipped"));

    const cancelledBeforeAssemble = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      maybeCancelBeforeJob: e.Option.some("assemble"),
      outputs: {
        context: { "has-build-tasks": "true" },
        "read-deploy-plan": { "will-deploy": "true" },
      },
    });
    expect(getJobResult(cancelledBeforeAssemble, "assemble")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(cancelledBeforeAssemble, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(cancelledBeforeAssemble, "deploy")).toEqual(e.Option.some("skipped"));
  });

  test("prepare-dependency dispatch skips context and all downstream jobs", () => {
    const results = simulatePipelineDag(jobs, {
      ...DEFAULT_SCENARIO,
      inputs: { package: "@jive-sh/jive", version: "0.20.0", expected_head: "deadbeef" },
      github: { event_name: "workflow_dispatch", ref: "refs/heads/main", ref_name: "main" },
    });
    expect(getJobResult(results, "prepare-dependency")).toEqual(e.Option.some("success"));
    expect(getJobResult(results, "context")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "build")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "assemble")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "read-deploy-plan")).toEqual(e.Option.some("skipped"));
    expect(getJobResult(results, "deploy")).toEqual(e.Option.some("skipped"));
  });

  test("deploy condition directly enforces prepare_workspace_in_deploy main-branch guard", () => {
    const runsOnPr = shouldJobRun(deployJob, {
      cancelled: false,
      ancestorResults: new Map([
        ["context", "success"],
        ["build", "skipped"],
        ["assemble", "success"],
        ["read-deploy-plan", "success"],
      ]),
      needs: {
        context: { result: "success", outputs: {} },
        "read-deploy-plan": { result: "success", outputs: { "will-deploy": "true" } },
      },
      inputs: { prepare_workspace_in_deploy: true },
      github: { event_name: "pull_request", ref: "refs/pull/1/merge" },
    });
    expect(runsOnPr).toBe(false);
  });
});
