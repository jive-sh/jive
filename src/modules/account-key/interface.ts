import * as e from "effect";
import type { EffectGen } from "effective-modules";
import { jiveServerFailure, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import type { GitIdentity } from "@/modules/git/identity";
import type { SignInFailed } from "@/modules/session/interface";

/**
 * The person's SSH key, which lives on `@jive-sh/server` with their account (Alex, 2026-11-01: "the ssh key is no
 * longer stored client side"). This machine keeps only its public key, so git and ssh can name it; every signature
 * is made by the server, given this machine's session.
 */

export interface AccountKey {
  /** The OpenSSH public key line, `ssh-ed25519 <base64> jive.sh`. */
  readonly publicKey: string;
  /** Where the public key is kept, for `user.signingKey` and ssh's `IdentityFile`. */
  readonly publicKeyFile: string;
}

/** This machine has no Jive session, or the server has ended the one it had; `jive login` makes a new one. */
export class NoJiveSession extends e.Data.TaggedError("NoJiveSession")<{}> {}

/** The key requested by the SSH client does not belong to the current account. */
export class AccountKeyMismatch extends e.Data.TaggedError("AccountKeyMismatch")<{}> {}

/** The public key came back from the server but could not be written to `publicKeyFile`. */
export class AccountKeyNotSaved extends e.Data.TaggedError("AccountKeyNotSaved")<{
  readonly publicKeyFile: string;
  readonly detail: string;
}> {}

/** What went wrong with the account key, in words for a log or a person. */
export function accountKeyFailure(error: NoJiveSession | AccountKeyMismatch | AccountKeyNotSaved | SignInFailed | JiveServerError): string {
  switch (error._tag) {
    case "NoJiveSession":
      return "this machine is not signed in to Jive";
    case "AccountKeyMismatch":
      return "the requested SSH key does not match the current Jive account. Run `jive login` to refresh the public key";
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
  /** Read the profile identity for an organization checkout without requesting the person's SSH key. */
  workspaceIdentity(): EffectGen<e.Option.Option<GitIdentity>, SignInFailed | JiveServerError>;
  /** Fetch the public key for an explicit login, or sign in if needed when starting a new command. */
  ensure(session?: Session): EffectGen<AccountKey, SignInFailed | JiveServerError | AccountKeyNotSaved>;
  /** Get the key and the optional Git profile with the same account session. */
  forWorkspace(): EffectGen<{ readonly key: AccountKey; readonly gitIdentity: e.Option.Option<GitIdentity> }, SignInFailed | JiveServerError | AccountKeyNotSaved>;
  /** The public key this machine kept, without reaching the server. */
  cached(): EffectGen<e.Option.Option<AccountKey>>;
  /**
   * Signs `data` with the account's key, using this machine's session and never signing in: the signing agent runs
   * with nobody watching, so a missing or ended session fails with `NoJiveSession` for the person to run `jive login`.
   */
  sign(input: { readonly keyBlob: Uint8Array; readonly data: Uint8Array; readonly session?: Session }): EffectGen<Uint8Array, NoJiveSession | AccountKeyMismatch | JiveServerError>;
}
