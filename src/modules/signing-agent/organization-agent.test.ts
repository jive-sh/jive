import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { createConnection } from "node:net";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { JiveServerRefused } from "@/modules/jive-server/interface";
import { sshInvocation, sshKeygenInvocation } from "@/modules/ssh-wrappers/command-line";
import { signingRoute, transportRoute } from "@/modules/ssh-wrappers/organization-invocation";
import { OrganizationAgent } from "./organization-agent";
import { authorizeInvocation, readAgentKey, type AgentDependencies, type OrganizationSsh } from "./organization-authority";
import type { OrganizationUse } from "./organization-protocol";
import { openAgentSocket } from "./organization-socket";
import { authentication, signedFile } from "./organization-wire";
import { failure, frame, identitiesAnswer, signResponse, sshString, takeMessages } from "./protocol";

const text = (value: string) => sshString(Buffer.from(value));
const blob = (bytes: Uint8Array) => e.Bytes.concat([text("ssh-ed25519"), sshString(bytes)]);
const keyBlob = blob(new Uint8Array(32).fill(7));
const publicKey = "ssh-ed25519 " + Buffer.from(keyBlob).toString("base64");
const digest = "01".repeat(64);
const signature = blob(new Uint8Array(64));
const request = (data: Uint8Array, key = keyBlob) =>
  e.Bytes.concat([Uint8Array.of(13), sshString(key), sshString(data), new Uint8Array(4)]);

// Public verification vector from RFC 8032 section 7.1, TEST SHA(abc). No fixture holds a private key.
const hostKey = blob(Buffer.from("ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf", "hex"));
const sessionId = Buffer.from(
  "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a" +
  "2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f", "hex");
const proof = Buffer.from(
  "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b589" +
  "09351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704", "hex");
const binding = e.Bytes.concat([
  Uint8Array.of(27), text("session-bind@openssh.com"), sshString(hostKey),
  sshString(sessionId), sshString(blob(proof)), Uint8Array.of(0),
]);

const generation = 12;
const member = { organization: "acme", organizationId: "org1", accountId: "person1" };
const candidate = {
  organization: member.organization, repository: { owner: "Team", name: "Site" }, immutableId: "11",
  ownerImmutableId: "22", connectionId: "forge:one", label: "work", observationId: "a".repeat(64),
};
const git = {
  url: "git@github.com:Team/Site.git", connectionId: candidate.connectionId,
  immutableId: candidate.immutableId, ownerImmutableId: candidate.ownerImmutableId,
  gitIdentity: { name: "A User", email: "a@example.invalid" },
};
const refuse = () => new JiveServerRefused({ call: "fixture", reason: "private fixture diagnostic" });

