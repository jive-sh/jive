import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { OSPlatform, type IOSPlatform } from "jive-abstract-library";
import { createHash } from "node:crypto";
import { OrganizationConfig } from "@/modules/git/organization-config";
import { invocationSocket } from "@/modules/signing-agent/organization-client";
import type { OpenOrganizationAgent, OrganizationAgentKey, OrganizationAgentOpened, OrganizationUse } from "@/modules/signing-agent/organization-protocol";
import type { WrapperRoute } from "./organization-invocation";
import { currentOrganizationKey } from "./organization-key";

/**
 * Proposed daemon interface. The daemon must bind the local key to this login, recheck the exact
 * operation (including repository identity and live grants) at each signature, and close the single-use
 * agent with this scope. Neither a Git grant nor a cache hit authorizes direct SSH or file signing.
 */
export interface OrganizationAgent {
  currentKey(organization: string): EffectGen<typeof OrganizationAgentKey.Type, "Refused">;
  open(request: typeof OpenOrganizationAgent.Type): EffectGen<typeof OrganizationAgentOpened.Type, "Refused", e.Scope.Scope>;
}

interface Invocation {
  readonly route: WrapperRoute;
  readonly homeDirectory: string;
  readonly inherited: Readonly<Record<string, string | undefined>>;
  readonly maybeAgent: e.Option.Option<OrganizationAgent>;
}

function* gitContext(os: IOSPlatform) {
  const directory = yield* os.getCurrentDirectory();
  return yield* new OrganizationConfig(os, { directory }).sshContext();
}

function* fileDigest({ file, hash: algorithm }: Extract<WrapperRoute, { _tag: "GitSign" | "SignFile" }>) {
  const fs = yield* e.FileSystem.FileSystem;
  const hash = createHash(algorithm);
  yield* e.Stream.runForEach(fs.stream(file), bytes => e.Effect.sync(() => { hash.update(bytes); }));
  return hash.digest("hex");
}

const terminal = { stdin: "inherit", stdout: "inherit", stderr: "inherit" } as const;

function* invoke({ route, homeDirectory, inherited, maybeAgent }: Invocation) {
  if (route._tag === "Legacy") return e.Option.none<number>();
  if (route._tag === "Refused") return yield* e.Effect.fail("Refused");
  const os = yield* OSPlatform;
  if (route._tag === "LegacyGit") {
    if (e.Option.isSome(yield* gitContext(os))) return yield* e.Effect.fail("Refused");
    return e.Option.none<number>();
  }
  if (route._tag === "Probe") {
    const result = yield* os.spawnProcess({
      ...terminal, command: "ssh",
      args: ["-G", "-o", "IdentityAgent=none", "-o", "IdentityFile=none", "-o", "IdentitiesOnly=yes", ...route.args],
    });
    return e.Option.some(result.exitCode);
  }
  if (e.Option.isNone(maybeAgent)) return yield* e.Effect.fail("Refused");
  const agent = maybeAgent.value;
  const { organization, publicKeyFile } = route;
  const key = yield* agent.currentKey(organization);
  if (key.organization !== organization || !key.accountId || !key.organizationId ||
      !e.Option.contains(yield* currentOrganizationKey({ homeDirectory, organization, publicKey: key.publicKey }), publicKeyFile)) {
    return yield* e.Effect.fail("Refused");
  }
  const selection = { organization, publicKeyFile, accountId: key.accountId, organizationId: key.organizationId };
  let use: OrganizationUse;
  if (route._tag === "Ssh") {
    use = { ...selection, _tag: "Ssh", user: route.user, host: route.host, port: route.port };
  } else if (route._tag === "SignFile") {
    use = { ...selection, _tag: "SignFile", namespace: route.namespace, digest: yield* fileDigest(route) };
  } else {
    const context = yield* gitContext(os);
    if (e.Option.isNone(context) || context.value.organization !== organization ||
        context.value.accountId !== key.accountId || context.value.organizationId !== key.organizationId ||
        (route._tag === "GitTransport" && context.value.url !== route.url)) return yield* e.Effect.fail("Refused");
    const git = { ...context.value, publicKeyFile };
    use = route._tag === "GitSign"
      ? { ...git, _tag: "GitSign", digest: yield* fileDigest(route) }
      : { ...git, _tag: "GitTransport", operation: route.operation };
  }
  const { socketPath } = yield* agent.open({ _tag: "OpenOrganizationAgent", generation: key.generation, use });
  if (!invocationSocket({ homeDirectory, socketPath }) ||
      !e.Option.contains(yield* currentOrganizationKey({ homeDirectory, organization, publicKey: key.publicKey }), publicKeyFile)) {
    return yield* e.Effect.fail("Refused");
  }
  const env = { ...inherited, ...(route._tag === "Ssh" ? { HOME: homeDirectory } : {}), SSH_AUTH_SOCK: socketPath };
  // OpenSSH normally expands ~ from the password database. Use the same home and host-key
  // algorithm as the daemon's pin lookup, including when Jive runs with an isolated HOME.
  const destination = route._tag === "Ssh" ? [
    "-o", "UserKnownHostsFile=${HOME}/.ssh/known_hosts", "-o", "StrictHostKeyChecking=yes",
    "-o", "HostKeyAlgorithms=ssh-ed25519", "-o", "UpdateHostKeys=no",
  ] : [];
  // -U requires the agent. For ssh, consume -i here and allow only the scoped agent's single key:
  // ssh skips a missing -i and can otherwise load a default or a substituted private key from disk.
  const process = route._tag === "GitSign" || route._tag === "SignFile"
    ? { command: "/usr/bin/ssh-keygen", args: [
      ...(route.quiet ? ["-q"] : []), "-Y", "sign", "-U", "-n", route.namespace,
      "-f", publicKeyFile, "-O", "hashalg=" + route.hash, "--", route.file,
    ] }
    : { command: "/usr/bin/ssh", args: [
      "-F", "none", "-o", "IdentityFile=none", "-o", "BatchMode=yes", "-o", "PreferredAuthentications=publickey",
      ...destination, ...route.args,
    ] };
  const result = yield* os.spawnProcess({ ...terminal, ...process, env });
  return e.Option.some(result.exitCode);
}

/** None is reserved for legacy calls. An unavailable integration, rejected request or failed child never retries. */
export const runOrganizationWrapper = (input: Invocation) => e.Effect.gen(function* () {
  const result = yield* e.Effect.result(e.Effect.scoped(e.Effect.gen(() => invoke(input))));
  if (e.Result.isSuccess(result)) return result.success;
  yield* e.Effect.logError("Cannot confirm this SSH identity and operation. Check your Jive sign-in and organization access.");
  return e.Option.some(255);
});
