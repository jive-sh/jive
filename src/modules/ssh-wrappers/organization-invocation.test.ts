import { expect, test } from "bun:test";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { sshInvocation, sshKeygenInvocation } from "./command-line";
import { signingRoute, transportRoute } from "./organization-invocation";

const homeDirectory = path.resolve("fixture home");
const { accountPublicKeyFile, sshDirectory } = jiveHomePaths(homeDirectory);
const acme = path.join(sshDirectory, "acme.pub");
const defaults = { JIVE_SSH_ORG: "acme" };
type Environment = Readonly<Record<string, string>>;
const ssh = (args: string[], inherited: Environment = {}) =>
  transportRoute({ ...sshInvocation(args), homeDirectory, inherited });
const keygen = (args: string[], inherited: Environment = {}) =>
  signingRoute({ ...sshKeygenInvocation(args), homeDirectory, inherited });
const file = ["-Y", "sign", "-n", "file"];
const host = "alex@build.example";
const fetch = ["git@github.com", "git-upload-pack 'team/site.git'"];

test("JIVE_SSH_ORG selects the same flat public key for direct login, commands, tunnels and standalone signing", () => {
  const identity = { organization: "acme", publicKeyFile: acme };
  expect(ssh([host], defaults)).toMatchObject({ _tag: "Ssh", ...identity, user: "alex", host: "build.example", port: 22 });
  expect(ssh([host, "-p2222", "ls", "-i", "-G"], defaults)).toEqual(ssh(["-i", acme, host, "-p", "2222", "ls", "-i", "-G"]));
  expect(ssh(["-NL", "8080:localhost:80", "-R9090:localhost:90", "-l", "alex", "build.example"], defaults)).toMatchObject({
    _tag: "Ssh", ...identity, args: ["-N", "-L", "8080:localhost:80", "-R", "9090:localhost:90", "-l", "alex", "--", "build.example"],
  });
  expect(keygen([...file, "release.tar"], defaults)).toMatchObject({ _tag: "SignFile", ...identity, namespace: "file", file: "release.tar" });
  expect(keygen(["-Ysign", "-nfile", "-f" + acme, "release.tar"])).toEqual(keygen([...file, "release.tar"], defaults));
  expect(keygen(["-q", ...file, "-O", "hashalg=sha256", "release.tar"], defaults)).toMatchObject({
    _tag: "SignFile", ...identity, quiet: true, hash: "sha256",
  });
});

test("omitted and dash operands select stdin without changing the key or signing purpose", () => {
  for (const operands of [[], ["-"], ["--"], ["--", "-"]]) {
    expect(keygen([...file, ...operands], defaults)).toMatchObject({
      _tag: "SignFile", namespace: "file", file: "-", hash: "sha512", publicKeyFile: acme,
    });
    expect(keygen(["-Ysign", "-ngit", "-f", acme, ...operands], { JIVE_SSH_ORG: "other" })).toMatchObject({
      _tag: "GitSign", namespace: "git", file: "-", publicKeyFile: acme,
    });
    expect(keygen([...file, "-f", accountPublicKeyFile, ...operands])._tag).toBe("Legacy");
    expect(keygen([...file, ...operands])._tag).toBe("Refused");
  }
  for (const args of [
    ["-Ysign"], ["-Ysign", "-n", ""], ["-Ysign", "-n", "git\n"], [...file, "-n", "git", "-"],
    [...file, ""], [...file, "-", "other"], [...file, "other", "-"], [...file, "-", "-"],
    [...file, "-Ohashalg=sha1", "-"], [...file, "-f", "unmanaged", "-"],
  ]) expect(keygen(args, defaults)._tag).toBe("Refused");
});

test("explicit repository and direct paths win over conflicting and invalid defaults", () => {
  for (const JIVE_SSH_ORG of ["dance", "../acme", "", "account"]) {
    const env = { JIVE_SSH_ORG };
    const identity = { organization: "acme", publicKeyFile: acme };
    expect(ssh(["-i" + acme, "-o", "IdentitiesOnly=yes", "-oSendEnv=GIT_PROTOCOL", ...fetch], env)).toMatchObject({
      ...identity, _tag: "GitTransport", url: "git@github.com:team/site.git", operation: "fetch",
    });
    expect(ssh(["git@github.com", "-i", acme, "git-receive-pack '/team/site.git'"], env)).toMatchObject({
      ...identity, _tag: "GitTransport", url: "ssh://git@github.com/team/site.git", operation: "push",
    });
    expect(keygen(["-Y", "sign", "-n", "git", "-f", acme, "commit"], env)).toMatchObject({ ...identity, _tag: "GitSign" });
    expect(ssh([host, "-i", acme], env)).toMatchObject({ ...identity, _tag: "Ssh" });
    expect(keygen([...file, "-f", acme, "input"], env)).toMatchObject({ ...identity, _tag: "SignFile" });
  }
});

