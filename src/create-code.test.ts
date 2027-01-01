import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as e from "effect";
import { BunServices } from "@effect/platform-bun";
import { Cli, OSPlatformImpl } from "jive-abstract-library";
import { CreateInput, JiveAccount, encodeTemplate, type AbstractCreate, type AfterTemplateInput } from "jive-abstract-abstraction";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { BadArgumentError, BadPreconditionsError } from "@/errors";
import { AbstractCreateCodeImpl } from "@/modules/abstract-create-code/impl";
import { AbstractCreateCodeUnavailable } from "@/modules/abstract-create-code/interface";
import { AbstractsImpl } from "@/modules/abstracts/impl";
import { AbstractSource, type Abstract } from "@/modules/abstracts/interface";
import { OrganizationsImpl } from "@/modules/organizations/impl";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { DaemonDidNotAnswer, DaemonRefused } from "@/modules/daemon-client/interface";
import type { OrganizationRepositoryRequest, RepositorySelection } from "@/modules/organizations/repository";
import { OrganizationNotCreated } from "@/modules/organizations/interface";
import { TerminalPromptImpl } from "@/modules/prompt/impl";
import { NoTerminalToAsk } from "@/modules/prompt/interface";
import { ModulesLayer } from "@/modules/runtime";
import { ToolStateImpl } from "@/modules/tool-state/impl";
import { NotInWorkspaceError } from "@/modules/tool-state/interface";
import { jive } from "@/program";
import { badPreconditions } from "@/test-refusal";

/**
 * `jive create` run in this process against an abstract whose create code is a fake loaded through the create-code
 * loader: a license choice its template replaces, a copyright holder only its hook uses, and a hook that writes LICENSE.
 * The abstract, the workspace and the person's answers are fakes too; the files are written to a scratch workspace.
 */

const scratch = path.join(import.meta.dir, "..", "node_modules", ".cache", "create-code-test");
mkdirSync(scratch, { recursive: true });
const workspaceRoot = mkdtempSync(path.join(scratch, "workspace-"));
// Keep pkg create's local repository choice inside this fixture, independent of the enclosing checkout.
Bun.spawnSync(["git", "init", "-q"], { cwd: workspaceRoot });
afterAll(() => rmSync(workspaceRoot, { recursive: true, force: true }));

const replacements = { "example-widget": "packageName", MIT: "license" };
const abstract: Abstract = {
  name: "jive-abstract-widget",
  version: "2.0.0",
  replacements,
  templateFiles: encodeTemplate({
    files: [{ path: "package.json", contents: `${e.Formatter.formatJson({ name: "example-widget", license: "MIT" }, { space: 2 })}\n` }],
    replacements,
  }).files,
  hasEntrypoint: true,
  source: AbstractSource.Workspace({ directory: path.join(workspaceRoot, "packages", "jive-abstract-widget", "dist", "base") }),
};

/** What one run saw: how often the options were computed, what the prompt was asked, and each hook call. */
let optionLists: number;
let choicesAsked: Array<{ readonly question: string; readonly options: ReadonlyArray<string> }>;
let hookCalls: Array<AfterTemplateInput & { readonly manifestWritten: boolean }>;
beforeEach(() => {
  optionLists = 0;
  choicesAsked = [];
  hookCalls = [];
});

interface CreateParts {
  readonly options: () => e.Effect.fn.Return<ReadonlyArray<string>, string>;
  /** What the hook does, given its call. */
  readonly afterTemplate: (input: AfterTemplateInput) => e.Effect.fn.Return<void, string, JiveAccount | e.FileSystem.FileSystem>;
}
const LICENSED: CreateParts = {
  *options() {
    optionLists++;
    return ["MIT", "Apache-2.0"];
  },
  *afterTemplate({ packageDirectory, inputs }) {
    const { license, holder } = yield* e.Effect.mapError(decodeInputs(inputs), ({ message }) => message);
    yield* e.pipe(
      (yield* e.FileSystem.FileSystem).writeFileString(path.join(packageDirectory, "LICENSE"), `${license} License, Copyright ${holder}\n`),
      e.Effect.mapError(({ message }) => message),
    );
  },
};
const decodeInputs = e.Schema.decodeUnknownEffect(e.Schema.Struct({ license: e.Schema.String, holder: e.Schema.String }));

