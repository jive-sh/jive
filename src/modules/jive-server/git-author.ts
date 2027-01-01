import * as e from "effect";
import { parseGitIdentity, type GitIdentity } from "@/modules/git/identity";
import { parseRepositoryName } from "@/modules/github/repository-name";
import type { Session } from "./interface";
import { isGitHubOwnerLogin, type DiscoveredConnection } from "./organization-connectors";
import { ORG_SESSION_TOKEN_PREFIX } from "./org-session-token";

export interface GitAuthorRequest {
  readonly session: Session;
  readonly organization: string;
  readonly repository: string;
  readonly owner: string;
  readonly connection: Pick<DiscoveredConnection, "mount" | "connectionId">;
}

export interface GitAuthorFailure {
  readonly kind: "unavailable" | "refused" | "failed";
  readonly reason: string;
}

interface GitAuthorLookup {
  readonly args: { readonly owner: string; readonly connection: string };
  readonly failed: GitAuthorFailure;
  readonly read: (reply: unknown) => e.Result.Result<GitIdentity, GitAuthorFailure>;
}

const unavailable = {
  missing_name: { fields: ["name"], detail: "The Git host account has no name." },
  missing_email: { fields: ["email"], detail: "The Git host account has no email address." },
  missing_author: { fields: ["name", "email"], detail: "The Git host account has no name or email address." },
  unverified_email: { fields: ["email"], detail: "The Git host account has no verified email address." },
  unsupported_connector: { fields: [], detail: "This connector cannot supply a verified Git author." },
  provider_unavailable: { fields: [], detail: "The Git host could not supply a verified author." },
} as const;

// Only these fields can affect the local diagnosis. Provider prose is never a message or a discriminator.
const decodeReply = e.Schema.decodeUnknownOption(
  e.Schema.Union([
    e.Schema.Struct({
      status: e.Schema.Literal("resolved"),
      connectionId: e.Schema.String,
      mount: e.Schema.String,
      author: e.Schema.Struct({ name: e.Schema.String, email: e.Schema.String }),
    }),
    e.Schema.Struct({
      status: e.Schema.Literal("unavailable"),
      code: e.Schema.Literals(e.Record.keys(unavailable)),
      missing: e.Schema.Array(e.Schema.Literals(["name", "email"])),
      reason: e.Schema.String,
    }),
    e.Schema.Struct({ status: e.Schema.Literal("refused"), reason: e.Schema.String }),
  ]),
);

const unsafeText = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const validToken = (value: string) =>
  typeof value === "string" && /^\S+$/.test(value) && !unsafeText.test(value) && !value.startsWith(ORG_SESSION_TOKEN_PREFIX);

interface MemberCheck {
  readonly session: Session;
  readonly maybeCurrent: e.Option.Option<Session>;
}

export function sameGitAuthorMember({ session, maybeCurrent }: MemberCheck): boolean {
  return validToken(session.sessionToken) && e.Option.exists(maybeCurrent, (current) => current.sessionToken === session.sessionToken);
}

/** Bind the response check to the exact discovery selection, even if the caller later replaces it. */
export function gitAuthorLookup(request: GitAuthorRequest): e.Result.Result<GitAuthorLookup, string> {
  const { owner, organization, repository, session } = request;
  const { mount, connectionId } = request.connection;
  const { sessionToken } = session;
  const parsed = parseRepositoryName(repository);
  const credential = /(?:github_pat_|gh[pousr]_)[a-zA-Z0-9_]+/;
  const unsafe = (value: string) =>
    unsafeText.test(value) || value.includes(sessionToken) || value.includes(ORG_SESSION_TOKEN_PREFIX) || credential.test(value);
  if (
    !validToken(sessionToken) ||
    !isGitHubOwnerLogin(owner) ||
    e.Result.isFailure(parsed) ||
    !isGitHubOwnerLogin(parsed.success.owner) ||
    parsed.success.owner.toLowerCase() !== owner.toLowerCase() ||
    !/^[a-zA-Z0-9_.-]+$/.test(parsed.success.name) ||
    !/^[^\s:@/]+$/.test(organization) ||
    !/^[^:\s@/]+:[^:\s@/]+$/.test(connectionId) ||
    connectionId.slice(0, connectionId.indexOf(":")) !== mount ||
    [repository, owner, organization, connectionId].some(unsafe)
  ) {
    return e.Result.fail("Invalid Git author selection. Check the repository and select an eligible Git host connection again.");
  }

  const target = `${repository} using ${connectionId} in ${organization}`;
  const failed: GitAuthorFailure = {
    kind: "failed",
    reason: `Git author lookup failed for ${target}. Check the organization server and connection, then retry.`,
  };
  return e.Result.succeed({
    args: { owner, connection: connectionId },
    failed,
    read(value: unknown): e.Result.Result<GitIdentity, GitAuthorFailure> {
      const maybeReply = decodeReply(value);
      if (e.Option.isNone(maybeReply)) return e.Result.fail(failed);
      const reply = maybeReply.value;
      if (reply.status === "refused") {
        return e.Result.fail({
          kind: "refused",
          reason: `The organization refused Git author lookup for ${target}. Check membership and connection access, then retry.`,
        });
      }
      if (reply.status === "unavailable") {
        const { fields, detail } = unavailable[reply.code];
        if (fields.length !== reply.missing.length) return e.Result.fail(failed);
        if (fields.some((field, index) => !e.Option.contains(e.Array.get(reply.missing, index), field))) return e.Result.fail(failed);
        const fix = fields.length === 0 ? "Try again later" : "Correct the Git host account details";
        return e.Result.fail({
          kind: "unavailable",
          reason: `No verified Git author for ${target}. ${detail} ${fix} or select another eligible connection and retry.`,
        });
      }
      if (reply.mount !== mount || reply.connectionId !== connectionId) return e.Result.fail(failed);
      const { name, email } = reply.author;
      const identity = parseGitIdentity(reply.author);
      if (
        e.Result.isFailure(identity) ||
        identity.success.name !== name ||
        identity.success.email !== email ||
        unsafe(name) ||
        unsafe(email) ||
        !/^[^@]+@[^@]+$/.test(email)
      ) {
        return e.Result.fail(failed);
      }
      return e.Result.succeed(identity.success);
    },
  });
}