function* fixture() {
  const fs = yield* e.FileSystem.FileSystem;
  const homeDirectory = yield* fs.makeTempDirectoryScoped({ directory: process.cwd(), prefix: ".ja-" });
  const { sshDirectory } = jiveHomePaths(homeDirectory);
  yield* fs.makeDirectory(sshDirectory, { recursive: true });
  const publicKeyFile = sshDirectory + "/acme.pub";
  yield* fs.writeFileString(publicKeyFile, publicKey + "\n");
  const selection = { ...member, publicKeyFile };
  const file = { ...selection, _tag: "SignFile", namespace: "file", digest } as const;
  const commit = { ...selection, ...git, _tag: "GitSign", digest } as const;
  const host = { ...selection, _tag: "Ssh", user: "dev", host: "host.invalid", port: 2022 } as const;
  const push = { ...selection, ...git, _tag: "GitTransport", operation: "push" } as const;
  const session = { generation, sessionToken: "fixture", expiresAt: Date.now() + 60000 };
  const state = {
    signedIn: true, current: true, live: true, active: true, tracked: true, granted: true,
    accountId: member.accountId, organizationId: member.organizationId, provider: "provider1",
    registeredProvider: "provider1", registeredKey: publicKey, registeredOrganization: member.organizationId,
    observed: candidate, observationId: candidate.observationId, pin: hostKey, expiry: session.expiresAt,
    author: git.gitIdentity, afterSign: () => {}, repositoryReads: 0, grantChecks: 0,
    calls: new Array<Parameters<OrganizationSsh["sign"]>[0]>(),
  };
  const grant = () => ({
    accountId: state.accountId, organizationId: state.organizationId, publicKey: publicKey + " jive.sh", expiresAt: state.expiry,
  });
  const dependencies: AgentDependencies = {
    homeDirectory, active: () => state.active,
    sessions: {
      *readCurrent() { return state.signedIn ? e.Option.some(session) : e.Option.none(); },
      *isCurrent(original) { return state.current && original === session; },
      *checkWithServer(_original, options) {
        expect(options).toEqual({ renew: false });
        return state.live ? e.Option.some({ username: "name", session }) : e.Option.none();
      },
      *currentOrganizationKey(input) {
        if (!state.tracked || input.generation !== generation || input.organization !== member.organization) return e.Option.none();
        return e.Option.some({ organization: input.organization, organizationId: member.organizationId, publicKey });
      },
    },
    server: {
      *readDeclaredGit({ read }) {
        const binding = "f".repeat(64);
        if (read._tag === "Open") return {
          _tag: "Open" as const, accountId: member.accountId, binding, memberNames: [member.organization] as const,
        };
        if (read.binding !== binding) return yield* refuse();
        const { organization, connectionId, immutableId, ownerImmutableId, observationId } = state.observed;
        const connection = { organization, organizationId: member.organizationId, connectionId, immutableId, ownerImmutableId, observationId };
        const id = "team/site";
        if (read._tag === "Matches") return {
          _tag: "Matches" as const, binding, rows: [{ id, complete: true as const, connections: [connection] }],
        };
        if (read._tag !== "Recheck" || read.id !== id || read.observationId !== observationId ||
            !e.Equal.equals(state.observed, candidate)) return yield* refuse();
        state.repositoryReads++;
        return { ...read, status: "readOnly" as const, observationId: state.observationId, gitIdentity: state.author };
      },
    },
    ssh: {
      *currentMember() { return { ...member, accountId: state.accountId, organizationId: state.organizationId }; },
      *repository({ target }) {
        state.grantChecks++;
        if (!state.granted) return yield* refuse();
        return {
          ...grant(), target: { ...target, gitIdentity: state.author }, providerAccountId: state.provider, hostKey: state.pin,
          registration: {
            status: "registered" as const, organizationId: state.registeredOrganization,
            accountId: state.registeredProvider, publicKey: state.registeredKey,
          },
        };
      },
      *host({ target }) {
        state.grantChecks++;
        if (!state.granted) return yield* refuse();
        return { ...grant(), target, hostKey: state.pin };
      },
      *file({ target }) {
        state.grantChecks++;
        if (!state.granted) return yield* refuse();
        return { ...grant(), target };
      },
      *sign(input) {
        state.calls.push(input);
        state.afterSign();
        return { signature: Uint8Array.from(signature).buffer };
      },
    },
  };
  const open = (use: OrganizationUse) => e.Effect.gen(function* () {
    const signer = yield* authorizeInvocation({ ...dependencies, generation, use });
    return new OrganizationAgent({ use, signer });
  });
  return { state, dependencies, open, file, commit, host, push, publicKeyFile, fs };
}

const run = (body: () => EffectGen<void, unknown, e.FileSystem.FileSystem | e.Scope.Scope>) =>
  e.Effect.runPromise(e.Effect.gen(body).pipe(e.Effect.scoped, e.Effect.provide(BunServices.layer)));

test("a selected Git author and connection authorize only the exact SSHSIG once across connections", () => run(function* () {
  const { open, commit, file, state } = yield* fixture();
  const agent = yield* open(commit);
  const answer = agent.connection();
  expect(yield* answer(Uint8Array.of(11))).toEqual(identitiesAnswer([{ keyBlob, comment: "jive.sh" }]));
  const data = signedFile(commit);
  const sign = request(data);
  const flags = sign.slice();
  flags[flags.length - 1] = 1;
  for (const message of [
    Uint8Array.of(11, 0), Uint8Array.of(13), request(Buffer.from("raw")), request(signedFile(file)),
    request(signedFile({ ...commit, digest: "ff".repeat(64) })), request(data, hostKey),
    request(authentication({ sessionId, user: "git", keyBlob })), flags, e.Bytes.concat([sign, Uint8Array.of(0)]),
  ]) expect(yield* answer(message)).toEqual(failure());
  expect(state.calls).toHaveLength(0);
  const results = yield* e.Effect.all([answer(sign), agent.connection()(sign)], { concurrency: "unbounded" });
  expect(results).toContainEqual(signResponse(signature));
  expect(results).toContainEqual(failure());
  expect(state.calls).toHaveLength(1);
  const call = state.calls[0]!;
  expect(call.request.use).toEqual({
    operation: "sign", connectionId: "forge:one", repository: { id: "team/site", immutableId: "11", ownerImmutableId: "22" },
  });
  expect(new Uint8Array(call.request.data)).toEqual(data);
  expect(Object.keys(call.request).sort()).toEqual(["data", "publicKey", "use"]);
  expect(state.repositoryReads).toBe(3);
  expect(state.grantChecks).toBe(3);
}));