function licensedCreate({ options, afterTemplate }: CreateParts = LICENSED): AbstractCreate {
  return {
    inputs: { license: CreateInput.Choice({ options }), holder: CreateInput.FreeText() },
    *afterTemplate(input) {
      hookCalls.push({ ...input, manifestWritten: existsSync(path.join(input.packageDirectory, "package.json")) });
      yield* afterTemplate(input);
    },
  };
}

const pickApache = TerminalPromptImpl.mockLayer({
  *choose(input: { readonly question: string; readonly options: ReadonlyArray<string> }) {
    choicesAsked.push(input);
    return e.Option.some("Apache-2.0");
  },
});

interface CreateRun {
  readonly args: ReadonlyArray<string>;
  readonly kind: "organization" | "widget";
  readonly createCode: e.Effect.Effect<e.Option.Option<AbstractCreate>, AbstractCreateCodeUnavailable>;
  readonly prompt: ReturnType<typeof TerminalPromptImpl.mockLayer>;
  readonly organizations: ReturnType<typeof OrganizationsImpl.mockLayer>;
  readonly daemon: ReturnType<typeof DaemonClientImpl.mockLayer>;
  /** `--repository`'s value; none leaves the flag out. */
  readonly maybeRepository: e.Option.Option<string>;
}
const WIDGET: Omit<CreateRun, "args" | "createCode"> = {
  kind: "widget",
  prompt: pickApache,
  organizations: OrganizationsImpl.mockLayer({}),
  daemon: DaemonClientImpl.mockLayer({}),
  maybeRepository: e.Option.some("acme/widgets"),
};

/** Runs `jive create <kind> <args>` the way the entrypoint does, with the abstract, its create code and the prompt replaced. */
async function create(input: CreateRun, maybeRoot = e.Option.some(workspaceRoot)) {
  const repositoryFlag = e.Option.match(input.maybeRepository, { onNone: () => [], onSome: (repository) => ["--repository", repository] });
  const logs: Array<string> = [];
  const exit = await e.Effect.runPromise(
    e.pipe(
      Cli.run(jive, { version: "0.0.0-test" }),
      e.Effect.provide(
        e.Logger.layer([
          e.Logger.make(({ message }) => {
            logs.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
          }),
        ]),
      ),
      e.Effect.provide(
        AbstractCreateCodeImpl.mockLayer({
          *load() {
            return yield* input.createCode;
          },
        }),
      ),
      e.Effect.provide(
        AbstractsImpl.mockLayer({
          *getWorkspaceBuild({ name }) {
            return e.Option.some({ ...abstract, name });
          },
        }),
      ),
      e.Effect.provide(
        ToolStateImpl.mockLayer({
          *assertInWorkspace() {
            if (e.Option.isNone(maybeRoot)) return yield* new NotInWorkspaceError({ path: workspaceRoot });
            return { workspaceRoot: maybeRoot.value };
          },
        }),
      ),
      e.Effect.provide(input.prompt),
      e.Effect.provide(input.organizations),
      e.Effect.provide(input.daemon),
      e.Effect.provide(ModulesLayer),
      e.Effect.provide(OSPlatformImpl.Layer),
      e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(["create", input.kind, ...input.args, ...repositoryFlag]) })),
      e.Effect.provide(BunServices.layer),
      e.Effect.exit,
    ),
  );
  return { exit, logs, maybeError: e.Exit.findErrorOption(exit) };
}

const withCreateCode = (createCode: AbstractCreate) => e.Effect.succeed(e.Option.some(createCode));
const packageDirectory = (name: string) => path.join(workspaceRoot, "packages", name);
const decodeManifest = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(e.Schema.Record(e.Schema.String, e.Schema.Unknown)));
const manifestOf = (name: string) => decodeManifest(readFileSync(path.join(packageDirectory(name), "package.json"), "utf8"));

