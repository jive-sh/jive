import * as e from "effect";
import * as path from "node:path";

/**
 * What jive keeps in the person's home directory. The daemon publishes a session and, when the organization
 * directory is available, the organizations' public keys. Git and ssh are pointed at the public key and the
 * agent socket per repository by `jive init` and `jive load` (never through `~/.ssh`). The same daemon serves the
 * Jive browser extension and jive's ssh wrappers on its API socket.
 *
 * One daemon serves a person however many copies of jive are installed: a second copy finds the pidfile names a
 * live process and stands down. The older pidfiles stay so a source run stands down while an old process still
 * holds a socket.
 */
export const jiveHomePaths = (homeDirectory: string) => {
  const jiveHome = path.join(homeDirectory, ".jive");
  const sshDirectory = path.join(jiveHome, "ssh");
  return {
    jiveHome,
    /** The session token and its expiry, readable by the owner only. */
    sessionFile: path.join(jiveHome, "session.json"),
    /**
     * The repository whose signing passkey answers npm, written by `PrepareSigningPasskey` and read again after a
     * restart. The page does not name a repository, so this is the only copy.
     */
    signingPasskeyRepositoryFile: path.join(jiveHome, "signing-passkey-repository.json"),
    /** This machine's P-256 key, which proves a sign-in request comes from this machine (`modules/machine-identity`). Owner-only. */
    machineKeyFile: path.join(jiveHome, "machine-key.json"),
    /** A Mac's machine key: a handle only its Secure Enclave can use (`native/secure-enclave`). Owner-only. */
    secureEnclaveKeyFile: path.join(jiveHome, "machine-key.secure-enclave"),
    /** The runnable copy of the `jive-secure-enclave` helper jive ships, which npm publishes without its executable bit. */
    secureEnclaveHelper: path.join(jiveHome, "bin", "jive-secure-enclave"),
    /** A Linux machine's key, as the blobs its TPM wrapped (`key.pub`, `key.priv`), useless off that TPM. Owner-only. */
    tpmKeyDirectory: path.join(jiveHome, "machine-key-tpm"),
    sshDirectory,
    /** Reserved for the legacy CLI throughout migration. */
    accountPublicKeyFile: path.join(sshDirectory, "account.pub"),
    agentSocket: path.join(jiveHome, "signing-agent.sock"),
    agentPidFile: path.join(jiveHome, "signing-agent.pid"),
    /** This process. The older pidfiles are only read, so a live old daemon is not replaced. */
    daemonPidFile: path.join(jiveHome, "jive-daemon.pid"),
    /**
     * Where `jive-daemon` answers requests (`modules/extension-daemon/protocol.ts`): the native host relays the Jive
     * extension's, and `jive-ssh`, `jive-ssh-sign` and `jive whoami` ask who is signed in. Owner-only.
     */
    daemonSocket: path.join(jiveHome, "jive-daemon.sock"),
    extensionDaemonPidFile: path.join(jiveHome, "extension-daemon.pid"),
    /**
     * Where `jive create` unpacks an abstract it downloaded from npm and installs its dependencies, one folder per run,
     * to import its create code; the folder is removed when that `jive create` ends.
     */
    abstractsDirectory: path.join(jiveHome, "abstracts"),
    /**
     * `jive-daemon`'s cache of the abstracts `jive create` can use and each one's create options
     * (`modules/abstract-releases`), so a restarted daemon answers before it has asked npm again. Only the daemon writes it.
     */
    createCacheFile: path.join(jiveHome, "create-cache.json"),
    /** The launcher Chrome starts as the native host when the extension daemon runs from source, not as a binary. */
    nativeHostLauncherFromSource: path.join(jiveHome, "jive-native-host-from-source"),
  };
};
export type JiveHomePaths = ReturnType<typeof jiveHomePaths>;

/** The server's canonical names, excluding device names and the legacy account key on every platform. */
export const organizationKeyName = (name: string) =>
  typeof name === "string" && /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(name) &&
  !/^(?:account|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name);

/** A filename never identifies a grant or an organization ID. */
export function organizationPublicKeyFile({ homeDirectory, organization }: {
  readonly homeDirectory: string;
  readonly organization: string;
}): e.Option.Option<string> {
  if (!path.isAbsolute(homeDirectory) || /[\0\r\n]/.test(homeDirectory) || !organizationKeyName(organization)) return e.Option.none();
  return e.Option.some(path.join(jiveHomePaths(homeDirectory).sshDirectory, organization + ".pub"));
}