test("a file outside Git uses only its file grant, namespace and exact digest", () => run(function* () {
  const { file, commit, state, open } = yield* fixture();
  const answer = (yield* open(file)).connection();
  expect(yield* answer(request(signedFile(commit)))).toEqual(failure());
  expect(yield* answer(request(signedFile({ ...file, namespace: "other" })))).toEqual(failure());
  expect(yield* answer(request(signedFile(file)))).toEqual(signResponse(signature));
  expect(state.calls[0]?.request.use).toEqual({ operation: "file", namespace: "file" });
  expect(state.repositoryReads).toBe(0);
  expect(e.Result.isFailure(yield* e.Effect.result(open({ ...file, namespace: "git" })))).toBe(true);
}));

test("the daemon will not list or use the key after a login change", () => run(function* () {
  const { file, state, open } = yield* fixture();
  const answer = (yield* open(file)).connection();
  state.current = false;
  expect(yield* answer(Uint8Array.of(11))).toEqual(failure());
  expect(yield* answer(request(signedFile(file)))).toEqual(failure());
  expect(state.calls).toHaveLength(0);
}));

test("a SHA-256 file request cannot substitute another hash algorithm or release an invalid response", () => run(function* () {
  const { file, dependencies } = yield* fixture();
  const use = { ...file, digest: "12".repeat(32) };
  let attempts = 0;
  const ssh: OrganizationSsh = {
    ...dependencies.ssh,
    *sign() {
      attempts++;
      return { signature: new ArrayBuffer(64) };
    },
  };
  const signer = yield* authorizeInvocation({ ...dependencies, ssh, generation, use });
  const answer = new OrganizationAgent({ use, signer }).connection();
  expect(yield* answer(request(signedFile(file)))).toEqual(failure());
  expect(attempts).toBe(0);
  expect(yield* answer(request(signedFile(use)))).toEqual(failure());
  expect(yield* answer(request(signedFile(use)))).toEqual(failure());
  expect(attempts).toBe(1);
}));

test("a Git grant never authorizes a direct shell or a file and no direct grant is inferred from membership", () => run(function* () {
  const { file, host, commit, state, dependencies } = yield* fixture();
  const { currentMember, sign, repository, file: fileGrant, host: hostGrant } = dependencies.ssh;
  const gitOnly = { currentMember, sign, repository: repository! };
  const directOnly = { currentMember, sign, file: fileGrant!, host: hostGrant! };
  for (const use of [file, host, commit]) {
    const ssh = use._tag === "GitSign" ? directOnly : gitOnly;
    const result = yield* e.Effect.result(e.Effect.gen(() => authorizeInvocation({ ...dependencies, use, generation, ssh })));
    expect(e.Result.isFailure(result)).toBe(true);
  }
  expect(state.calls).toHaveLength(0);
  expect(state.grantChecks).toBe(0);
}));