describe("a new package's destination", () => {
  const widget = (name: string) => ({ ...WIDGET, args: ["--packageName", name, "--holder", "Acme"], createCode: withCreateCode(licensedCreate()) });

  test("outside a workspace it stops before creating files or running a hook", async () => {
    const { maybeError } = await create(widget("no-workspace"), e.Option.none());
    expect(badPreconditions(maybeError).fix).toContain("jive init");
    expect(existsSync(packageDirectory("no-workspace"))).toBe(false);
    expect(hookCalls).toEqual([]);
  });

  test("creates a missing scope and keeps its existing packages on the next creation", async () => {
    expect((await create(widget("@fresh/first"))).exit).toEqual(e.Exit.void);
    expect((await create(widget("@fresh/second"))).exit).toEqual(e.Exit.void);
    expect(manifestOf("@fresh/first")).toMatchObject({ name: "@fresh/first" });
    expect(manifestOf("@fresh/second")).toMatchObject({ name: "@fresh/second" });
  });

  test("refuses a package already on disk, keeping its files and skipping the hook", async () => {
    const existing = packageDirectory("existing-widget");
    mkdirSync(existing, { recursive: true });
    writeFileSync(path.join(existing, "package.json"), "original");
    const { maybeError } = await create(widget("existing-widget"));
    expect(badPreconditions(maybeError).cause).toBe("packages/existing-widget already exists");
    expect(readFileSync(path.join(existing, "package.json"), "utf8")).toBe("original");
    expect(hookCalls).toEqual([]);
  });

  test.each(["packages", "packages/@redirected", "packages/@redirected/widget"])("refuses a link at %s without writing through it", async (relative) => {
    const root = mkdtempSync(path.join(workspaceRoot, "workspace-"));
    const other = mkdtempSync(path.join(workspaceRoot, "other-"));
    const link = path.join(root, relative);
    mkdirSync(path.dirname(link), { recursive: true });
    symlinkSync(other, link, "junction");
    const { maybeError } = await create(widget("@redirected/widget"), e.Option.some(root));
    expect(badPreconditions(maybeError).cause).toContain(relative);
    expect(readdirSync(other)).toEqual([]);
    expect(hookCalls).toEqual([]);
  });
});

