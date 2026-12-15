import * as e from "effect";
import { jiveHomePaths, organizationPublicKeyFile } from "@/jive-home";
import { sshConfigOption, type CommandLineOption, type sshInvocation, type sshKeygenInvocation } from "./command-line";
import { organizationOfKey } from "./organization-key";

interface Identity {
  readonly organization: string;
  readonly publicKeyFile: string;
}

interface Signing extends Identity {
  readonly file: string;
  readonly hash: "sha256" | "sha512";
  readonly quiet: boolean;
}

export type WrapperRoute = e.Data.TaggedEnum<{
  Legacy: {};
  LegacyGit: {};
  Refused: {};
  Probe: Identity & { readonly args: ReadonlyArray<string> };
  GitTransport: Identity & { readonly args: ReadonlyArray<string>; readonly operation: "fetch" | "push"; readonly url: string };
  Ssh: Identity & { readonly args: ReadonlyArray<string>; readonly user: string; readonly host: string; readonly port: number };
  GitSign: Signing & { readonly namespace: "git" };
  SignFile: Signing & { readonly namespace: string };
}>;
const Route = e.Data.taggedEnum<WrapperRoute>();

function valueOf(input: { readonly options: ReadonlyArray<CommandLineOption>; readonly letter: string }) {
  const matching = input.options.filter(option => option.letter === input.letter);
  return matching.length === 1 ? matching[0]!.value : e.Option.none<string>();
}

interface Selection {
  readonly homeDirectory: string;
  readonly inherited: Readonly<Record<string, string | undefined>>;
  readonly options: ReadonlyArray<CommandLineOption>;
}

// An explicit option always wins, even if malformed. Only absence permits a shell default.
function selectedFile(input: Selection, letter: "i" | "f") {
  if (input.options.some(option => option.letter === letter)) return valueOf({ options: input.options, letter });
  return e.Option.flatMap(e.Option.fromUndefinedOr(input.inherited["JIVE_SSH_ORG"]), organization =>
    organizationPublicKeyFile({ homeDirectory: input.homeDirectory, organization }));
}

export function signingRoute(input: ReturnType<typeof sshKeygenInvocation> & Selection): WrapperRoute {
  const { options, files, signing, homeDirectory } = input;
  // Verification uses -f for the allowed signers. It never selects a key, even in an organization checkout.
  if (!signing) return Route.Legacy();
  const key = selectedFile(input, "f");
  const namespace = valueOf({ options, letter: "n" });
  if (e.Option.isNone(key) || e.Option.isNone(namespace)) return Route.Refused();
  if (key.value === jiveHomePaths(homeDirectory).accountPublicKeyFile) {
    return namespace.value === "git" ? Route.LegacyGit() : Route.Legacy();
  }
  const maybeOrganization = organizationOfKey({ homeDirectory, file: key.value });
  const file = files.length === 0 ? "-" : files[0];
  const hash = options.some(option => option.letter === "O")
    ? e.Option.getOrElse(valueOf({ options, letter: "O" }), () => "") : "hashalg=sha512";
  if (e.Option.isNone(maybeOrganization) || !e.Option.contains(valueOf({ options, letter: "Y" }), "sign") ||
      !options.every(option => ["f", "n", "Y", "U", "q", "O"].includes(option.letter)) ||
      (hash !== "hashalg=sha256" && hash !== "hashalg=sha512") ||
      !namespace.value || /[\0\r\n]/.test(namespace.value) || files.length > 1 || !file) return Route.Refused();
  const identity: Signing = {
    organization: maybeOrganization.value, publicKeyFile: key.value, file,
    hash: hash === "hashalg=sha256" ? "sha256" : "sha512", quiet: options.some(option => option.letter === "q"),
  };
  return namespace.value === "git" ? Route.GitSign({ ...identity, namespace: "git" }) :
    Route.SignFile({ ...identity, namespace: namespace.value });
}

// Rebuild the invocation from allowed options. Never pass on another identity, config, proxy, multiplexed
// connection or forwarded agent. Direct SSH alone can request tunnels or an interactive terminal.
export function transportRoute(input: ReturnType<typeof sshInvocation> & Selection): WrapperRoute {
  const { options, maybeDestination, command, homeDirectory } = input;
  const probe = options.some(option => option.letter === "G");
  const pack = /^(git-upload-pack|git-receive-pack) '([/]?)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)'$/.exec(command[0] ?? "");
  const gitHost = e.Option.contains(maybeDestination, "git@github.com");
  const explicit = options.some(option => option.letter === "i");
  if (!explicit && input.inherited["JIVE_SSH_ORG"] === undefined) {
    // OpenSSH treats IdentityFile as additive. An attempted organization selection must never offer the account first.
    if (!probe && options.some(({ letter, value }) => letter === "o" && e.Option.exists(value, written => {
      const { keyword, argument } = sshConfigOption(written);
      return keyword.toLowerCase() === "identityfile" && /[\\/]\.jive[\\/]ssh[\\/]/i.test(argument);
    }))) return Route.Refused();
    return !probe && gitHost && pack ? Route.LegacyGit() : Route.Legacy();
  }
  const key = selectedFile(input, "i");
  if (e.Option.isNone(key) || e.Option.isNone(maybeDestination)) return Route.Refused();
  const maybeOrganization = organizationOfKey({ homeDirectory, file: key.value });
  if (e.Option.isNone(maybeOrganization)) return Route.Refused();
  const identity = { organization: maybeOrganization.value, publicKeyFile: key.value };
  if (probe) return Route.Probe({ ...identity, args: explicit ? input.args : ["-i", key.value, ...input.args] });
  const destination = maybeDestination.value;
  const args: string[] = [];
  const git = gitHost || pack !== null;
  for (const { letter, value } of options) {
    if (letter === "i" || (letter === "o" && e.Option.contains(value, "IdentitiesOnly=yes"))) continue;
    if (letter === "o" && e.Option.contains(value, "SendEnv=GIT_PROTOCOL")) args.push("-o", "SendEnv=GIT_PROTOCOL");
    else if (["4", "6"].includes(letter) || (!git && "NTtqvnCx".includes(letter) && letter.length === 1)) args.push("-" + letter);
    else if (!git && ["L", "R", "D", "W", "p", "l"].includes(letter) && e.Option.isSome(value)) args.push("-" + letter, value.value);
    else return Route.Refused();
  }
  args.push("--", destination, ...command);
  if (git) {
    if (!gitHost || !pack || command.length !== 1) return Route.Refused();
    const url = pack[2] ? "ssh://git@github.com/" + pack[3] : "git@github.com:" + pack[3];
    return Route.GitTransport({ ...identity, args, url, operation: pack[1] === "git-upload-pack" ? "fetch" : "push" });
  }
  const host = /^(?:([A-Za-z0-9_.-]+)@)?([A-Za-z0-9][A-Za-z0-9.-]*|\[[A-Fa-f0-9:.]+\])$/.exec(destination);
  const users = options.filter(option => option.letter === "l");
  const ports = options.filter(option => option.letter === "p");
  const user = users.length ? e.Option.getOrElse(users[0]!.value, () => "") : host?.[1];
  const port = ports.length ? e.Option.getOrElse(ports[0]!.value, () => "") : "22";
  if (!host || !user || !/^[A-Za-z0-9_.-]+$/.test(user) || users.length > 1 || (host[1] && users.length) ||
      ports.length > 1 || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return Route.Refused();
  return Route.Ssh({ ...identity, args, user, host: host[2]!, port: Number(port) });
}