test("SSH needs the pinned non-forwarded binding on the same connection and exactly the selected user", () => run(function* () {
  const { host, push, state, open } = yield* fixture();
  const direct = yield* open(host);
  const auth = (user: string) => request(authentication({ user, sessionId, keyBlob }));
  const answer = direct.connection();
  expect(yield* answer(auth("dev"))).toEqual(failure());
  const forwarded = binding.slice();
  forwarded[forwarded.length - 1] = 1;
  const tampered = binding.slice();
  tampered[tampered.length - 2] = 0;
  for (const bad of [forwarded, tampered, binding.slice(0, -1)]) expect(yield* direct.connection()(bad)).toEqual(failure());
  const rebound = direct.connection();
  expect(yield* rebound(binding)).toEqual(Uint8Array.of(6));
  expect(yield* rebound(binding)).toEqual(failure());
  expect(yield* rebound(auth("dev"))).toEqual(failure());
  expect(yield* answer(binding)).toEqual(Uint8Array.of(6));
  expect(yield* direct.connection()(auth("dev"))).toEqual(failure());
  expect(yield* answer(auth("git"))).toEqual(failure());
  expect(yield* answer(request(authentication({ user: host.user, keyBlob, sessionId: new Uint8Array(64) })))).toEqual(failure());
  expect(yield* answer(auth("dev"))).toEqual(signResponse(signature));
  expect(state.calls[0]?.request.use).toEqual({ operation: "ssh", user: "dev" });
  expect(state.calls[0]?.sessionBinding).toEqual(e.Option.some(binding));
  expect(state.repositoryReads).toBe(0);
  expect(e.Result.isFailure(yield* e.Effect.result(open({ ...host, host: "GitHub.com." })))).toBe(true);
  const transport = (yield* open(push)).connection();
  expect(yield* transport(binding)).toEqual(Uint8Array.of(6));
  expect(yield* transport(auth("git"))).toEqual(signResponse(signature));
  expect(state.calls[1]?.request.use).toEqual({
    operation: "push", connectionId: "forge:one", repository: { id: "team/site", immutableId: "11", ownerImmutableId: "22" },
  });
  state.pin = keyBlob;
  expect(yield* (yield* open({ ...push, operation: "fetch" })).connection()(binding)).toEqual(failure());
}));

test("host-bound SSH signs only the verified destination key, session and identity, including for Git transport", () => run(function* () {
  const { host, push, state, open } = yield* fixture();
  for (const use of [host, push]) {
    const agent = yield* open(use);
    const user = use._tag === "Ssh" ? use.user : "git";
    const fields = { sessionId, user, keyBlob, hostKey };
    const data = authentication(fields);
    const packet = (method: string) => e.Bytes.concat([
      sshString(sessionId), Uint8Array.of(50), text(user), text("ssh-connection"),
      text(method), Uint8Array.of(1), text("ssh-ed25519"), sshString(keyBlob), sshString(hostKey),
    ]);
    const expected = packet("publickey-hostbound-v00@openssh.com");
    expect(data).toEqual(expected);
    const forwarded = binding.slice();
    forwarded[forwarded.length - 1] = 1;
    const relay = agent.connection();
    expect(yield* relay(forwarded)).toEqual(failure());
    expect(yield* relay(binding)).toEqual(failure());
    expect(yield* relay(request(data))).toEqual(failure());
    const answer = agent.connection();
    expect(yield* answer(request(data))).toEqual(failure());
    expect(yield* answer(binding)).toEqual(Uint8Array.of(6));
    const calls = state.calls.length;
    for (const invalid of [
      authentication({ ...fields, hostKey: keyBlob }), authentication({ ...fields, keyBlob: hostKey }),
      authentication({ ...fields, sessionId: new Uint8Array(64) }), authentication({ ...fields, user: "other" }),
      packet("publickey-hostbound-v01@openssh.com"), packet("publickey"),
      data.slice(0, -sshString(hostKey).length), data.slice(0, -1), e.Bytes.concat([data, Uint8Array.of(0)]),
    ]) expect(yield* answer(request(invalid))).toEqual(failure());
    expect(state.calls).toHaveLength(calls);
    expect(yield* answer(request(data))).toEqual(signResponse(signature));
    expect(yield* answer(request(data))).toEqual(failure());
    expect(state.calls).toHaveLength(calls + 1);
    expect(new Uint8Array(state.calls[calls]!.request.data)).toEqual(expected);
    expect(state.calls[calls]!.sessionBinding).toEqual(e.Option.some(binding));
  }
}));

test("key lookup projects only the current login and stable public identity", () => run(function* () {
  const { dependencies, state } = yield* fixture();
  const lookup = () => e.Effect.gen(() => readAgentKey({ ...dependencies, organization: "acme" }));
  expect(yield* lookup()).toEqual({ _tag: "OrganizationAgentKey", generation, ...member, publicKey });
  state.organizationId = "replacement";
  expect(e.Result.isFailure(yield* e.Effect.result(lookup()))).toBe(true);
  state.organizationId = member.organizationId;
  state.signedIn = false;
  expect(e.Result.isFailure(yield* e.Effect.result(lookup()))).toBe(true);
}));

