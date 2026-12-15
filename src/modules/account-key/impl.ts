import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import type { JiveServerError, Session } from "@/modules/jive-server/interface";
import { parsePublicKeyLine, sameBytes } from "@/modules/signing-agent/protocol";
import { SignInFailed } from "@/modules/session/interface";
import { AccountKeyMismatch, AccountKeyNotSaved, NoJiveSession, type AccountKey, type IAccountKey } from "./interface";

const OPENSSH_ED25519_PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+=* \S+$/;

export class AccountKeyImpl extends implementing(modules.accountKey).uses(
  modules.session,
  modules.jiveServer,
  OSPlatform,
  e.FileSystem.FileSystem,
) implements IAccountKey {
  *ensure(session?: Session): EffectGen<AccountKey, SignInFailed | JiveServerError | AccountKeyNotSaved> {
    return (yield* this.loadKey({ readGitIdentity: false, maybeLogin: e.Option.fromUndefinedOr(session) })).key;
  }

  *workspaceIdentity(): ReturnType<IAccountKey["workspaceIdentity"]> {
    return yield* this.interactive({ maybeLogin: e.Option.none(), call: (session) => this.dependencies.jiveServer.gitIdentityOf(session) });
  }

  *forWorkspace(): ReturnType<IAccountKey["forWorkspace"]> {
    return yield* this.loadKey({ readGitIdentity: true, maybeLogin: e.Option.none() });
  }

  private *loadKey({ readGitIdentity, maybeLogin }: { readonly readGitIdentity: boolean; readonly maybeLogin: e.Option.Option<Session> }): ReturnType<IAccountKey["forWorkspace"]> {
    const { jiveServer, session: sessions } = this.dependencies;
    const { publicKey, gitIdentity, session } = yield* this.interactive({
      maybeLogin,
      *call(session) {
        const publicKey = yield* jiveServer.sshPublicKey(session);
        const gitIdentity = readGitIdentity && (yield* sessions.isCurrent(session))
          ? e.Option.flatten(yield* e.Effect.option(e.Effect.gen(() => jiveServer.gitIdentityOf(session))))
          : e.Option.none();
        return { publicKey, gitIdentity, session };
      },
    });
    const publicKeyFile = yield* this.publicKeyFile();
    const fs = this.getDependency(e.FileSystem.FileSystem);
    yield* e.pipe(
      e.Effect.scoped(e.Effect.gen(function* () {
        const directory = path.dirname(publicKeyFile);
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
        const staged = yield* fs.makeTempFileScoped({ directory });
        yield* fs.writeFileString(staged, `${publicKey}\n`);
        yield* sessions.publishIfCurrent({
          session,
          *publish() { yield* fs.rename(staged, publicKeyFile); },
        });
      })),
      e.Effect.catchTag("PlatformError", (error) => e.Effect.fail(new AccountKeyNotSaved({ publicKeyFile, detail: error.message }))),
    );
    return { key: { publicKey, publicKeyFile }, gitIdentity };
  }

  *cached(): EffectGen<e.Option.Option<AccountKey>> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const publicKeyFile = yield* this.publicKeyFile();
    const maybeContents = yield* e.Effect.option(fs.readFileString(publicKeyFile));
    return e.pipe(
      maybeContents,
      e.Option.map((contents) => contents.trim()),
      e.Option.filter((publicKey) => OPENSSH_ED25519_PUBLIC_KEY.test(publicKey)),
      e.Option.map((publicKey) => ({ publicKey, publicKeyFile })),
    );
  }

  *sign({ keyBlob, data, session: original }: Parameters<IAccountKey["sign"]>[0]): ReturnType<IAccountKey["sign"]> {
    const { jiveServer, session: sessions } = this.dependencies;
    const current = original ? e.Option.some(original) : yield* sessions.current();
    if (e.Option.isNone(current) || (original && !(yield* sessions.isCurrent(original)))) return yield* new NoJiveSession();
    const session = current.value;
    // A cached key can outlive logout. Check the server's key with the exact credential that will sign.
    const publicKey = yield* this.once({ session, call: () => jiveServer.sshPublicKey(session) });
    if (!OPENSSH_ED25519_PUBLIC_KEY.test(publicKey) || !sameBytes(keyBlob, parsePublicKeyLine(publicKey).keyBlob)) {
      return yield* new AccountKeyMismatch();
    }
    if (!(yield* sessions.isCurrent(session))) return yield* new NoJiveSession();
    const signature = yield* this.once({ session, call: () => jiveServer.signWithSshKey(session, data) });
    if (!(yield* sessions.isCurrent(session))) return yield* new NoJiveSession();
    return signature;
  }

  private *interactive<A>({ maybeLogin, call }: {
    readonly maybeLogin: e.Option.Option<Session>;
    readonly call: (session: Session) => EffectGen<A, JiveServerError>;
  }): EffectGen<A, SignInFailed | JiveServerError> {
    const sessions = this.dependencies.session;
    const changed = () => new SignInFailed({ reason: "The Jive session changed. Run the command again." });
    const session = e.Option.isSome(maybeLogin) ? maybeLogin.value : yield* sessions.ensureSignedIn();
    if (e.Option.isSome(maybeLogin) && !(yield* sessions.isCurrent(session))) return yield* changed();
    const result = yield* this.once({ session, call: () => call(session) });
    if (!(yield* sessions.isCurrent(session))) return yield* changed();
    return result;
  }

  /** A refusal can mark the original session ended. Only a new user action may start another sign-in. */
  private *once<A>({ session, call }: {
    readonly session: Session;
    readonly call: () => EffectGen<A, JiveServerError>;
  }): EffectGen<A, JiveServerError> {
    const attempt = yield* e.Effect.result(e.Effect.gen(call));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    if (attempt.failure._tag === "JiveServerRefused") yield* this.dependencies.session.checkWithServer(session);
    return yield* e.Effect.fail(attempt.failure);
  }

  private *publicKeyFile(): EffectGen<string> {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory()).accountPublicKeyFile;
  }
}
