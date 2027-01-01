import { describe, expect, test } from "bun:test";
import * as e from "effect";
import { BadPreconditionsError } from "@/errors";
import { JiveServerRefused } from "@/modules/jive-server/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import type { ConfirmedRemoval, DisconnectAccess, DisconnectOperations, RemovalAccount, RemovalPreview, RemovalResult } from "./disconnect-operations";
import { reviewDisconnect } from "./review-disconnect";
import { ParsedDisconnectArgs } from "./schema-args";

const session = { sessionToken: "private-session", expiresAt: 42 };
const organization = "acme";
const installation = { connector: "maple", mount: "mapleMount" };
const target = { kind: "connector", connector: "maple" } as const;
const scope = { organization, target, ...installation };
const packageName = "jive-connector-maple";
const access: DisconnectAccess = {
  session,
  callerKind: "user",
  organizations: [organization],
  catalog: { organization, canManage: true, connectors: [installation] },
};
const prod: RemovalAccount = {
  ...installation,
  connectionId: "mapleMount:c1",
  id: "prod",
  ref: "maple.prod",
  account: { id: "private-id", name: "Primary" },
  usedBy: [],
};
const stage: RemovalAccount = {
  ...installation,
  connectionId: "mapleMount:c2",
  id: "stage",
  ref: "maple.stage",
  account: { id: "second-id", name: "Staging" },
  usedBy: [],
};
const ids = [prod.connectionId, stage.connectionId];
const dependencies = { workflows: [], repositories: [], declaredResources: [] };
const preview: RemovalPreview = {
  ...scope,
  status: "preview",
  accounts: [prod, stage],
  confirmedConnectionIds: [...ids].reverse(),
  willUninstall: true,
  packageName,
  dependencies,
  blocked: false,
};
const empty = { ...preview, accounts: [], confirmedConnectionIds: [] };
const confirmation = { organization, session, target, expectedMount: installation.mount, expectedPackageName: packageName, expectedConnectionIds: ids };
const pending = { status: "uninstalling", package: packageName, repository: "private-repo", commit: "private-commit", alreadyPending: false } as const;
const success = { ...scope, status: "disconnected", disconnected: [stage, prod], connectionIds: ids, uninstall: pending } as const;
const reason = "private-session\n\u001b[2Jprivate-error";
const refused = { status: "refused", reason } as const;
const changed = {
  ...scope,
  status: "account_set_changed",
  expectedConnectionIds: ids,
  currentConnectionIds: [stage.connectionId],
  currentAccounts: [stage],
  reason,
} as const;
const moved = {
  organization,
  target,
  status: "installation_changed",
  expectedMount: installation.mount,
  expectedPackageName: packageName,
  currentMount: "replacement",
  currentPackageName: packageName,
  reason,
} as const;
const partial = {
  ...scope,
  status: "partial_failure",
  disconnected: [prod],
  remainingConnectionIds: [stage.connectionId],
  failedStep: "disconnect_account",
  failedConnectionId: e.Option.some(stage.connectionId),
  reason,
} as const;
const uninstallFailed = {
  ...scope,
  status: "partial_failure",
  disconnected: [prod, stage],
  remainingConnectionIds: [],
  failedStep: "uninstall",
  failedConnectionId: e.Option.none<string>(),
  reason,
} as const;
const nickname = { kind: "account", connector: "maple", id: "prod" } as const;
const single = { ...preview, target: nickname, accounts: [prod], confirmedConnectionIds: [prod.connectionId], willUninstall: false };
const singleSuccess = {
  ...success,
  target: nickname,
  disconnected: [prod],
  connectionIds: [prod.connectionId],
  uninstall: { status: "not_requested" },
} as const;
const warning = "Warning: This will uninstall maple from acme.\n";
const display = "Accounts to disconnect\n  maple.prod — Primary\n  maple.stage — Staging\n" + warning;
const question = "Uninstall connector? [y/N]";

