import { expect, test } from "bun:test";
import * as e from "effect";
import { currentEnvironment } from "jive-abstract-library";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { sshArgumentsThroughAgent } from "./through-agent";

function parseSshConfigOutput(stdout: string): ReadonlyMap<string, ReadonlyArray<string>> {
  const entries = new Map<string, Array<string>>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const separator = line.search(/\s/);
    const keyword = (separator === -1 ? line : line.slice(0, separator)).toLowerCase();
    const value = separator === -1 ? "" : line.slice(separator).trim();
    const maybeExisting = e.Option.fromUndefinedOr(entries.get(keyword));
    if (e.Option.isSome(maybeExisting)) {
      maybeExisting.value.push(value);
    } else {
      entries.set(keyword, [value]);
    }
  }
  return entries;
}

const configValues = (entries: ReadonlyMap<string, ReadonlyArray<string>>, keyword: string): ReadonlyArray<string> =>
  e.Option.getOrElse(e.Option.fromUndefinedOr(entries.get(keyword)), () => []);

const normalizePath = (filePath: string): string => (process.platform === "win32" ? path.normalize(filePath).toLowerCase() : path.normalize(filePath));

test("sshArgumentsThroughAgent isolates config, identity agent/file, and hardware key providers", () => {
  const homeDirectory = path.join(tmpdir(), "jive-home");
  const publicKeyFile = path.join(jiveHomePaths(homeDirectory).organizationPublicKeyDirectory, "acme.pub");
  expect(sshArgumentsThroughAgent({ homeDirectory, publicKeyFile })).toEqual([
    "-F",
    "none",
    "-o",
    `IdentityAgent=${jiveHomePaths(homeDirectory).agentSocket}`,
    "-o",
    `IdentityFile=${publicKeyFile}`,
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "PKCS11Provider=none",
    "-o",
    "SecurityKeyProvider=none",
  ]);
});

test("ssh -G with sshArgumentsThroughAgent ignores ~/.ssh/config IdentityFile fallback and disables hardware key providers", () => {
  const tempHome = realpathSync(mkdtempSync(path.join(tmpdir(), "jive-ssh-isolation-")));
  try {
    const sshDirectory = path.join(tempHome, ".ssh");
    const sshConfigFile = path.join(sshDirectory, "config");
    const publicKeyFile = path.join(jiveHomePaths(tempHome).organizationPublicKeyDirectory, "acme.pub");
    mkdirSync(sshDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(path.dirname(publicKeyFile), { recursive: true });
    writeFileSync(sshConfigFile, "Host github.com\n  IdentityFile ~/.ssh/leaked_work_key\n", { mode: 0o600 });
    writeFileSync(publicKeyFile, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForSshConfigTest acme@jive.sh\n", { mode: 0o600 });

    const env = {
      ...currentEnvironment(),
      HOME: tempHome,
      USERPROFILE: tempHome,
      SSH_SK_PROVIDER: "/nonexistent/sk-provider",
    };

    // Control: OpenSSH appends matching config IdentityFiles even with IdentitiesOnly=yes and IdentityFile=none.
    const withoutConfigIsolation = Bun.spawnSync(
      ["ssh", "-F", sshConfigFile, "-o", "IdentityFile=none", "-o", `IdentityFile=${publicKeyFile}`, "-o", "IdentitiesOnly=yes", "-G", "github.com"],
      { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    expect(withoutConfigIsolation.exitCode).toBe(0);
    const leakedIdentityFiles = configValues(parseSshConfigOutput(withoutConfigIsolation.stdout.toString()), "identityfile");
    expect(leakedIdentityFiles.some((file) => file.includes("leaked_work_key"))).toBe(true);

    // Isolated: -F none + PKCS11Provider=none + SecurityKeyProvider=none offer only the organization's public key.
    const isolated = Bun.spawnSync(["ssh", ...sshArgumentsThroughAgent({ homeDirectory: tempHome, publicKeyFile }), "-G", "github.com"], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = isolated.stdout.toString();
    expect(isolated.exitCode).toBe(0);
    expect(stdout).not.toContain("leaked_work_key");

    const parsed = parseSshConfigOutput(stdout);
    expect(configValues(parsed, "identityfile").map(normalizePath)).toEqual([normalizePath(publicKeyFile)]);
    expect(configValues(parsed, "identityagent").map(normalizePath)).toEqual([normalizePath(jiveHomePaths(tempHome).agentSocket)]);
    expect(configValues(parsed, "identitiesonly")).toEqual(["yes"]);

    // OpenSSH omits pkcs11provider/securitykeyprovider from `ssh -G` when set to none (or prints "none").
    expect(configValues(parsed, "pkcs11provider").every((value) => value.toLowerCase() === "none")).toBe(true);
    expect(configValues(parsed, "securitykeyprovider").every((value) => value.toLowerCase() === "none")).toBe(true);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});