describe("a choice input", () => {
  test("is asked for by listing the options the abstract computes, then the template renders with the one picked", async () => {
    const { exit } = await create({ ...WIDGET, args: ["--packageName", "gear", "--holder", "Acme"], createCode: withCreateCode(licensedCreate()) });
    expect(exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([{ question: "license:", options: ["MIT", "Apache-2.0"] }]);
    expect(optionLists).toBe(1);
    expect(manifestOf("gear")).toEqual({ name: "gear", license: "Apache-2.0" });
  });

  test("given as a flag naming one of the options, is taken without asking", async () => {
    const { exit } = await create({
      ...WIDGET,
      args: ["--packageName", "cog", "--license", "MIT", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate()),
    });
    expect(exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([]);
    expect(manifestOf("cog")).toEqual({ name: "cog", license: "MIT" });
  });

  test("given as a flag naming no option, is refused with the options, writing nothing and running no hook", async () => {
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "sprocket", "--license", "GPL", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate()),
    });
    expect(maybeError).toEqual(e.Option.some(new BadArgumentError({ argument: "--license", reason: '"GPL" is not one of its options: MIT, Apache-2.0' })));
    expect(existsSync(packageDirectory("sprocket"))).toBe(false);
    expect(hookCalls).toEqual([]);
  });

  test("with no terminal to ask, is refused with the options to give as a flag", async () => {
    const noTerminal = TerminalPromptImpl.mockLayer({
      *choose() {
        return yield* new NoTerminalToAsk();
      },
    });
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "pinion", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate()),
      prompt: noTerminal,
    });
    expect(maybeError).toEqual(
      e.Option.some(new BadArgumentError({ argument: "--license", reason: "not given, and there is no terminal to ask; give one of MIT, Apache-2.0" })),
    );
    expect(existsSync(packageDirectory("pinion"))).toBe(false);
  });

  test("answered with nothing, is refused with the options", async () => {
    const answersNothing = TerminalPromptImpl.mockLayer({
      *choose() {
        return e.Option.none();
      },
    });
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "pawl", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate()),
      prompt: answersNothing,
    });
    expect(maybeError).toEqual(
      e.Option.some(new BadArgumentError({ argument: "--license", reason: "not given, and no option was chosen; give one of MIT, Apache-2.0" })),
    );
  });

  const brokenOptions = [
    {
      name: "fail to compute",
      options: function* () {
        return yield* e.Effect.fail("the SPDX list is unreachable");
      },
      cause: "its create code could not list the options for license: the SPDX list is unreachable",
    },
    {
      name: "are empty",
      options: function* (): e.Effect.fn.Return<ReadonlyArray<string>, string> {
        return [];
      },
      cause: "its create code offers no options for license",
    },
    {
      name: "repeat one",
      options: function* () {
        return ["MIT", "MIT"];
      },
      cause: 'its create code offers "MIT" more than once for license',
    },
  ];
  test.each(brokenOptions)("whose options $name, is refused naming the abstract, writing nothing", async ({ options, cause }) => {
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "ratchet", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate({ ...LICENSED, options })),
    });
    expect(maybeError).toEqual(e.Option.some(new BadPreconditionsError({ cause: `Cannot create a package from jive-abstract-widget: ${cause}`, fix: "" })));
    expect(existsSync(packageDirectory("ratchet"))).toBe(false);
    expect(choicesAsked).toEqual([]);
  });
});

describe("the post-template hook", () => {
  test("runs once the template is written, with every input and the new package's folder", async () => {
    const { exit, logs } = await create({
      ...WIDGET,
      args: ["--packageName", "spindle", "--holder", "Acme Ltd"],
      createCode: withCreateCode(licensedCreate()),
    });
    expect(exit).toEqual(e.Exit.void);
    expect(hookCalls).toEqual([
      {
        inputs: { packageName: "spindle", license: "Apache-2.0", holder: "Acme Ltd" },
        packageDirectory: packageDirectory("spindle"),
        manifestWritten: true,
      },
    ]);
    expect(readFileSync(path.join(packageDirectory("spindle"), "LICENSE"), "utf8")).toBe("Apache-2.0 License, Copyright Acme Ltd\n");
    expect(logs).toContain(`Running jive-abstract-widget's post-template hook in ${path.join("packages", "spindle")}`);
  });

  test("a failure leaves the written package and its requested repository together", async () => {
    const failing = licensedCreate({
      ...LICENSED,
      afterTemplate: function* () {
        return yield* e.Effect.fail("LICENSE is read-only");
      },
    });
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "axle", "--holder", "Acme"],
      createCode: withCreateCode(failing),
      maybeRepository: e.Option.some("acme/drive-system"),
    });
    expect(maybeError).toEqual(
      e.Option.some(
        new BadPreconditionsError({
          cause: "jive-abstract-widget's post-template hook failed: LICENSE is read-only",
          fix: `${path.join("packages", "axle")} holds the rendered template and whatever the hook wrote before it failed; remove it before creating the package again`,
        }),
      ),
    );
    expect(manifestOf("axle")).toEqual({ name: "axle", license: "Apache-2.0" });
    const choice = Bun.spawnSync(["git", "config", "--file", ".git/jive-created-packages", "--get", "package.axle.repository"], { cwd: workspaceRoot });
    expect(choice.exitCode).toBe(0);
    expect(e.Array.head(choice.stdout.toString().split("\n"))).toEqual(e.Option.some("https://github.com/acme/drive-system"));
  });
});