test("JIVE_SSH_ORG fills missing direct selectors, but the selected repository owns both explicit paths", () => run(function* () {
  const { dependencies, state, publicKeyFile, open, file, commit, push } = yield* fixture();
  const { homeDirectory } = dependencies;
  const direct = { homeDirectory, inherited: { JIVE_SSH_ORG: "acme" } };
  const conflict = { homeDirectory, inherited: { JIVE_SSH_ORG: "other" } };
  const shell = transportRoute({ ...direct, ...sshInvocation(["dev@host.invalid", "uptime"]) });
  const release = signingRoute({ ...direct, ...sshKeygenInvocation(["-Y", "sign", "-n", "file", "release.tar"]) });
  const sign = signingRoute({ ...conflict, ...sshKeygenInvocation(["-Y", "sign", "-n", "git", "-f", publicKeyFile, "commit"]) });
  const send = transportRoute({ ...conflict, ...sshInvocation(["-i", publicKeyFile, "git@github.com", "git-receive-pack 'Team/Site.git'"]) });
  if (shell._tag !== "Ssh" || release._tag !== "SignFile" || sign._tag !== "GitSign" || send._tag !== "GitTransport") {
    throw new Error("The wrapper lost the requested purpose");
  }
  for (const route of [shell, release, sign, send]) {
    expect(route.publicKeyFile).toBe(publicKeyFile);
    const key = yield* readAgentKey({ ...dependencies, organization: route.organization });
    expect(key.organizationId).toBe(member.organizationId);
  }
  yield* open({ ...file, namespace: release.namespace, publicKeyFile: release.publicKeyFile });
  yield* open({ ...commit, publicKeyFile: sign.publicKeyFile });
  yield* open({ ...push, url: send.url, operation: send.operation, publicKeyFile: send.publicKeyFile });
  expect(state.grantChecks).toBe(3);
  const unknown = yield* e.Effect.result(e.Effect.gen(() => readAgentKey({ ...dependencies, organization: "other" })));
  expect(e.Result.isFailure(unknown)).toBe(true);
  expect(state.calls).toHaveLength(0);
}));

test("a stale generation, name, account, case alias or path cannot select another login's key", () => run(function* () {
  const { dependencies, file, state, open, publicKeyFile } = yield* fixture();
  const stale = yield* e.Effect.result(e.Effect.gen(() => authorizeInvocation({ ...dependencies, generation: 11, use: file })));
  expect(e.Result.isFailure(stale)).toBe(true);
  for (const changed of [
    { organization: "account", publicKeyFile: jiveHomePaths(dependencies.homeDirectory).accountPublicKeyFile },
    { organization: "Acme" }, { organization: "../acme" }, { organizationId: "reused" }, { accountId: "other" },
    { publicKeyFile: publicKeyFile.replace("acme.pub", "ACME.pub") },
    { publicKeyFile: publicKeyFile.replace("acme.pub", "../ssh/acme.pub") },
    { publicKeyFile: publicKeyFile + ".pub" },
  ]) expect(e.Result.isFailure(yield* e.Effect.result(open({ ...file, ...changed })))).toBe(true);
  state.tracked = false;
  expect(e.Result.isFailure(yield* e.Effect.result(open(file)))).toBe(true);
  expect(state.grantChecks).toBe(0);
}));

test("hard links and a symlink to identical bytes cannot replace a selected key", () => run(function* () {
  const { state, open, file, publicKeyFile, fs } = yield* fixture();
  const answer = (yield* open(file)).connection();
  const alternate = publicKeyFile + ".other";
  yield* fs.link(publicKeyFile, alternate);
  expect(yield* answer(request(signedFile(file)))).toEqual(failure());
  yield* fs.remove(publicKeyFile);
  yield* fs.symlink(alternate, publicKeyFile);
  expect(e.Result.isFailure(yield* e.Effect.result(open(file)))).toBe(true);
  expect(state.calls).toHaveLength(0);
}));

test("a different declared repository, provider identity or selected connection cannot authorize the operation", () => run(function* () {
  const { state, open, commit } = yield* fixture();
  for (const changed of [
    { connectionId: "forge:two" }, { immutableId: "99" }, { ownerImmutableId: "33" },
    { url: "git@github.com:Team/Elsewhere.git" }, { url: "https://github.com/Team/Site.git" },
    { gitIdentity: { ...git.gitIdentity, email: "other@example.invalid" } },
  ]) expect(e.Result.isFailure(yield* e.Effect.result(open({ ...commit, ...changed })))).toBe(true);
  expect(state.calls).toHaveLength(0);
}));

