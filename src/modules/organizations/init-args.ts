import * as e from "effect";
import { parseRepositoryName, type GitHubRepositoryName } from "@/modules/github/repository-name";

/**
 * Pure validation, slug derivation, and non-interactive missing-flag checks for `jive org init`.
 */

export type HostingChoice = "managed" | "self-hosted";

export const HOSTING_CHOICES: ReadonlyArray<HostingChoice> = ["managed", "self-hosted"];

/** Matches `@jive-sh/server`'s `ORGANIZATION_NAME` rule: 3 to 64 lowercase letters, digits and inner hyphens. */
const ORGANIZATION_NAME = /^[a-z0-9](?:[a-z0-9-]{1,62}[a-z0-9])$/;
const CONNECTOR_SYSTEM = /^[a-z][a-z0-9-]{0,63}$/;
const SELF_HOSTED_URL = /^https?:\/\/[^/\s]+/;

export interface RawOrgInitFlags {
  readonly connector: e.Option.Option<string>;
  readonly repo: e.Option.Option<string>;
  readonly name: e.Option.Option<string>;
  readonly hosting: e.Option.Option<string>;
  readonly selfHostedUrl: e.Option.Option<string>;
  readonly adminKey: e.Option.Option<string>;
}

export interface ValidatedOrgInitPresets {
  readonly maybeConnector: e.Option.Option<string>;
  readonly maybeRepo: e.Option.Option<GitHubRepositoryName>;
  readonly maybeName: e.Option.Option<string>;
  readonly maybeHosting: e.Option.Option<HostingChoice>;
  readonly maybeSelfHostedUrl: e.Option.Option<string>;
  readonly maybeAdminKey: e.Option.Option<string>;
}

export interface FlagValidationFailure {
  readonly argument: string;
  readonly reason: string;
}

export function validateConnectorSystem(text: string): e.Result.Result<string, string> {
  const normalized = text.trim().toLowerCase();
  if (!CONNECTOR_SYSTEM.test(normalized)) {
    return e.Result.fail("must be a lowercase connector system name (e.g. github)");
  }
  return e.Result.succeed(normalized);
}

export function validateOrganizationName(text: string): e.Result.Result<string, string> {
  const trimmed = text.trim();
  if (!ORGANIZATION_NAME.test(trimmed)) {
    return e.Result.fail("must be 3 to 64 lowercase letters, digits and inner hyphens");
  }
  return e.Result.succeed(trimmed);
}

export function validateHostingChoice(text: string): e.Result.Result<HostingChoice, string> {
  const normalized = text.trim().toLowerCase();
  if (normalized === "managed" || normalized === "self-hosted") return e.Result.succeed(normalized);
  return e.Result.fail('must be "managed" or "self-hosted"');
}

export function validateSelfHostedUrl(text: string): e.Result.Result<string, string> {
  const trimmed = text.trim();
  if (!SELF_HOSTED_URL.test(trimmed)) {
    return e.Result.fail("must be an http or https URL");
  }
  return e.Result.succeed(trimmed);
}

/** Validates an admin key without ever quoting its value in an error. */
export function validateAdminKey(text: string): e.Result.Result<string, string> {
  const trimmed = text.trim();
  if (trimmed.length === 0) return e.Result.fail("must not be empty");
  return e.Result.succeed(trimmed);
}

/**
 * Derives the default organization name slug from `<owner>/<name>` (`${owner}-${name}` lowercased, non-alphanumeric
 * runs collapsed to hyphens, trimmed and capped at 64 characters). Returns none if the slug is shorter than 3 chars.
 */
export function defaultOrgNameFromRepo({ owner, name }: GitHubRepositoryName): e.Option.Option<string> {
  const slug = `${owner}-${name}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  return ORGANIZATION_NAME.test(slug) ? e.Option.some(slug) : e.Option.none();
}

/** Validates every preset flag supplied on the command line before prompting or making network calls. */
export function validateOrgInitPresets(raw: RawOrgInitFlags): e.Result.Result<ValidatedOrgInitPresets, FlagValidationFailure> {
  const fail = (argument: string, reason: string) => e.Result.fail<FlagValidationFailure>({ argument, reason });

  let maybeConnector = e.Option.none<string>();
  if (e.Option.isSome(raw.connector)) {
    const parsed = validateConnectorSystem(raw.connector.value);
    if (e.Result.isFailure(parsed)) return fail("--connector", parsed.failure);
    maybeConnector = e.Option.some(parsed.success);
  }

  let maybeRepo = e.Option.none<GitHubRepositoryName>();
  if (e.Option.isSome(raw.repo)) {
    const parsed = parseRepositoryName(raw.repo.value.trim());
    if (e.Result.isFailure(parsed)) return fail("--repo", parsed.failure);
    maybeRepo = e.Option.some(parsed.success);
  }

  let maybeName = e.Option.none<string>();
  if (e.Option.isSome(raw.name)) {
    const parsed = validateOrganizationName(raw.name.value);
    if (e.Result.isFailure(parsed)) return fail("--name", parsed.failure);
    maybeName = e.Option.some(parsed.success);
  }

  let maybeHosting = e.Option.none<HostingChoice>();
  if (e.Option.isSome(raw.hosting)) {
    const parsed = validateHostingChoice(raw.hosting.value);
    if (e.Result.isFailure(parsed)) return fail("--hosting", parsed.failure);
    maybeHosting = e.Option.some(parsed.success);
  }

  let maybeSelfHostedUrl = e.Option.none<string>();
  if (e.Option.isSome(raw.selfHostedUrl)) {
    const parsed = validateSelfHostedUrl(raw.selfHostedUrl.value);
    if (e.Result.isFailure(parsed)) return fail("--self-hosted-url", parsed.failure);
    maybeSelfHostedUrl = e.Option.some(parsed.success);
  }

  let maybeAdminKey = e.Option.none<string>();
  if (e.Option.isSome(raw.adminKey)) {
    const parsed = validateAdminKey(raw.adminKey.value);
    if (e.Result.isFailure(parsed)) return fail("--admin-key", parsed.failure);
    maybeAdminKey = e.Option.some(parsed.success);
  }

  if (e.Option.contains(maybeHosting, "managed") && (e.Option.isSome(maybeSelfHostedUrl) || e.Option.isSome(maybeAdminKey))) {
    return fail("--hosting", "--self-hosted-url and --admin-key only apply when --hosting is self-hosted");
  }

  return e.Result.succeed({ maybeConnector, maybeRepo, maybeName, maybeHosting, maybeSelfHostedUrl, maybeAdminKey });
}

/** Required flags that are still missing when running without an interactive terminal. */
export function missingNonInteractiveFlags(presets: ValidatedOrgInitPresets): ReadonlyArray<string> {
  const missing: Array<string> = [];
  if (e.Option.isNone(presets.maybeConnector)) missing.push("--connector");
  if (e.Option.isNone(presets.maybeRepo)) missing.push("--repo");
  if (e.Option.isNone(presets.maybeName)) missing.push("--name");
  if (e.Option.isNone(presets.maybeHosting)) missing.push("--hosting");
  if (e.Option.contains(presets.maybeHosting, "self-hosted")) {
    if (e.Option.isNone(presets.maybeSelfHostedUrl)) missing.push("--self-hosted-url");
    if (e.Option.isNone(presets.maybeAdminKey)) missing.push("--admin-key");
  }
  return missing;
}
