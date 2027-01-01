import * as e from "effect";
import type { EffectGen } from "effective-modules";
import type { IOSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { SignInFailed } from "./interface";

const CiJobSession = e.Schema.Struct({
  organization: e.Schema.NonEmptyString,
  url: e.Schema.NonEmptyString,
  sessionToken: e.Schema.NonEmptyString,
  expiresAt: e.Schema.Int,
});
export type CiJobSession = typeof CiJobSession.Type;

const Job = e.Schema.Struct({
  repository: e.Schema.NonEmptyString,
  repositoryId: e.Schema.NonEmptyString,
  job: e.Schema.NonEmptyString,
  runId: e.Schema.NonEmptyString,
  attempt: e.Schema.NonEmptyString,
});
const Stored = e.Schema.fromJsonString(e.Schema.Struct({ job: Job, session: CiJobSession }));
const decode = e.Schema.decodeUnknownOption(Stored, { onExcessProperty: "error" });
const encode = e.Schema.encodeEffect(Stored);

// A damaged job file must not control an unbounded allocation.
const maxSessionBytes = 64 * 1024;
const fileName = "session.json";
const unsafe = () => new SignInFailed({ reason: "Could not use private CI session storage under RUNNER_TEMP" });
const privateEntry = (info: e.FileSystem.File.Info, type: "File" | "Directory") =>
  info.type === type &&
  e.Option.exists(e.Option.fromUndefinedOr(process.geteuid), (geteuid) => e.Option.contains(info.uid, geteuid.call(process))) &&
  (info.mode & 0o7777) === (type === "Directory" ? 0o700 : 0o600) &&
  (type === "Directory" || e.Option.contains(info.nlink, 1n));

/** One session per Actions job. The runner owns the lifetime of RUNNER_TEMP. No path comes from the session or the repository. */
export class CiJobSessions {
  constructor(
    private readonly fs: e.FileSystem.FileSystem,
    private readonly os: IOSPlatform,
  ) {}

  *current(organization: string): EffectGen<e.Option.Option<CiJobSession>> {
    const fs = this.fs;
    const read = e.Effect.gen({ self: this }, function* () {
      const job = yield* this.job();
      const file = path.join(yield* this.directory(false), fileName);
      // Check before open to reject devices and pipes, then check the actual descriptor before reading.
      if (!privateEntry(yield* fs.lstat(file), "File")) return yield* unsafe();
      const handle = yield* fs.open(file, { noFollow: true });
      const info = yield* handle.stat;
      if (!privateEntry(info, "File") || info.size === 0n || info.size > BigInt(maxSessionBytes)) return yield* unsafe();
      const maybeBytes = yield* handle.readAlloc(Number(info.size));
      if (e.Option.isNone(maybeBytes) || maybeBytes.value.byteLength !== Number(info.size)) return yield* unsafe();
      const maybeStored = decode(new TextDecoder().decode(maybeBytes.value));
      if (e.Option.isNone(maybeStored)) return yield* unsafe();
      const { session, job: saved } = maybeStored.value;
      if (
        session.organization !== organization ||
        saved.repository !== job.repository ||
        saved.repositoryId !== job.repositoryId ||
        saved.job !== job.job ||
        saved.runId !== job.runId ||
        saved.attempt !== job.attempt ||
        session.expiresAt <= (yield* e.Clock.currentTimeMillis)
      )
        return yield* unsafe();
      return session;
    });
    return yield* e.Effect.option(e.Effect.scoped(read));
  }

  /** Invalidate before obtaining an ID token. A refused or interrupted login must not leave the previous session usable. */
  *replace(organization: string, exchange: (repositoryId: string) => EffectGen<CiJobSession, SignInFailed>): EffectGen<CiJobSession, SignInFailed> {
    const fs = this.fs;
    const directory = yield* this.directory(true);
    const file = path.join(directory, fileName);
    const previous = yield* e.Effect.result(fs.lstat(file));
    if (e.Result.isSuccess(previous)) {
      if (!privateEntry(previous.success, "File")) return yield* unsafe();
      yield* e.pipe(fs.remove(file), e.Effect.mapError(unsafe));
    } else if (previous.failure.reason._tag !== "NotFound") return yield* unsafe();

    const job = yield* this.job();
    const session = yield* exchange(job.repositoryId);
    if (!e.Schema.is(CiJobSession)(session) || session.organization !== organization || session.expiresAt <= (yield* e.Clock.currentTimeMillis)) {
      return yield* new SignInFailed({ reason: "The organization returned an invalid or expired CI session" });
    }
    // Recheck the directory after the network call. Stage privately on the same filesystem for one atomic rename.
    if ((yield* this.directory(false)) !== directory) return yield* unsafe();
    yield* e.pipe(
      e.Effect.gen(function* () {
        const bytes = new TextEncoder().encode(yield* encode({ job, session }));
        if (bytes.byteLength > maxSessionBytes) return yield* unsafe();
        const staging = path.join(yield* fs.makeTempDirectoryScoped({ directory }), fileName);
        const handle = yield* fs.open(staging, { flag: "wx", mode: 0o600, noFollow: true });
        if (!privateEntry(yield* handle.stat, "File")) return yield* unsafe();
        yield* handle.writeAll(bytes);
        yield* fs.rename(staging, file);
      }),
      e.Effect.scoped,
      e.Effect.mapError(unsafe),
    );
    return session;
  }

  private *job(): EffectGen<typeof Job.Type, SignInFailed> {
    const maybeJob = e.Option.all({
      repository: yield* this.os.readEnv("GITHUB_REPOSITORY"),
      repositoryId: yield* this.os.readEnv("GITHUB_REPOSITORY_ID"),
      job: yield* this.os.readEnv("GITHUB_JOB"),
      runId: yield* this.os.readEnv("GITHUB_RUN_ID"),
      attempt: yield* this.os.readEnv("GITHUB_RUN_ATTEMPT"),
    });
    if (
      e.Option.isNone(maybeJob) ||
      !/^[^/\s]+\/[^/\s]+$/.test(maybeJob.value.repository) ||
      !/^[1-9]\d*$/.test(maybeJob.value.repositoryId) ||
      !maybeJob.value.job.trim() ||
      !/^[1-9]\d*$/.test(maybeJob.value.runId) ||
      !/^[1-9]\d*$/.test(maybeJob.value.attempt)
    )
      return yield* new SignInFailed({ reason: "The GitHub Actions repository, job, run ID or attempt is missing or invalid" });
    return maybeJob.value;
  }

  private *directory(create: boolean): EffectGen<string, SignInFailed> {
    const fs = this.fs;
    const maybeTemp = yield* this.os.readEnv("RUNNER_TEMP");
    if (!e.Option.contains(yield* this.os.readEnv("GITHUB_ACTIONS"), "true") || e.Option.isNone(maybeTemp)) {
      return yield* new SignInFailed({ reason: "CI login requires a GitHub Actions job with RUNNER_TEMP" });
    }
    const temp = maybeTemp.value;
    if (!path.isAbsolute(temp) || temp.split(path.sep).includes("..")) return yield* unsafe();
    return yield* e.pipe(
      e.Effect.gen(function* () {
        // The runner supplies a per-job root. Resolve system aliases such as macOS /var before joining any child.
        // Owner checks and noFollow require a POSIX runner. A job cannot isolate itself from another process with its UID.
        const runner = yield* fs.lstat(path.resolve(temp));
        if (runner.type !== "Directory" || (runner.mode & 0o002) !== 0) return yield* unsafe();
        const root = yield* fs.realPath(temp);
        if (root === path.parse(root).root) return yield* unsafe();
        const directory = path.join(root, ".jive-ci");
        if (create) {
          const made = yield* e.Effect.result(fs.makeDirectory(directory, { mode: 0o700 }));
          if (e.Result.isFailure(made) && made.failure.reason._tag !== "AlreadyExists") return yield* unsafe();
        }
        if (!privateEntry(yield* fs.lstat(directory), "Directory")) return yield* unsafe();
        return directory;
      }),
      e.Effect.mapError(unsafe),
    );
  }
}
