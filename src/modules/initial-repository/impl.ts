import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { BadPreconditionsError, NotLoggedInError } from "@/errors";
import { modules } from "@/modules";
import { githubHttpsUrl, repoOfGitHubRemote } from "@/modules/git/github-remote";
import type { Session } from "@/modules/jive-server/interface";
import { isGitHubOwnerLogin, type SerializedResourceType } from "@/modules/jive-server/organization-connectors";
import { ChallengeId } from "@/modules/jive-server/organization-two-factor";
import { OrgConnectorFailed } from "@/modules/org-connectors/interface";
import { actionInputSchemaOf, buildOnPayload, isValidatorJson, resolveActionSchema, validateValueAgainstValidator } from "@/modules/org-connectors/schema-args";
import { Committed, InitialCommitAnswer, Preparation, type IInitialRepository, type InitialRepositoryAnswer, type InitialRepositoryError } from "./interface";

const prepare = "prepareInitialRepository";
const complete = "completeInitialCommit";
const target = { provider: "git-host", resource: "repository", maybeWorkflow: e.Option.none<string>() };
const failed = (reason: string) => new OrgConnectorFailed({ reason, maybeFix: e.Option.none() });
const strict = { onExcessProperty: "error" } as const;
const readPreparation = e.Schema.decodeUnknownOption(Preparation, strict);
const readCommitted = e.Schema.decodeUnknownOption(Committed, strict);
const readAnswer = e.Schema.decodeUnknownOption(InitialCommitAnswer, strict);

function initialOperation(resource: SerializedResourceType, action: typeof prepare | typeof complete) {
  // A first write must leave a way to resume against both IDs, even if this call sends neither.
  const operationFor = (name: string, fields: ReadonlyArray<string>) => {
    const schema = actionInputSchemaOf({ provider: target.provider, resourceType: resource, action: name });
    const matches = resource.operations.filter((operation) => operation.name === name);
    return e.Option.filter(
      e.Array.head(matches),
      (operation) =>
        e.Result.isSuccess(schema) &&
        schema.success.action === name &&
        matches.length === 1 &&
        operation.requires === "provision" &&
        e.Option.contains(operation.authorizeAt, "createdIn") &&
        operation.idArguments.length === 0 &&
        isValidatorJson(operation.returns) &&
        operation.returns.type === "union" &&
        ["visibility", "defaultBranch", "requireSignedCommits", ...fields].every((field) => Object.hasOwn(operation.args, field)),
    );
  };
  return e.Option.map(
    e.Option.all({
      [prepare]: operationFor(prepare, ["expectedRepositoryImmutableId", "expectedOwnerImmutableId", "expectedCommit"]),
      [complete]: operationFor(complete, ["repositoryImmutableId", "ownerImmutableId", "commit"]),
    }),
    (operations) => operations[action],
  );
}

const commonArguments = ({ repo, visibility, defaultBranch }: typeof Preparation.Type) =>
  ({
    id: `${repo.org}/${repo.repo}`,
    visibility,
    defaultBranch,
    requireSignedCommits: true,
  }) as const;

function preparation(input: typeof Preparation.Type) {
  return {
    action: prepare,
    input,
    args: {
      ...commonArguments(input),
      ...(input._tag === "New" ? {} : { expectedRepositoryImmutableId: input.immutableId, expectedOwnerImmutableId: input.ownerImmutableId }),
      ...(input._tag === "Committed" ? { expectedCommit: input.commit } : {}),
    },
  } as const;
}

function completion(input: typeof Committed.Type) {
  return {
    action: complete,
    input,
    args: { ...commonArguments(input), repositoryImmutableId: input.immutableId, ownerImmutableId: input.ownerImmutableId, commit: input.commit },
  } as const;
}

