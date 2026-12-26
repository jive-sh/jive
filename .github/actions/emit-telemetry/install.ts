/**
 * Installs what the telemetry script needs, for a limited time: a slow registry must not hold up a job that is done. When it fails, the
 * action sends nothing and the job goes on.
 */
const LIMIT_MS = 15_000;

const { success } = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile", "--production", "--ignore-scripts"], {
  cwd: import.meta.dir,
  stdout: "ignore",
  stderr: "ignore",
  timeout: LIMIT_MS,
  killSignal: "SIGKILL",
});
if (!success) {
  process.stderr.write(`jive telemetry: skipped (its dependencies could not be installed within ${LIMIT_MS / 1000} seconds)\n`);
  process.exit(1);
}
