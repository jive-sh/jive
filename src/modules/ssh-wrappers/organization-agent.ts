import * as e from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { EffectGen } from "effective-modules";
import { OSPlatform, type IOSPlatform } from "jive-abstract-library";
import { OrganizationConfig } from "@/modules/git/organization-config";
import { invocationSocket } from "@/modules/signing-agent/organization-client";
import type { OpenOrganizationAgent, OrganizationAgentKey, OrganizationAgentOpened, OrganizationUse } from "@/modules/signing-agent/organization-protocol";
import type { WrapperRoute } from "./organization-invocation";
import { currentOrganizationKey } from "./organization-key";
import { signingInput } from "./signing-input";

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
  const repository = function* () {
    const context = yield* gitContext(os);
    if (e.Option.isNone(context) || context.value.organization !== organization ||
        context.value.accountId !== key.accountId || context.value.organizationId !== key.organizationId ||
        (route._tag === "GitTransport" && context.value.url !== route.url)) return yield* e.Effect.fail("Refused");
    return { ...context.value, publicKeyFile };
  };
  let use: OrganizationUse;
  let stdin: ChildProcess.CommandInput = "inherit";
  if (route._tag === "Ssh") {
    use = { ...selection, _tag: "Ssh", user: route.user, host: route.host, port: route.port };
  } else if (route._tag === "GitTransport") {
    use = { ...(yield* repository()), _tag: "GitTransport", operation: route.operation };
  } else {
    const target = route._tag === "GitSign"
      ? { ...(yield* repository()), _tag: "GitSign" as const }
      : { ...selection, _tag: "SignFile" as const, namespace: route.namespace };
    const input = yield* signingInput({ route, homeDirectory });
    use = { ...target, digest: input.digest };
    stdin = input.stdin;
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
  if (stdin !== "inherit") {
    // OSPlatform only accepts stdio modes. Effect can pipe bytes to the direct OpenSSH child.
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = ChildProcess.make(process.command, process.args, { ...terminal, stdin, env, detached: false });
    return e.Option.some<number>(yield* spawner.exitCode(command));
  }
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