test("a readable declaration cannot replace either registration on the selected provider account", () => run(function* () {
  for (const change of [{ registeredProvider: "other" }, { registeredKey: "" }, { registeredOrganization: "other" }]) {
    const { state, open, commit, push } = yield* fixture();
    Object.assign(state, change);
    for (const use of [commit, push]) expect(e.Result.isFailure(yield* e.Effect.result(open(use)))).toBe(true);
    expect(state.calls).toHaveLength(0);
  }
}));

test("recheck each sign and suppress an in-flight result after logout or loss of authority", () => run(function* () {
  for (const change of [
    { current: false }, { live: false }, { active: false }, { tracked: false }, { granted: false }, { expiry: 1 },
    { accountId: "another" }, { organizationId: "reused" }, { provider: "new" },
    { registeredProvider: "another" }, { registeredKey: "" }, { registeredOrganization: "other" },
    { observationId: "b".repeat(64) }, { observed: { ...candidate, immutableId: "999" } },
    { author: { ...git.gitIdentity, name: "Another User" } },
  ]) {
    const before = yield* fixture();
    const answer = (yield* before.open(before.commit)).connection();
    Object.assign(before.state, change);
    expect(yield* answer(request(signedFile(before.commit)))).toEqual(failure());
    expect(before.state.calls).toHaveLength(0);
    const during = yield* fixture();
    const delayed = (yield* during.open(during.commit)).connection();
    during.state.afterSign = () => { Object.assign(during.state, change); };
    expect(yield* delayed(request(signedFile(during.commit)))).toEqual(failure());
    expect(during.state.calls).toHaveLength(1);
  }
}));

const exchange = (input: { readonly socketPath: string; readonly message: Uint8Array }) =>
  e.Effect.callback<e.Option.Option<Uint8Array>>((resume) => {
    const socket = createConnection(input.socketPath);
    let received: Uint8Array = new Uint8Array();
    const none = () => resume(e.Effect.succeed(e.Option.none()));
    socket.once("connect", () => {
      const bytes = frame(input.message);
      socket.write(bytes.subarray(0, 2));
      socket.write(bytes.subarray(2));
    });
    socket.on("data", chunk => {
      received = e.Bytes.concat([received, chunk]);
      const message = takeMessages(received).messages[0];
      if (message) resume(e.Effect.succeed(e.Option.some(message)));
    });
    socket.once("error", none);
    socket.once("close", none);
    return e.Effect.sync(() => { socket.destroy(); });
  }).pipe(e.Effect.timeout("3 seconds"));

test("the private socket admits only its verified child, signs once, and disappears with its scope", () => run(function* () {
  const { file, dependencies, state, fs } = yield* fixture();
  const socketPath = yield* e.Effect.scoped(e.Effect.gen(function* () {
    let verified = false;
    const { socketPath } = yield* openAgentSocket({
      ...dependencies, owner: { accepts: () => verified }, request: { _tag: "OpenOrganizationAgent", generation, use: file },
    });
    expect((yield* fs.lstat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
    expect((yield* fs.lstat(socketPath)).mode & 0o777).toBe(0o600);
    const message = request(signedFile(file));
    expect(yield* exchange({ socketPath, message })).toEqual(e.Option.none());
    expect(state.calls).toHaveLength(0);
    verified = true;
    expect(yield* exchange({ socketPath, message })).toEqual(e.Option.some(signResponse(signature)));
    expect(yield* exchange({ socketPath, message })).toEqual(e.Option.some(failure()));
    expect(state.calls).toHaveLength(1);
    return socketPath;
  }));
  expect(yield* fs.exists(socketPath)).toBe(false);
  expect(yield* fs.exists(path.dirname(socketPath))).toBe(false);
}));

test("socket cleanup leaves an unexpected file in the invocation directory alone", () => run(function* () {
  const { dependencies, file, fs } = yield* fixture();
  const marker = yield* e.Effect.scoped(e.Effect.gen(function* () {
    const { socketPath } = yield* openAgentSocket({
      ...dependencies, owner: { accepts: () => false }, request: { _tag: "OpenOrganizationAgent", generation, use: file },
    });
    const marker = path.join(path.dirname(socketPath), "unrelated");
    yield* fs.writeFileString(marker, "keep");
    return marker;
  }));
  expect(yield* fs.readFileString(marker)).toBe("keep");
}));