interface Scenario {
  readonly args: Parameters<typeof reviewDisconnect>[0]["args"];
  readonly before: e.Option.Option<DisconnectAccess>;
  readonly after: e.Option.Option<DisconnectAccess>;
  readonly preview: RemovalPreview | typeof refused;
  readonly reply: RemovalResult;
  readonly answer: string;
  readonly fail: "none" | "access" | "preview" | "write" | "interrupt" | "terminal" | "execute";
  readonly duringDisplay: () => void;
}

const defaults: Scenario = {
  args: ParsedDisconnectArgs.Connector({ connector: "maple", yes: false }),
  before: e.Option.some(access),
  after: e.Option.some(access),
  preview,
  reply: success,
  answer: "yes",
  fail: "none",
  duringDisplay: () => {},
};

async function run(scenario: Scenario) {
  const events: Array<string> = [];
  const shown: Array<string> = [];
  const actions: Array<ConfirmedRemoval> = [];
  const previews: Array<Parameters<DisconnectOperations["preview"]>[0]> = [];
  const failure = new JiveServerRefused({ call: "private-call", reason });
  const operations: DisconnectOperations = {
    *access(name) {
      expect(name).toBe(organization);
      const maybeAccess = events.length === 0 ? scenario.before : scenario.after;
      events.push("access");
      if (scenario.fail === "access") return yield* failure;
      return maybeAccess;
    },
    *preview(input) {
      previews.push(input);
      events.push("preview");
      if (scenario.fail === "preview") return yield* failure;
      return scenario.preview;
    },
    *execute(input) {
      events.push("execute");
      actions.push(input);
      if (scenario.fail === "execute") return yield* failure;
      return scenario.reply;
    },
  };
  const terminal = e.Terminal.make({
    columns: e.Effect.succeed(80),
    rows: e.Effect.succeed(24),
    size: e.Effect.die("unexpected resize"),
    readInput: e.Effect.die("unexpected input"),
    readLine: e.Effect.die("unexpected line"),
    display: (text) =>
      e.Effect.gen(function* () {
        events.push("display");
        if (scenario.fail === "write") return yield* e.Effect.fail(e.PlatformError.badArgument({ module: "Terminal", method: "display" }));
        shown.push(text);
        scenario.duringDisplay();
      }),
  });
  const prompt = TerminalPromptImpl.mockLayer({
    *ask(text) {
      events.push("ask");
      shown.push(text);
      if (scenario.fail === "interrupt") return yield* e.Effect.interrupt;
      if (scenario.fail === "terminal") return yield* new NoTerminalToAsk();
      return scenario.answer;
    },
  });
  const { args } = scenario;
  const exit = await e.Effect.runPromiseExit(
    e.pipe(
      e.Effect.gen(() => reviewDisconnect({ organization, args, operations })),
      e.Effect.provide(prompt),
      e.Effect.provideService(e.Terminal.Terminal, terminal),
    ),
  );
  const maybeError = e.Exit.findErrorOption(exit);
  const message = e.Option.match(maybeError, {
    onNone: () => "",
    onSome: (error) => (error instanceof BadPreconditionsError ? error.cause + " " + error.fix : ""),
  });
  expect(JSON.stringify({ shown, exit, message })).not.toMatch(/private-|second-id|mapleMount:c[12]|jive_org_|\\u001b/);
  return { events, shown, actions, previews, exit, message };
}

const yes = ParsedDisconnectArgs.Connector({ connector: "maple", yes: true });
const account = ParsedDisconnectArgs.Account({ connector: "maple", id: "prod" });