test("legacy calls keep their routes and verification never treats -f as a key selector", () => {
  expect(ssh([host, "echo", "-i", acme, "-G"])._tag).toBe("Legacy");
  expect(ssh(["-NL", "9000:localhost:80", host])._tag).toBe("Legacy");
  expect(ssh(["-G", "-F", "/dev/null", "example.com"])._tag).toBe("Legacy");
  expect(ssh(fetch)._tag).toBe("LegacyGit");
  expect(ssh(["-o", "IdentityFile /nowhere/key", host])._tag).toBe("Legacy");
  expect(ssh(["-oIdentityFile=" + acme, host])._tag).toBe("Refused");
  expect(ssh(["-o", "IdentityFile ~/.jive/ssh/acme.pub", host])._tag).toBe("Refused");
  expect(keygen([...file, "-f", accountPublicKeyFile, "outside"])._tag).toBe("Legacy");
  expect(keygen(["-Y", "sign", "-n", "git", "-f", accountPublicKeyFile, "commit"])._tag).toBe("LegacyGit");
  for (const args of [
    ["-Y", "verify", "-f", "allowed_signers", "-I", "principal", "-n", "git", "-s", "commit.sig"],
    ["-Y", "find-principals", "-f", "allowed_signers", "-s", "commit.sig"],
    ["-Y", "check-novalidate", "-n", "git", "-s", "commit.sig"],
    ["-lf", acme], ["-q", "-t", "ed25519", "-N", "", "-f", "new-key"],
  ]) expect(keygen(args, { JIVE_SSH_ORG: "../invalid" })._tag).toBe("Legacy");
  expect(ssh(["-G", "-F", "/dev/null", "example.com"], defaults)).toMatchObject({ _tag: "Probe", publicKeyFile: acme });
});

test("a bad selection never falls through to the default or account", () => {
  for (const JIVE_SSH_ORG of ["", "account", "Account", "ACME", "../acme", "acme.pub", "a/b", "acme\n", "acme ", "nul"]) {
    expect(ssh([host], { JIVE_SSH_ORG })._tag).toBe("Refused");
    expect(keygen([...file, "input"], { JIVE_SSH_ORG })._tag).toBe("Refused");
  }
  for (const key of [acme + ".pub", acme.replace("acme.pub", "ACME.pub"), sshDirectory + "/../ssh/acme.pub", "acme.pub", "/elsewhere/acme.pub"]) {
    expect(ssh(["-i", key, host], defaults)._tag).toBe("Refused");
    expect(keygen([...file, "-f", key, "input"], defaults)._tag).toBe("Refused");
  }
  for (const args of [
    ["-i", acme, host, "-i", acme], ["-i", accountPublicKeyFile, host], ["-i"],
    ["-A", host], ["-F", "custom-config", host], ["-oIdentityAgent=other", host], ["-o", "IdentityFile=other", host],
    ["-o", "ProxyCommand=other", host], ["-S", "socket", host], ["-o", "ForwardAgent=yes", host],
    ["-p", "65536", host], ["-l", "other", host], ["-L", "9000:localhost:80", ...fetch],
    ["git@github.com", "git-upload-pack 'team/site.git'; true"], [...fetch, "more"], [host, fetch[1]!],
  ]) expect(ssh(args, defaults)._tag).toBe("Refused");
  for (const args of [
    [...file, "-f", acme, "-f", acme, "input"], [...file, "-f"], [...file, "-n", "git", "input"],
    [...file, "-O", "invalid", "input"], [...file, "-Ohashalg=sha256", "-Ohashalg=sha512", "input"],
    [...file, "one", "two"], ["-Yverify", "-Ysign", "-nfile", "input"], ["-Ysign-extra", "-nfile", "input"],
  ]) expect(keygen(args, defaults)._tag).toBe("Refused");
});
