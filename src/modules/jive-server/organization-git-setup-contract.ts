import { makeFunctionReference, type FunctionReference } from "convex/server";
import * as e from "effect";
import {
  DEFAULT_CONNECTORS_MODULE,
  ResolvedConnectionSchema,
  TwoFactorRequiredSchema,
  type ResolvedConnection,
} from "jive-abstract-organization/app/connectors/on-client.js";

/**
 * Local wire-contract mirror for the organization Git setup APIs merged in `jive-abstract-organization`:
 * - `connectors:resolveGitAuthor` (`app/connectors/git-author-client.js`, PR #104, `0.126.0` @ `77adf19`)
 * - `connectors:resolveRepositoryReadConnection` and `connectors:readRepositorySubmodules`
 *   (`app/connectors/repository-submodules-client.js`, PR #103, `0.127.0` @ `11acdc2`)
 *
 * Replace this module with direct imports from those client subpaths once `jive-abstract-organization >= 0.130.0`
 * (and its paired `@jive-sh/workflow-platform >= 7.3.0`, tracked in `#75`) is published to npm and pinned in
 * `package.json`.
 */

export const CONNECTORS_RESOLVE_GIT_AUTHOR_ACTION = `${DEFAULT_CONNECTORS_MODULE}:resolveGitAuthor` as const;
export const CONNECTORS_RESOLVE_REPOSITORY_READ_CONNECTION_QUERY = `${DEFAULT_CONNECTORS_MODULE}:resolveRepositoryReadConnection` as const;
export const CONNECTORS_READ_REPOSITORY_SUBMODULES_ACTION = `${DEFAULT_CONNECTORS_MODULE}:readRepositorySubmodules` as const;

export const GitAuthorFieldSchema = e.Schema.Literals(["name", "email"]);
export type GitAuthorField = typeof GitAuthorFieldSchema.Type;

export const GitAuthorUnavailableCodeSchema = e.Schema.Literals([
  "missing_name",
  "missing_email",
  "missing_author",
  "unverified_email",
  "unsupported_connector",
  "provider_unavailable",
]);
export type GitAuthorUnavailableCode = typeof GitAuthorUnavailableCodeSchema.Type;

/** Canonical `missing` fields paired with each `unavailable` code so callers never parse prose `reason`. */
export const GIT_AUTHOR_MISSING_BY_CODE: Readonly<Record<GitAuthorUnavailableCode, ReadonlyArray<GitAuthorField>>> = {
  missing_name: ["name"],
  missing_email: ["email"],
  missing_author: ["name", "email"],
  unverified_email: ["email"],
  unsupported_connector: [],
  provider_unavailable: [],
};

export const GitAuthorSchema = e.Schema.Struct({
  name: e.Schema.String,
  email: e.Schema.String,
});

export const ResolveGitAuthorArgsSchema = e.Schema.Struct({
  owner: e.Schema.String,
  connection: e.Schema.String,
  sessionToken: e.Schema.String,
});
export type ResolveGitAuthorArgs = typeof ResolveGitAuthorArgsSchema.Encoded;

export const ResolveGitAuthorResolvedResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("resolved"),
  author: GitAuthorSchema,
  connectionId: e.Schema.String,
  mount: e.Schema.String,
});

export const ResolveGitAuthorUnavailableResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("unavailable"),
  code: GitAuthorUnavailableCodeSchema,
  missing: e.Schema.Array(GitAuthorFieldSchema),
  reason: e.Schema.String,
});

export const ResolveGitAuthorRefusedResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("refused"),
  reason: e.Schema.String,
});

export const ResolveGitAuthorResultSchema = e.Schema.Union([
  ResolveGitAuthorResolvedResultSchema,
  ResolveGitAuthorUnavailableResultSchema,
  ResolveGitAuthorRefusedResultSchema,
]);
export type ResolveGitAuthorResult = typeof ResolveGitAuthorResultSchema.Encoded;
export type DecodedResolveGitAuthorResult = typeof ResolveGitAuthorResultSchema.Type;

export type ConnectorsResolveGitAuthorReference = FunctionReference<"action", "public", ResolveGitAuthorArgs, ResolveGitAuthorResult>;

export const connectorsResolveGitAuthorReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsResolveGitAuthorReference =>
  makeFunctionReference<"action", ResolveGitAuthorArgs, ResolveGitAuthorResult>(`${module}:resolveGitAuthor`);

