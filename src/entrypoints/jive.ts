import * as e from "effect";
import { BunRuntime } from "@effect/platform-bun";
import { jive } from "@/program";
import { runJive } from "@/run-jive";

BunRuntime.runMain(runJive(e.Effect.succeed(jive)));
