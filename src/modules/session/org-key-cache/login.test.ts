import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import { Cli } from "jive-abstract-library";
import { mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";
import { AccountKeyImpl } from "@/modules/account-key/impl";
import { ModulesLayer } from "@/modules/runtime";
import { commandsForGit } from "@/program";
import { platformWithHome } from "@/test-platform";
import { SessionImpl } from "../impl";
import { SignInFailed } from "../interface";

const organizationCli = commandsForGit({
  _tag: "Organization", sshProgram: "/fixture/jive-ssh",
  *prepare() { return yield* e.Effect.die("Login requested repository setup"); },
});

test.each([
  { name: "login", words: ["login"] },
  { name: "user login", words: ["user", "login"] },
])("$name in organization mode requires a current key receipt and never fetches an account key", async ({ words }) => {
  const home = mkdtempSync(path.resolve(import.meta.dir, "../../../../node_modules/jive-login-"));
  try {
    for (const mode of ["personal", "missing", "pipeline"]) {
      const calls: string[] = [];
      const args = mode === "pipeline" ? [...words, "--cicd"] : words;
      const result = await e.Effect.runPromise(e.pipe(
        Cli.run(organizationCli, { version: "0.0.0-test" }),
        e.Effect.provide(e.Logger.layer([])),
        e.Effect.provide(SessionImpl.mockLayer({
          *signIn(input) {
            calls.push("signIn");
            expect(input?.requireOrganizationKeys).toBe(true);
            if (mode === "missing") return yield* new SignInFailed({ reason: "No directory receipt" });
            return { sessionToken: "personal-fixture", expiresAt: 100 };
          },
          *checkWithServer(session) {
            calls.push("checkWithServer");
            return e.Option.some({ username: "fixture-user", session });
          },
          *signInAsPipeline() {
            calls.push("signInAsPipeline");
            return { sessionToken: "pipeline-fixture", expiresAt: 200 };
          },
        })),
        // Any account SSH operation is a defect, even after an organization login fails.
        e.Effect.provide(AccountKeyImpl.mockLayer({})),
        e.Effect.provide(ModulesLayer),
        e.Effect.provide(platformWithHome(home)),
        e.Effect.provide(e.Stdio.layerTest({ args: e.Effect.succeed(args) })),
        e.Effect.provide(BunServices.layer),
        e.Effect.result,
      ));
      expect(e.Result.isFailure(result)).toBe(mode === "missing");
      expect(calls).toEqual(mode === "pipeline" ? ["signInAsPipeline"] :
        mode === "missing" ? ["signIn"] : ["signIn", "checkWithServer"]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