const COMMIT_SHA_PATTERN = /^(?!0{40}$)[0-9a-f]{40}$/;
const REPOSITORY_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const UNSAFE_PATH_CHAR_PATTERN = /[\\:<>"|?*\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd]/u;
const RESERVED_PATH_SEGMENT_PATTERN = /^(?:\.git|git~1|(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\..*)?)$/i;
const NON_BLANK_PATTERN = /\S/;

/** Whether `commit` is an exact 40-character lowercase hexadecimal Git commit SHA (excluding the all-zero null SHA). */
export const isValidRepositorySubmoduleCommit = (commit: string): boolean => COMMIT_SHA_PATTERN.test(commit);

/** Whether `path` is a safe, normalized repo-relative POSIX path suitable for a direct submodule entry. */
export const isSafeSubmodulePath = (path: string): boolean => {
  if (path.length === 0 || UNSAFE_PATH_CHAR_PATTERN.test(path)) return false;
  return path.split("/").every((segment) => {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
    if (/[. ]$/.test(segment)) return false;
    return !RESERVED_PATH_SEGMENT_PATTERN.test(segment);
  });
};

/** Whether `repository` is a canonical `<owner>/<repo>` Git host repository identifier without `.git`, URLs, or unsafe segments. */
export const isCanonicalGitHostRepositoryId = (repository: string): boolean => {
  if (!REPOSITORY_ID_PATTERN.test(repository) || /\.git$/i.test(repository)) return false;
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash >= repository.length - 1) return false;
  const owner = repository.slice(0, slash);
  const name = repository.slice(slash + 1);
  if (owner.endsWith("-") || owner.includes("--")) return false;
  if (/[. ]$/.test(name) || RESERVED_PATH_SEGMENT_PATTERN.test(name)) return false;
  return true;
};

export const ResolveRepositoryReadConnectionSourceSchema = e.Schema.Literals(["binding", "unique"]);

export const ResolveRepositoryReadConnectionArgsSchema = e.Schema.Struct({
  repository: e.Schema.String,
  repositoryImmutableId: e.Schema.OptionFromOptionalKey(e.Schema.String),
  sessionToken: e.Schema.String,
});
export type ResolveRepositoryReadConnectionArgs = typeof ResolveRepositoryReadConnectionArgsSchema.Encoded;

export const ResolveRepositoryReadConnectionActiveResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("active"),
  source: ResolveRepositoryReadConnectionSourceSchema,
  connectionId: e.Schema.String,
  ref: e.Schema.String,
  mount: e.Schema.String,
});

export const ResolveRepositoryReadConnectionUnavailableResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("unavailable"),
  reason: e.Schema.String,
});

export const ResolveRepositoryReadConnectionUnboundResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("unbound"),
  reason: e.Schema.String,
});

export const ResolveRepositoryReadConnectionAmbiguousResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("ambiguous"),
  reason: e.Schema.String,
});

export const ResolveRepositoryReadConnectionConflictResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("conflict"),
  reason: e.Schema.String,
});

export const ResolveRepositoryReadConnectionRefusedResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("refused"),
  reason: e.Schema.String,
});

export const ResolveRepositoryReadConnectionResultSchema = e.Schema.Union([
  ResolveRepositoryReadConnectionActiveResultSchema,
  ResolveRepositoryReadConnectionUnavailableResultSchema,
  ResolveRepositoryReadConnectionUnboundResultSchema,
  ResolveRepositoryReadConnectionAmbiguousResultSchema,
  ResolveRepositoryReadConnectionConflictResultSchema,
  ResolveRepositoryReadConnectionRefusedResultSchema,
]);
export type ResolveRepositoryReadConnectionResult = typeof ResolveRepositoryReadConnectionResultSchema.Encoded;
export type DecodedResolveRepositoryReadConnectionResult = typeof ResolveRepositoryReadConnectionResultSchema.Type;

export type ConnectorsResolveRepositoryReadConnectionReference = FunctionReference<
  "query",
  "public",
  ResolveRepositoryReadConnectionArgs,
  ResolveRepositoryReadConnectionResult
>;

export const connectorsResolveRepositoryReadConnectionReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsResolveRepositoryReadConnectionReference =>
  makeFunctionReference<"query", ResolveRepositoryReadConnectionArgs, ResolveRepositoryReadConnectionResult>(`${module}:resolveRepositoryReadConnection`);

export const RepositorySubmoduleEntrySchema = e.Schema.Struct({
  path: e.Schema.String,
  repository: e.Schema.String,
  commit: e.Schema.String.check(e.Schema.isPattern(COMMIT_SHA_PATTERN)),
});
export type RepositorySubmoduleEntry = typeof RepositorySubmoduleEntrySchema.Type;

export const ReadRepositorySubmodulesArgsSchema = e.Schema.Struct({
  repository: e.Schema.String,
  connector: e.Schema.String,
  commit: e.Schema.OptionFromOptionalKey(e.Schema.String),
  repositoryImmutableId: e.Schema.OptionFromOptionalKey(e.Schema.String),
  twoFactorApprovalId: e.Schema.OptionFromOptionalKey(e.Schema.String),
  sessionToken: e.Schema.String,
});
export type ReadRepositorySubmodulesArgs = typeof ReadRepositorySubmodulesArgsSchema.Encoded;