describe("a hook that creates an organization", () => {
  const creating = licensedCreate({
    ...LICENSED,
    afterTemplate: function* () {
      yield* (yield* JiveAccount).createOrganization({ name: "acme", hosting: "managed" });
    },
  });

  test("has jive create it, once the template is written, and jive says where its server is", async () => {
    const asked: Array<unknown> = [];
    const organizations = OrganizationsImpl.mockLayer({
      *create(organization) {
        asked.push({ ...organization, manifestWritten: existsSync(path.join(packageDirectory("flywheel"), "package.json")) });
        return { url: "https://acme.convex.example" };
      },
    });
    const { exit, logs } = await create({
      ...WIDGET,
      args: ["--packageName", "flywheel", "--holder", "Acme"],
      createCode: withCreateCode(creating),
      organizations,
    });
    expect(exit).toEqual(e.Exit.void);
    expect(asked).toEqual([{ name: "acme", hosting: "managed", manifestWritten: true }]);
    expect(logs).toContain("Created the organization acme on Jive; its Convex server is https://acme.convex.example");
  });

  test("which jive can't create, is reported as the hook's failure", async () => {
    const organizations = OrganizationsImpl.mockLayer({
      *create() {
        return yield* new OrganizationNotCreated({ reason: "An organization named acme already exists." });
      },
    });
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "governor", "--holder", "Acme"],
      createCode: withCreateCode(creating),
      organizations,
    });
    expect(badPreconditions(maybeError).cause).toBe("jive-abstract-widget's post-template hook failed: An organization named acme already exists.");
  });

  const created = OrganizationsImpl.mockLayer({
    *create() {
      return { url: "https://org.convex.cloud" };
    },
  });
  test("a lost creation reply points to the organizations list without attempting selection or claiming creation", async () => {
    const { maybeError, logs } = await create({
      ...WIDGET,
      kind: "organization",
      args: ["--packageName", "unknown-creation", "--holder", "Other"],
      createCode: withCreateCode(creating),
      organizations: OrganizationsImpl.mockLayer({
        *create() {
          return yield* new OrganizationNotCreated({ reason: "whether acme was created is unknown" });
        },
      }),
    });
    const error = badPreconditions(maybeError);
    expect(error.cause).toContain("whether acme was created is unknown");
    expect(error.fix).toContain("https://jive.sh/organizations before retrying creation");
    expect(logs.some((line) => line.startsWith("Created the organization"))).toBe(false);
    expect(manifestOf("unknown-creation")).toMatchObject({ name: "unknown-creation" });
  });

  test.each([
    {
      packageName: "bound-infra",
      outcome: { status: "recorded", repository: { owner: "Acme", name: "Widgets" }, remaining: e.Option.none() },
      message: "Selected Acme/Widgets as the infrastructure repository for acme.",
    },
    {
      packageName: "more-to-choose",
      outcome: { status: "recorded", repository: { owner: "Acme", name: "Widgets" }, remaining: e.Option.some(["Database", "Mail"]) },
      message: "Open https://jive.sh/organizations?name=acme as an owner to choose Database, Mail.",
    },
    {
      packageName: "pending-infra",
      outcome: { status: "needsChoice", reason: "No eligible connection lists acme/widgets." },
      message: "https://jive.sh/organizations?name=acme",
    },
    {
      packageName: "awaiting-setup",
      outcome: { status: "needsChoice", reason: "The organization's connector is available after server setup finishes." },
      message: "after server setup finishes. Open https://jive.sh/organizations?name=acme",
    },
    { packageName: "existing-choice", outcome: { status: "satisfied" }, message: "no outstanding required resources" },
  ] satisfies Array<{ packageName: string; outcome: RepositorySelection; message: string }>)(
    "$packageName finishes with the selection outcome and keeps the rendered files",
    async ({ packageName, outcome, message }) => {
      const requests: Array<OrganizationRepositoryRequest> = [];
      const { exit, logs } = await create({
        ...WIDGET,
        kind: "organization",
        args: ["--packageName", packageName, "--holder", "Other"],
        createCode: withCreateCode(creating),
        organizations: created,
        daemon: DaemonClientImpl.mockLayer({
          *chooseOrganizationRepository(request) {
            requests.push(request);
            return outcome;
          },
        }),
      });
      expect(exit).toEqual(e.Exit.void);
      expect(requests).toEqual([{ name: "acme", repository: { owner: "acme", name: "widgets" } }]);
      expect(logs).toContain("Created the organization acme on Jive; its Convex server is https://org.convex.cloud");
      expect(logs.slice(-1).join()).toContain(message);
      expect(logs.join("\n")).not.toMatch(/create the GitHub repository/i);
      expect(manifestOf(packageName)).toMatchObject({ name: packageName });
    },
  );

  test.each([
    {
      packageName: "refused-binding",
      error: new DaemonRefused({ message: "That repository belongs to another organization." }),
      reason: "That repository belongs to another organization.",
    },
    { packageName: "lost-reply", error: new DaemonDidNotAnswer({ detail: "no answer within 2m" }), reason: "no answer within 2m" },
  ])("$packageName reports confirmed creation and how to resume without running the hook again", async ({ packageName, error: failure, reason }) => {
    const { maybeError, logs } = await create({
      ...WIDGET,
      kind: "organization",
      args: ["--packageName", packageName, "--holder", "Other"],
      createCode: withCreateCode(creating),
      organizations: created,
      daemon: DaemonClientImpl.mockLayer({
        *chooseOrganizationRepository() {
          return yield* failure;
        },
      }),
    });
    const error = badPreconditions(maybeError);
    expect(error.cause).toContain("acme was created");
    expect(error.cause).toContain(reason);
    expect(error.fix).toContain(`Keep packages/${packageName}`);
    expect(error.fix).toContain("https://jive.sh/organizations?name=acme");
    expect(logs).toContain("Created the organization acme on Jive; its Convex server is https://org.convex.cloud");
    expect(manifestOf(packageName)).toMatchObject({ name: packageName });
  });

  test("self-hosted creation finishes without asking the daemon to choose a managed deployment's repository", async () => {
    const selfHosted = licensedCreate({
      ...LICENSED,
      afterTemplate: function* () {
        yield* (yield* JiveAccount).createOrganization({ name: "acme", hosting: "selfHosted" });
      },
    });
    const { exit, logs } = await create({
      ...WIDGET,
      kind: "organization",
      args: ["--packageName", "self-hosted", "--holder", "Other"],
      createCode: withCreateCode(selfHosted),
      organizations: created,
    });
    expect(exit).toEqual(e.Exit.void);
    expect(logs.slice(-1).join()).toContain("jive pkg load acme widgets");
  });
});

