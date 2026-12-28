import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { jiveServerFailure, type JiveServerError } from "@/modules/jive-server/interface";
import type { GitIdentity } from "@/modules/git/identity";
import type { SignInFailed } from "@/modules/session/interface";

export interface AccountKey {
  /** The OpenSSH public key line, `ssh-ed25519 <base64> jive.sh`. */
  readonly publicKey: string;
  /** Where the public key is kept, for `user.signingKey` and ssh's `IdentityFile`. */
  readonly publicKeyFile: string;
}

export interface OrganizationSshKey extends AccountKey {
  readonly organization: string;
}

/** This machine has no Jive session, or the server has ended the one it had; `jive user login` makes a new one. */
export class NoJiveSession extends e.Data.TaggedError("NoJiveSession") {}

/** The public key came back from the server but could not be written to `publicKeyFile`. */
export class AccountKeyNotSaved extends e.Data.TaggedError("AccountKeyNotSaved")<{
  readonly publicKeyFile: string;
  readonly detail: string;
}> {}

/** What went wrong with the organization key, in words for a log or a person. */
export function accountKeyFailure(error: NoJiveSession | AccountKeyNotSaved | SignInFailed | JiveServerError): string {
  switch (error._tag) {
    case "NoJiveSession":
      return "this machine is not signed in to Jive";
    case "AccountKeyNotSaved":
      return `could not write ${error.publicKeyFile}: ${error.detail}`;
    case "SignInFailed":
      return error.reason;
    case "JiveServerUnreachable":
    case "JiveServerRefused":
      return jiveServerFailure(error);
  }
}

export interface IAccountKey {
  /** The selected organization's key and the same signed-in person's optional Git author metadata. */
  forWorkspace(organization: string): EffectGen<
    { readonly key: OrganizationSshKey; readonly maybeGitIdentity: e.Option.Option<GitIdentity> },
    SignInFailed | JiveServerError | AccountKeyNotSaved
  >;
  /**
   * Fetches `organization`'s OpenSSH public key from the organization's Convex server (`keys:sshPublicKey`) and caches
   * it at `~/.jive/ssh/orgs/<organization>.pub`.
   */
  ensureOrganization(organization: string): EffectGen<OrganizationSshKey, SignInFailed | JiveServerError | AccountKeyNotSaved>;
  /** Every organization SSH public key cached on this machine, without reaching any server. */
  cachedOrganizations(): EffectGen<ReadonlyArray<OrganizationSshKey>>;
  /**
   * Signs `data` with `organization`'s SSH key on the organization's Convex server (`keys:signWithSshKey`), using this
   * machine's session and never signing in.
   */
  signForOrganization(organization: string, data: Uint8Array): EffectGen<Uint8Array, NoJiveSession | JiveServerError>;
}
