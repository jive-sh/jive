import { BunRuntime } from "@effect/platform-bun";
import * as e from "effect";
import { FetchHttpClient } from "effect/http";
import { homedir } from "node:os";
import * as path from "node:path";
import { organizationJive } from "@/program";
import { runJive } from "@/run-jive";
import { pipelineFetch } from "./pipeline";

// Only the test builds this entry. Never contact a developer's installed daemon from a source run.
if (path.dirname(process.execPath) !== homedir() || process.cwd() !== path.join(homedir(), "workspace")) {
  throw new Error("Expected the compiled CLI in its private test home");
}

BunRuntime.runMain(e.pipe(
  runJive(organizationJive),
  e.Effect.provideService(FetchHttpClient.Fetch, pipelineFetch),
));