describe("the inputs jive asks for", () => {
  test("include those only the create code names, so a flag for one is taken and any other flag is refused", async () => {
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "gimbal", "--holder", "Acme", "--colour", "red"],
      createCode: withCreateCode(licensedCreate()),
    });
    expect(maybeError).toEqual(
      e.Option.some(
        new BadArgumentError({ argument: "--colour", reason: "jive-abstract-widget asks for --packageName, --license, --holder, and jive for --repository" }),
      ),
    );
  });

  test("include the GitHub repository, its own input: the package is named by the abstract's inputs, and the last line names the repository and the load command", async () => {
    const { exit, logs } = await create({
      ...WIDGET,
      args: ["--packageName", "trunnion", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate()),
      maybeRepository: e.Option.some("acme-corp/anything-at-all"),
    });
    expect(exit).toEqual(e.Exit.void);
    expect(manifestOf("trunnion")).toMatchObject({ name: "trunnion" });
    expect(logs.slice(-1).join()).toBe(
      [
        `Created trunnion at ${path.join("packages", "trunnion")} (1 file).`,
        "Create the GitHub repository acme-corp/anything-at-all.",
        "Run `jive pkg load acme-corp anything-at-all` to add the repository to this workspace.",
      ].join("\n"),
    );
  });

  test("refuse a repository that is not <owner>/<name> before asking anything, writing nothing", async () => {
    const cases = [
      { repository: "widgets", packageName: "detent-no-owner" },
      { repository: "acme/widgets/extra", packageName: "detent-extra-part" },
      { repository: "/widgets", packageName: "detent-empty-owner" },
      { repository: "acme/", packageName: "detent-empty-name" },
    ];
    for (const { repository, packageName } of cases) {
      const { maybeError } = await create({
        ...WIDGET,
        args: ["--packageName", packageName, "--holder", "Acme"],
        createCode: withCreateCode(licensedCreate()),
        maybeRepository: e.Option.some(repository),
      });
      expect(maybeError).toEqual(e.Option.some(new BadArgumentError({ argument: "--repository", reason: "is <owner>/<name>, e.g. acme/widget" })));
      expect(existsSync(packageDirectory(packageName))).toBe(false);
    }
    // No --license was given, so the license choice would have been asked had the refusal come after it.
    expect(choicesAsked).toEqual([]);
  });

  test("ask on the terminal for the repository when it is not a flag, and refuse to go on without an answer", async () => {
    const { maybeError } = await create({
      ...WIDGET,
      args: ["--packageName", "pallet", "--holder", "Acme"],
      createCode: withCreateCode(licensedCreate()),
      maybeRepository: e.Option.none(),
    });
    expect(maybeError).toEqual(e.Option.some(new BadArgumentError({ argument: "--repository", reason: "not given, and the terminal gave no answer" })));
    expect(existsSync(packageDirectory("pallet"))).toBe(false);
  });

  test("are refused when the abstract names an input repository, which jive asks for itself", async () => {
    const naming = { ...licensedCreate(), inputs: { ...licensedCreate().inputs, repository: CreateInput.FreeText() } };
    const { maybeError } = await create({ ...WIDGET, args: ["--packageName", "escapement"], createCode: withCreateCode(naming) });
    expect(maybeError).toEqual(
      e.Option.some(
        new BadPreconditionsError({
          cause: "Cannot create a package from jive-abstract-widget: it names an input repository, which jive asks for itself on every create",
          fix: "",
        }),
      ),
    );
    expect(existsSync(packageDirectory("escapement"))).toBe(false);
  });

  test("are refused, naming the abstract, when the create code names one that can't be a flag", async () => {
    const badName = { ...licensedCreate(), inputs: { "copyright-holder": CreateInput.FreeText() } };
    const { maybeError } = await create({ ...WIDGET, args: ["--packageName", "cam"], createCode: withCreateCode(badName) });
    expect(maybeError).toEqual(
      e.Option.some(
        new BadPreconditionsError({
          cause:
            'Cannot create a package from jive-abstract-widget: its create code names inputs jive can\'t ask for: "copyright-holder": an input name is letters, digits, _ and $, not starting with a digit',
          fix: "",
        }),
      ),
    );
  });

  test("are the template's, each free text, with no hook, when the abstract supplies no create code", async () => {
    const { exit } = await create({ ...WIDGET, args: ["--packageName", "lever", "--license", "GPL-3.0"], createCode: e.Effect.succeed(e.Option.none()) });
    expect(exit).toEqual(e.Exit.void);
    expect(choicesAsked).toEqual([]);
    expect(manifestOf("lever")).toEqual({ name: "lever", license: "GPL-3.0" });
  });
});

test("a create code that can't be loaded is refused, naming the abstract and the reason", async () => {
  const { maybeError } = await create({
    ...WIDGET,
    args: ["--packageName", "cog"],
    createCode: e.Effect.fail(new AbstractCreateCodeUnavailable({ reason: "its create code did not load: SyntaxError" })),
  });
  expect(maybeError).toEqual(
    e.Option.some(
      new BadPreconditionsError({ cause: "Cannot create a package from jive-abstract-widget: its create code did not load: SyntaxError", fix: "" }),
    ),
  );
});