export interface ReadRepositorySubmodulesCall {
  readonly repository: string;
  readonly connector: string;
  readonly maybeCommit: e.Option.Option<string>;
  readonly maybeRepositoryImmutableId: e.Option.Option<string>;
  readonly maybeTwoFactorApprovalId: e.Option.Option<string>;
  readonly sessionToken: string;
}

export const ReadRepositorySubmodulesCompleteResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("complete"),
  connection: ResolvedConnectionSchema,
  commit: e.Schema.String.check(e.Schema.isPattern(COMMIT_SHA_PATTERN)),
  submodules: e.Schema.Array(RepositorySubmoduleEntrySchema),
});

export const ReadRepositorySubmodulesIncompleteResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("incomplete"),
  connection: ResolvedConnectionSchema,
  reason: e.Schema.String.check(e.Schema.isPattern(NON_BLANK_PATTERN)),
});

export const ReadRepositorySubmodulesMissingResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("missing"),
  connection: ResolvedConnectionSchema,
});

export const ReadRepositorySubmodulesRefusedResultSchema = e.Schema.Struct({
  status: e.Schema.Literal("refused"),
  reason: e.Schema.String,
  connection: e.Schema.OptionFromOptionalKey(ResolvedConnectionSchema),
});

export const ReadRepositorySubmodulesTwoFactorRequiredResultSchema = e.Schema.Struct({
  ...TwoFactorRequiredSchema.fields,
  connection: ResolvedConnectionSchema,
});

export const ReadRepositorySubmodulesResultSchema = e.Schema.Union([
  ReadRepositorySubmodulesCompleteResultSchema,
  ReadRepositorySubmodulesIncompleteResultSchema,
  ReadRepositorySubmodulesMissingResultSchema,
  ReadRepositorySubmodulesRefusedResultSchema,
  ReadRepositorySubmodulesTwoFactorRequiredResultSchema,
]);
export type ReadRepositorySubmodulesResult = typeof ReadRepositorySubmodulesResultSchema.Encoded;
export type DecodedReadRepositorySubmodulesResult = typeof ReadRepositorySubmodulesResultSchema.Type;

export type ConnectorsReadRepositorySubmodulesReference = FunctionReference<"action", "public", ReadRepositorySubmodulesArgs, ReadRepositorySubmodulesResult>;

export const connectorsReadRepositorySubmodulesReference = (module = DEFAULT_CONNECTORS_MODULE): ConnectorsReadRepositorySubmodulesReference =>
  makeFunctionReference<"action", ReadRepositorySubmodulesArgs, ReadRepositorySubmodulesResult>(`${module}:readRepositorySubmodules`);

const decodeSubmodulesStrictly = e.Schema.decodeUnknownSync(ReadRepositorySubmodulesResultSchema, { onExcessProperty: "error" });

export const validateSubmoduleEntries = (
  submodules: ReadonlyArray<RepositorySubmoduleEntry>,
): e.Result.Result<ReadonlyArray<RepositorySubmoduleEntry>, string> => {
  const seenPaths = new Set<string>();
  const sanitized: Array<RepositorySubmoduleEntry> = [];
  for (const entry of submodules) {
    if (!isSafeSubmodulePath(entry.path)) {
      return e.Result.fail(`Submodule path "${entry.path}" is unsafe or not a normalized relative POSIX path.`);
    }
    const lowerPath = entry.path.toLowerCase();
    if (seenPaths.has(lowerPath)) {
      return e.Result.fail(`Duplicate submodule path "${entry.path}".`);
    }
    seenPaths.add(lowerPath);
    if (!isCanonicalGitHostRepositoryId(entry.repository)) {
      return e.Result.fail(`Submodule at "${entry.path}" has a non-canonical repository identity.`);
    }
    if (!isValidRepositorySubmoduleCommit(entry.commit)) {
      return e.Result.fail(`Submodule at "${entry.path}" has an invalid commit SHA.`);
    }
    sanitized.push({
      path: entry.path,
      repository: entry.repository,
      commit: entry.commit,
    });
  }
  return e.Result.succeed(sanitized);
};

/**
 * Strictly decodes a `connectors:readRepositorySubmodules` response with `onExcessProperty: "error"` and verifies
 * safe paths, distinct paths, canonical repository IDs, valid commit SHAs, and exact commit match when requested.
 */
export const decodeReadRepositorySubmodulesResult = (
  raw: unknown,
  maybeExpectedCommit: e.Option.Option<string> = e.Option.none(),
): DecodedReadRepositorySubmodulesResult => {
  const decoded = decodeSubmodulesStrictly(raw);
  if (decoded.status === "complete") {
    if (e.Option.exists(maybeExpectedCommit, (expected) => expected !== decoded.commit)) {
      throw new Error(`Submodule response commit ${decoded.commit} does not match requested commit.`);
    }
    const validated = validateSubmoduleEntries(decoded.submodules);
    if (e.Result.isFailure(validated)) {
      throw new Error(validated.failure);
    }
  }
  return decoded;
};

export type { ResolvedConnection };
