import { BunRuntime } from "@effect/platform-bun";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { strict as assert } from "node:assert";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { TOOL_NAME } from "@/constants";
import { WhoamiNetwork } from "@/modules/extension-daemon/installed-whoami.network";
import { organizationJive } from "@/program";
import { runJive } from "@/run-jive";

const home = homedir();
assert(process.env["CI"] === "true" && process.env["PATH"] === home && process.cwd() === home &&
  path.basename(home).startsWith("jv2-") && process.execPath === path.join(home, TOOL_NAME),
  "Expected the private compiled login fixture");
for (const opener of ["open", "xdg-open"]) {
  const resolved = Bun.which(opener);
  assert(resolved && realpathSync(resolved) === realpathSync("/usr/bin/true"), "Expected an inert browser opener");
}

// The CLI confirms the new account itself. Only the daemon may request organization keys.
const network = new WhoamiNetwork();
BunRuntime.runMain(e.Effect.gen(function* () {
  const exit = yield* e.Effect.exit(e.Effect.provideService(runJive(organizationJive), FetchHttpClient.Fetch, network.fetch));
  assert.deepEqual(network.violations, []);
  assert.deepEqual(network.calls, e.Exit.isSuccess(exit) && process.argv.includes("login") ? ["accounts:me"] : []);
  return yield* exit;
}));
