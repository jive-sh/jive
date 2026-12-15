import { BunRuntime } from "@effect/platform-bun";
import { installedJive } from "@/program";
import { runJive } from "@/run-jive";

BunRuntime.runMain(runJive(installedJive));