export class InitialRepositoryImpl
  extends implementing(modules.initialRepository).uses(modules.session, modules.daemonClient, modules.jiveServer)
  implements IInitialRepository
{
  *prepareInitialRepository(request: typeof Preparation.Type, user: Session): ReturnType<IInitialRepository["prepareInitialRepository"]> {
    const maybeInput = readPreparation(request);
    if (e.Option.isNone(maybeInput)) return yield* failed("Invalid initial repository request.");
    const answer = yield* this.invoke(preparation(maybeInput.value), user);
    if (answer.status === "missing") return yield* failed("Unexpected missing repository during preparation.");
    if (answer.status === "inProgress" && (!Number.isSafeInteger(answer.retryAfterSeconds) || answer.retryAfterSeconds < 0)) {
      return yield* failed("Invalid repository creation retry interval.");
    }
    return answer;
  }

  *completeInitialCommit(request: typeof Committed.Type, user: Session): ReturnType<IInitialRepository["completeInitialCommit"]> {
    const maybeInput = readCommitted(request);
    if (e.Option.isNone(maybeInput)) return yield* failed("Invalid initial commit request.");
    const answer = yield* this.invoke(completion(maybeInput.value), user);
    if (answer.status === "awaitingInitialCommit" || answer.status === "inProgress") return yield* failed("Unexpected initial commit response.");
    return answer;
  }

  private *invoke(
    { action, input, args }: ReturnType<typeof preparation> | ReturnType<typeof completion>,
    user: Session,
  ): EffectGen<InitialRepositoryAnswer, InitialRepositoryError> {
    const { repo, organization } = input;
    const url = githubHttpsUrl(repo);
    if (!isGitHubOwnerLogin(repo.org) || repo.repo.length > 100 || !e.Option.exists(repoOfGitHubRemote(url), (parsed) => parsed.equals(repo))) {
      return yield* failed("Invalid GitHub repository name.");
    }
    const { session, daemonClient, jiveServer } = this.dependencies;
    const maybeUser = yield* session.currentUser();
    if (e.Option.isNone(maybeUser)) return yield* new NotLoggedInError({ maybeReason: e.Option.none() });
    if (maybeUser.value.sessionToken !== user.sessionToken) return yield* failed("The signed-in session changed before repository setup.");
    if ((yield* daemonClient.resolveGitHostOrganization(repo.org)) !== organization) {
      return yield* failed("The Git host owner no longer resolves to the selected Jive organization.");
    }
    const catalog = yield* jiveServer.discoverOrganizationConnectors({ session: user, organization });
    if (catalog.status === "refused") return yield* failed(catalog.reason);
    const maybeDefault = e.Record.get(catalog.defaults, target.provider);
    if (e.Option.isNone(maybeDefault) || maybeDefault.value.provider !== target.provider || maybeDefault.value.connectionId === "") {
      return yield* failed("The organization has no Git host connection.");
    }
    const connection = maybeDefault.value;
    const route = { ...target, action, maybeConnector: e.Option.some(connection.connectionId) };
    const resolved = resolveActionSchema({ ...route, catalog, callerKind: "user" });
    if (e.Result.isFailure(resolved)) return yield* failed(resolved.failure);
    const { connector, resourceType, input: actionSchema } = resolved.success;
    const maybeOperation = initialOperation(resourceType, action);
    if (
      resourceType.name !== target.resource ||
      resolved.success.action !== action ||
      connector.mount !== connection.mount ||
      connector.connector !== connection.connector ||
      !connector.connections.some((entry) => entry.connectionId === connection.connectionId) ||
      resourceType.module !== "repositories" ||
      e.Option.isNone(maybeOperation)
    ) {
      return yield* failed("The Git host does not support protected first commits with both immutable IDs.");
    }
    const payload = yield* e.Effect.try({
      try: () => buildOnPayload({ actionSchema, maybeBaseInput: e.Option.some(args), flags: [] }),
      catch: () => failed("The Git host supplied an invalid operation schema."),
    });
    if (e.Result.isFailure(payload)) return yield* failed(payload.failure);
    if (!e.Option.exists(yield* session.currentUser(), (current) => current.sessionToken === user.sessionToken)) {
      return yield* failed("The signed-in session changed during repository lookup.");
    }
    const reply = yield* jiveServer.invokePinnedOrganizationConnector({
      ...route,
      session: user,
      organization,
      expectedOrganizationUuid: input.organizationUuid,
      args: payload.success,
    });
    if (reply.status === "refused") return yield* failed(reply.reason);
    if (reply.status === "two_factor_required") {
      if (!e.Schema.is(ChallengeId)(reply.challengeId)) return yield* failed("The organization returned an invalid approval request ID.");
      return yield* new BadPreconditionsError({
        cause: `Repository setup requires approval. Request ID: ${reply.challengeId}.`,
        fix: `Review the request with jive org ${organization} two-factor list before retrying`,
      });
    }
    if (
      reply.connection.connectionId !== connection.connectionId ||
      reply.connection.mount !== connection.mount ||
      reply.connection.connector !== connection.connector ||
      reply.connection.source !== "explicit"
    ) {
      return yield* failed("A different Git host connection answered the request.");
    }
    const maybeAnswer = readAnswer(reply.result);
    if (e.Option.isNone(maybeAnswer)) return yield* failed("The Git host returned an invalid initial commit response.");
    const answer = maybeAnswer.value;
    if (answer.status === "refused") return yield* failed(answer.reason);
    const checked = yield* e.Effect.try({
      try: () => validateValueAgainstValidator(reply.result, maybeOperation.value.returns, action),
      catch: () => failed("The Git host supplied an invalid result schema."),
    });
    if (e.Result.isFailure(checked)) return yield* failed("The Git host response does not match its operation schema.");
    if (answer.status === "missing" || answer.status === "inProgress") return answer;
    const repository = answer.status === "ready" ? answer.resource : answer.repository;
    const id = args.id.toLowerCase();
    if (
      repository.id.toLowerCase() !== id ||
      repository.organization.toLowerCase() !== repo.org.toLowerCase() ||
      repository.name.toLowerCase() !== repo.repo.toLowerCase() ||
      repository.url.toLowerCase() !== url.toLowerCase() ||
      !e.Option.exists(repoOfGitHubRemote(repository.url), (named) => named.org === repository.organization && named.repo === repository.name) ||
      repository.visibility !== input.visibility ||
      repository.defaultBranch !== input.defaultBranch ||
      (input._tag !== "New" && (repository.immutableId !== input.immutableId || repository.ownerImmutableId !== input.ownerImmutableId))
    ) {
      return yield* failed("The Git host returned a different repository, owner, visibility or target branch.");
    }
    if (answer.status === "ready" && (input._tag !== "Committed" || answer.commit !== input.commit)) {
      return yield* failed("The Git host did not confirm the expected signed root commit.");
    }
    return answer;
  }
}