describe("reviewed connector removal", () => {
  test("binds the one action to the displayed order even if the preview changes during output", async () => {
    const mutable = structuredClone({ ...preview, accounts: [prod, stage], confirmedConnectionIds: [...ids] });
    const result = await run({
      ...defaults,
      preview: mutable,
      duringDisplay: () => {
        mutable.mount = "replacement";
        mutable.packageName = "another-package";
        mutable.accounts.splice(0);
        mutable.confirmedConnectionIds.splice(0);
      },
    });
    expect(result.events).toEqual(["access", "preview", "display", "ask", "access", "execute"]);
    expect(result.previews).toEqual([{ organization, session, target }]);
    expect(result.shown).toEqual([display, question]);
    expect(result.actions).toEqual([confirmation]);
    expect(result.exit).toEqual(e.Exit.succeed("Disconnected all reviewed accounts. The uninstall is pending."));
  });

  test.each([{ connector: "mapleMount" }, { connector: packageName }, { connector: "MAPLE" }])("accepts $connector", async ({ connector }) => {
    const requested = { ...target, connector };
    const result = await run({
      ...defaults,
      args: ParsedDisconnectArgs.Connector({ connector, yes: true }),
      preview: { ...preview, target: requested },
      reply: { ...success, target: requested },
    });
    expect(result.shown).toEqual([display]);
    expect(result.actions).toEqual([{ ...confirmation, target: requested }]);
    expect(e.Exit.isSuccess(result.exit)).toBe(true);
  });

  test("nickname removes only the requested account without an uninstall or prompt", async () => {
    const result = await run({ ...defaults, args: account, preview: single, reply: singleSuccess });
    expect(result.events).toEqual(["access", "preview", "access", "execute"]);
    expect(result.shown).toEqual([]);
    expect(result.actions).toEqual([{ ...confirmation, target: nickname, expectedConnectionIds: [prod.connectionId] }]);
    expect(result.exit).toEqual(e.Exit.succeed("Disconnected the selected account. The connector remains installed."));
  });

  test.each([{ answer: "" }, { answer: "no" }, { answer: "maybe" }])("declines '$answer' without executing", async ({ answer }) => {
    const result = await run({ ...defaults, answer });
    expect(result.events).toEqual(["access", "preview", "display", "ask"]);
    expect(result.actions).toEqual([]);
    expect(result.exit).toEqual(e.Exit.succeed("Cancelled. No accounts or connectors were removed."));
  });

  const cancellations: Array<Scenario> = [
    { ...defaults, fail: "interrupt" },
    { ...defaults, fail: "terminal" },
    { ...defaults, fail: "write" },
    { ...defaults, fail: "write", args: yes },
  ];
  test.each(cancellations)("stops on $fail before execution", async (scenario) => {
    const result = await run(scenario);
    expect(result.actions).toEqual([]);
    expect(e.Exit.isFailure(result.exit)).toBe(true);
    if (scenario.fail === "write") expect(result.events).toEqual(["access", "preview", "display"]);
    if (scenario.fail === "interrupt") expect(e.Exit.hasInterrupts(result.exit)).toBe(true);
  });

  test("uses safe labels and withholds session credentials and raw error details", async () => {
    const accounts = [
      { ...prod, account: { ...prod.account, name: "A\r\n\u001b[2J\u202eB" } },
      { ...stage, account: { ...stage.account, name: "private-session jive_org_private" } },
    ];
    const result = await run({ ...defaults, args: yes, preview: { ...preview, accounts }, reply: refused });
    expect(result.shown).toEqual(["Accounts to disconnect\n  maple.prod — A���[2J�B\n  maple.stage — [redacted]\n" + warning]);
    expect(result.message).toContain("refused");
  });

  test.each([
    { name: "signed out", value: e.Option.none<DisconnectAccess>() },
    { name: "CI", value: e.Option.some<DisconnectAccess>({ ...access, callerKind: "ci" }) },
    { name: "missing membership", value: e.Option.some({ ...access, organizations: ["other"] }) },
    { name: "member without permission", value: e.Option.some({ ...access, catalog: { ...access.catalog, canManage: false } }) },
    { name: "wrong organization", value: e.Option.some({ ...access, catalog: { ...access.catalog, organization: "other" } }) },
    { name: "missing installation", value: e.Option.some({ ...access, catalog: { ...access.catalog, connectors: [] } }) },
    { name: "ambiguous installation", value: e.Option.some({ ...access, catalog: { ...access.catalog, connectors: [installation, installation] } }) },
  ])("checks $name before both operations", async ({ value }) => {
    const before = await run({ ...defaults, before: value });
    expect(before.events).toEqual(["access"]);
    expect(before.message).not.toBe("");
    const after = await run({ ...defaults, after: value });
    expect(after.events).toEqual(["access", "preview", "display", "ask", "access"]);
    expect(after.message).not.toBe("");
  });

  test.each([
    { name: "session", after: { ...access, session: { ...session, sessionToken: "private-replacement" } } },
    { name: "mount", after: { ...access, catalog: { ...access.catalog, connectors: [{ ...installation, mount: "newMount" }] } } },
  ])("refuses a changed $name even with --yes and zero accounts", async ({ after }) => {
    const result = await run({ ...defaults, args: yes, preview: empty, after: e.Option.some(after) });
    expect(result.events).toEqual(["access", "preview", "display", "access"]);
    expect(result.message).not.toBe("");
  });

  const lostReplies: Array<Scenario> = [
    { ...defaults, fail: "access" },
    { ...defaults, fail: "preview" },
  ];
  test.each(lostReplies)("stops on a lost $fail reply", async (scenario) => {
    const result = await run(scenario);
    expect(result.actions).toEqual([]);
    expect(result.shown).toEqual([]);
    expect(result.message).not.toBe("");
  });

  const invalidPreviews: Array<Scenario & { readonly name: string }> = [
    { ...defaults, name: "refusal", preview: refused },
    { ...defaults, name: "organization", preview: { ...preview, organization: "elsewhere" } },
    { ...defaults, name: "target", preview: { ...preview, target: { ...target, connector: "other" } } },
    { ...defaults, name: "kind", preview: { ...preview, target: nickname } },
    { ...defaults, name: "canonical system", preview: { ...empty, connector: "other", packageName: "jive-connector-other" } },
    { ...defaults, name: "mount", preview: { ...empty, mount: "otherMount" } },
    { ...defaults, name: "package", preview: { ...empty, packageName: "other-package" } },
    { ...defaults, name: "uninstall omitted", preview: { ...preview, willUninstall: false } },
    { ...defaults, name: "unrequested uninstall", args: account, preview: { ...single, willUninstall: true } },
    { ...defaults, name: "empty nickname", args: account, preview: { ...single, accounts: [], confirmedConnectionIds: [] } },
    { ...defaults, name: "wrong nickname", args: account, preview: { ...single, accounts: [stage], confirmedConnectionIds: [stage.connectionId] } },
    { ...defaults, name: "extra nickname", args: account, preview: { ...single, accounts: [prod, stage], confirmedConnectionIds: ids } },
    { ...defaults, name: "changed nickname target", args: account, preview: { ...single, target: { ...nickname, id: "stage" } } },
    { ...defaults, name: "extra ID", preview: { ...preview, confirmedConnectionIds: [...ids, "mapleMount:c3"] } },
    { ...defaults, name: "missing ID", preview: { ...preview, confirmedConnectionIds: [prod.connectionId] } },
    { ...defaults, name: "duplicate confirmed IDs", preview: { ...preview, confirmedConnectionIds: [prod.connectionId, prod.connectionId] } },
    { ...defaults, name: "duplicate displayed IDs", preview: { ...preview, accounts: [prod, { ...stage, connectionId: prod.connectionId }] } },
    { ...defaults, name: "duplicate labels", preview: { ...preview, accounts: [prod, { ...prod, connectionId: stage.connectionId }] } },
    { ...defaults, name: "mismatched display", preview: { ...preview, accounts: [prod, { ...stage, ref: "other.stage" }] } },
    { ...defaults, name: "foreign account", preview: { ...preview, accounts: [prod, { ...stage, connector: "other" }] } },
    { ...defaults, name: "foreign mount", preview: { ...preview, accounts: [prod, { ...stage, mount: "other" }] } },
    { ...defaults, name: "foreign ID", preview: { ...preview, accounts: [{ ...prod, connectionId: "other:c1" }], confirmedConnectionIds: ["other:c1"] } },
    { ...defaults, name: "empty ID", preview: { ...preview, accounts: [{ ...prod, connectionId: "" }], confirmedConnectionIds: [""] } },
    { ...defaults, name: "blocked", preview: { ...preview, blocked: true } },
    { ...defaults, name: "workflow", preview: { ...preview, dependencies: { ...dependencies, workflows: [{ workflow: "private-workflow" }] } } },
    { ...defaults, name: "repository", preview: { ...preview, dependencies: { ...dependencies, repositories: [{ repository: "private-repo" }] } } },
    { ...defaults, name: "resource", preview: { ...empty, dependencies: { ...dependencies, declaredResources: [{ id: "private-resource" }] } } },
    { ...defaults, name: "account usage", args: account, preview: { ...single, accounts: [{ ...prod, usedBy: ["private-use"] }] } },
  ];
  test.each(invalidPreviews)("rejects $name before display or action", async (scenario) => {
    const result = await run(scenario);
    expect(result.events).toEqual(["access", "preview"]);
    expect(result.message).not.toBe("");
  });

  test.each([
    { name: "mount", reply: moved },
    { name: "package", reply: { ...moved, currentMount: installation.mount, currentPackageName: "replacement" } },
  ])("binds empty --yes removal to the original $name without a retry", async ({ reply }) => {
    const result = await run({ ...defaults, args: yes, preview: empty, reply });
    expect(result.shown).toEqual(["No accounts to disconnect\n" + warning]);
    expect(result.actions).toEqual([{ ...confirmation, expectedConnectionIds: [] }]);
    expect(result.message).toContain("installation changed");
    expect(result.message).toContain("fresh preview");
  });

  const outcomes: Array<{ name: string; reply: RemovalResult; text: string }> = [
    { name: "refused action", reply: refused, text: "refused" },
    { name: "account change", reply: changed, text: "accounts changed" },
    {
      name: "new dependency",
      reply: { ...scope, status: "blocked_by_dependencies", reason, dependencies: { ...dependencies, workflows: [{ workflow: "private-workflow" }] } },
      text: "depends on",
    },
    {
      name: "second account failed",
      reply: { ...partial, disconnected: [{ ...prod, account: { ...prod.account, name: reason } }] },
      text: "Disconnected maple.prod. Jive could not confirm the disconnect for maple.stage. Check these accounts: maple.stage. Uninstall did not start.",
    },
    { name: "uninstall failed", reply: uninstallFailed, text: "Disconnected maple.prod, maple.stage. Jive could not confirm the uninstall." },
  ];
  test.each(outcomes)("reports $name without replay", async ({ reply, text }) => {
    const result = await run({ ...defaults, args: yes, reply });
    expect(result.events).toEqual(["access", "preview", "display", "access", "execute"]);
    expect(result.actions).toEqual([confirmation]);
    expect(result.message).toContain(text);
    expect(result.message).toContain("fresh preview");
    expect(e.Exit.isFailure(result.exit)).toBe(true);
  });

  const malformed: Array<Scenario & { name: string }> = [
    { ...defaults, name: "lost reply", fail: "execute" },
    { ...defaults, name: "different organization", reply: { ...success, organization: "elsewhere" } },
    { ...defaults, name: "different target", reply: { ...success, target: nickname } },
    { ...defaults, name: "different connector", reply: { ...success, connector: "other" } },
    { ...defaults, name: "different mount", reply: { ...success, mount: "other" } },
    { ...defaults, name: "foreign account", reply: { ...success, disconnected: [prod, { ...stage, account: prod.account }] } },
    { ...defaults, name: "incomplete removal", reply: { ...success, disconnected: [prod] } },
    { ...defaults, name: "duplicate removals", reply: { ...success, disconnected: [prod, prod] } },
    { ...defaults, name: "duplicate receipt", reply: { ...success, connectionIds: [prod.connectionId, prod.connectionId] } },
    { ...defaults, name: "unrequested uninstall", args: account, preview: single, reply: { ...singleSuccess, uninstall: pending } },
    { ...defaults, name: "missing uninstall", reply: { ...success, uninstall: { status: "not_requested" } } },
    { ...defaults, name: "different package", reply: { ...success, uninstall: { ...pending, package: "other" } } },
    { ...defaults, name: "empty commit", reply: { ...success, uninstall: { ...pending, commit: "" } } },
    { ...defaults, name: "same installation", reply: { ...moved, currentMount: installation.mount } },
    { ...defaults, name: "wrong expected package", reply: { ...moved, expectedPackageName: "other" } },
    { ...defaults, name: "wrong expected IDs", reply: { ...changed, expectedConnectionIds: [] } },
    { ...defaults, name: "wrong current IDs", reply: { ...changed, currentConnectionIds: [] } },
    { ...defaults, name: "unchanged accounts", reply: { ...changed, currentConnectionIds: ids, currentAccounts: [prod, stage] } },
    { ...defaults, name: "empty blockers", reply: { ...scope, status: "blocked_by_dependencies", reason, dependencies } },
    { ...defaults, name: "unconfirmed partial removal", reply: { ...partial, disconnected: [] } },
    { ...defaults, name: "unreported account", reply: { ...partial, remainingConnectionIds: [] } },
    { ...defaults, name: "overlapping partition", reply: { ...partial, remainingConnectionIds: [prod.connectionId] } },
    { ...defaults, name: "extra outstanding account", reply: { ...partial, remainingConnectionIds: [...ids, "unexpected"] } },
    { ...defaults, name: "unexpected account", reply: { ...partial, remainingConnectionIds: ["other"], failedConnectionId: e.Option.some("other") } },
    { ...defaults, name: "duplicate outstanding account", reply: { ...partial, remainingConnectionIds: [stage.connectionId, stage.connectionId] } },
    { ...defaults, name: "duplicate disconnected account", reply: { ...uninstallFailed, disconnected: [prod, prod] } },
    { ...defaults, name: "failed account already removed", reply: { ...partial, failedConnectionId: e.Option.some(prod.connectionId) } },
    { ...defaults, name: "missing failed account", reply: { ...partial, failedConnectionId: e.Option.none() } },
    { ...defaults, name: "uninstall while accounts remain", reply: { ...uninstallFailed, disconnected: [prod], remainingConnectionIds: [stage.connectionId] } },
    { ...defaults, name: "uninstall with a failed account", reply: { ...uninstallFailed, failedConnectionId: e.Option.some(prod.connectionId) } },
    { ...defaults, name: "uninstall on nickname", args: account, preview: single, reply: { ...uninstallFailed, target: nickname, disconnected: [prod] } },
  ];
  test.each(malformed)("reports uncertainty for $name and never retries", async (scenario) => {
    const result = await run(scenario);
    expect(result.actions).toHaveLength(1);
    expect(result.previews).toHaveLength(1);
    expect(result.message).toContain("Some changes may have taken effect.");
    expect(result.message).toContain("fresh preview");
    expect(result.message).not.toContain("Disconnected");
    expect(e.Exit.isFailure(result.exit)).toBe(true);
  });

  const uninstalls: Array<{ name: string; uninstall: Extract<RemovalResult, { status: "disconnected" }>["uninstall"]; text: string }> = [
    { name: "already pending", uninstall: { ...pending, alreadyPending: true }, text: "The uninstall was already pending." },
    {
      name: "committed",
      uninstall: { ...pending, status: "committed" },
      text: "The uninstall was committed. Check deployment before assuming the connector is gone.",
    },
    { name: "already absent", uninstall: { status: "not_installed", package: packageName }, text: "The connector was already absent." },
  ];
  test.each(uninstalls)("distinguishes $name with no accounts", async ({ uninstall, text }) => {
    const result = await run({ ...defaults, preview: empty, reply: { ...success, disconnected: [], connectionIds: [], uninstall } });
    expect(result.shown).toEqual(["No accounts to disconnect\n" + warning, question]);
    expect(result.actions).toEqual([{ ...confirmation, expectedConnectionIds: [] }]);
    expect(result.exit).toEqual(e.Exit.succeed("No accounts needed disconnecting. " + text));
  });
});
