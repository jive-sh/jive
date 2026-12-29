import { jiveHomePaths } from "@/jive-home";

/**
 * `jive org <organization> ssh` passes these options to ssh ahead of the caller's,
 * and `jive-ssh-sign` gives ssh-keygen the agent's socket as SSH_AUTH_SOCK.
 */

/**
 * OpenSSH options that isolate SSH to the selected organization key and Jive's signing agent.
 *
 * OpenSSH parses CLI `-o` options before reading `~/.ssh/config` and `/etc/ssh/ssh_config`, and
 * `IdentityFile` is cumulative: every matching `IdentityFile` in `~/.ssh/config` (or the system
 * config) is appended after CLI `-o IdentityFile=...` — even when `-o IdentitiesOnly=yes` and
 * `-o IdentityFile=none` are passed. If the organization's SSH key is not accepted by a host (for
 * example, an unregistered org key on `github.com`), OpenSSH silently falls through to another
 * `IdentityFile` in `~/.ssh/config` (such as a personal or work key) and authenticates as the wrong
 * account.
 *
 * `-F none` is OpenSSH's cross-platform sentinel (works identically on Linux, macOS, and Windows,
 * unlike `/dev/null`) that skips both `~/.ssh/config` and `/etc/ssh/ssh_config`. Pairing it with
 * `-o PKCS11Provider=none` and `-o SecurityKeyProvider=none` alongside `IdentityAgent`,
 * `IdentityFile`, and `IdentitiesOnly=yes` guarantees that only the selected organization key
 * through Jive's signing agent is ever offered.
 *
 * Intentional trade-off: `-F none` also skips non-identity `~/.ssh/config` settings (`Host`
 * aliases, `ProxyJump`, custom `Port`/`User`), so callers pass those explicitly on the command line
 * (for example `-p 2222`, `-J bastion`). This avoids fragile `~/.ssh/config` parsing/rewriting
 * (`Include`, `Match` blocks) and guarantees strict organization identity isolation.
 */
export function sshArgumentsThroughAgent({
  homeDirectory,
  publicKeyFile,
}: {
  readonly homeDirectory: string;
  readonly publicKeyFile: string;
}): ReadonlyArray<string> {
  return [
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
  ];
}

/** ssh-keygen's environment: `inherited`, with SSH_AUTH_SOCK naming the agent's socket. */
export function sshKeygenEnvironmentThroughAgent({
  inherited,
  homeDirectory,
}: {
  readonly inherited: Readonly<Record<string, string>>;
  readonly homeDirectory: string;
}): Record<string, string> {
  return { ...inherited, SSH_AUTH_SOCK: jiveHomePaths(homeDirectory).agentSocket };
}
