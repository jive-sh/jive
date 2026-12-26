import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerRefused, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import { SessionFiles } from "@/modules/session/files";
import { SignInFailed } from "@/modules/session/interface";
import { AccountKeyNotSaved, NoJiveSession, type AccountKey, type IAccountKey, type OrganizationSshKey } from "./interface";

const OPENSSH_ED25519_PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+=* \S+$/;
const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9-]*$/;

export class AccountKeyImpl
  extends implementing(modules.accountKey).uses(modules.session, modules.jiveServer, OSPlatform, e.FileSystem.FileSystem)
  implements IAccountKey
{
  *ensure(): EffectGen<AccountKey, SignInFailed | JiveServerError | AccountKeyNotSaved> {
    return (yield* this.loadKey(false)).key;
  }

  *forWorkspace(): ReturnType<IAccountKey["forWorkspace"]> {
    return yield* this.loadKey(true);
  }

  private *loadKey(readGitIdentity: boolean): ReturnType<IAccountKey["forWorkspace"]> {
    const { jiveServer, session: sessions } = this.dependencies;
    const { publicKey, maybeGitIdentity, session } = yield* this.withSession({
      session: () => sessions.ensureSignedIn(),
      *call(session) {
        const publicKey = yield* jiveServer.sshPublicKey(session);
        const maybeGitIdentity = readGitIdentity
          ? e.Option.flatten(yield* e.Effect.option(e.Effect.gen(() => jiveServer.gitIdentityOf(session))))
          : e.Option.none();
        return { publicKey, maybeGitIdentity, session };
      },
    });
    const publicKeyFile = yield* this.publicKeyFile();
    yield* this.saveKey({ publicKey, publicKeyFile }, session);
    return { key: { publicKey, publicKeyFile }, maybeGitIdentity };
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

  *sign(data: Uint8Array): EffectGen<Uint8Array, NoJiveSession | JiveServerError> {
    const { jiveServer, session: sessions } = this.dependencies;
    return yield* this.withSession({
      *session() {
        const maybeSession = yield* sessions.current();
        return e.Option.isSome(maybeSession) ? maybeSession.value : yield* new NoJiveSession();
      },
      call: (session) => jiveServer.signWithSshKey(session, data),
    });
  }

  *ensureOrganization(organization: string): EffectGen<OrganizationSshKey, SignInFailed | JiveServerError | AccountKeyNotSaved> {
    if (!ORGANIZATION_SLUG.test(organization)) {
      return yield* new JiveServerRefused({ call: "keys:sshPublicKey", reason: `invalid organization name: ${organization}` });
    }
    const { jiveServer, session: sessions } = this.dependencies;
    const { maybePublicKey, session } = yield* this.withSession({
      session: () => sessions.ensureSignedIn(),
      *call(session) {
        return { session, maybePublicKey: yield* jiveServer.organizationSshPublicKey({ session, organization }) };
      },
    });
    if (e.Option.isNone(maybePublicKey)) {
      return yield* new JiveServerRefused({ call: "keys:sshPublicKey", reason: `organization ${organization} has no SSH key initialized yet` });
    }
    const publicKey = maybePublicKey.value.trim();
    if (!OPENSSH_ED25519_PUBLIC_KEY.test(publicKey)) {
      return yield* new JiveServerRefused({ call: "keys:sshPublicKey", reason: `organization ${organization} returned an unrecognized SSH public key` });
    }
    const publicKeyFile = yield* this.organizationPublicKeyFile(organization);
    yield* this.saveKey({ publicKey, publicKeyFile }, session);
    return { organization, publicKey, publicKeyFile };
  }

  private *saveKey({ publicKey, publicKeyFile }: AccountKey, session: Session): EffectGen<void, SignInFailed | AccountKeyNotSaved> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { session: sessions, OSPlatform: platform } = this.dependencies;
    const paths = jiveHomePaths(yield* platform.getHomeDirectory());
    const files = new SessionFiles(fs, paths);
    yield* files.locked(function* (): EffectGen<void, SignInFailed | AccountKeyNotSaved> {
      if (!e.Option.exists(yield* sessions.current(), (current) => current.sessionToken === session.sessionToken)) {
        return yield* new SignInFailed({ reason: "The session changed while fetching the SSH public key" });
      }
      yield* files.hasEntry(path.dirname(paths.accountPublicKeyFile), "Directory");
      yield* files.hasEntry(path.dirname(publicKeyFile), "Directory");
      yield* files.hasEntry(publicKeyFile, "File");
      yield* e.pipe(
        e.Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(publicKeyFile), { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(publicKeyFile, `${publicKey}\n`);
        }),
        e.Effect.mapError((error) => new AccountKeyNotSaved({ publicKeyFile, detail: error.message })),
      );
    });
  }

  *cachedOrganizations(): EffectGen<ReadonlyArray<OrganizationSshKey>> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const dir = yield* this.organizationPublicKeyDirectory();
    const maybeEntries = yield* e.Effect.option(fs.readDirectory(dir));
    if (e.Option.isNone(maybeEntries)) return [];
    const keys: Array<OrganizationSshKey> = [];
    for (const entry of maybeEntries.value) {
      if (!entry.endsWith(".pub")) continue;
      const organization = entry.slice(0, -".pub".length);
      if (!ORGANIZATION_SLUG.test(organization)) continue;
      const publicKeyFile = path.join(dir, entry);
      const maybeContents = yield* e.Effect.option(fs.readFileString(publicKeyFile));
      if (e.Option.isNone(maybeContents)) continue;
      const publicKey = maybeContents.value.trim();
      if (!OPENSSH_ED25519_PUBLIC_KEY.test(publicKey)) continue;
      keys.push({ organization, publicKey, publicKeyFile });
    }
    return keys.sort((left, right) => left.organization.localeCompare(right.organization));
  }

  *signForOrganization(organization: string, data: Uint8Array): EffectGen<Uint8Array, NoJiveSession | JiveServerError> {
    if (!ORGANIZATION_SLUG.test(organization)) {
      return yield* new JiveServerRefused({ call: "keys:signWithSshKey", reason: `invalid organization name: ${organization}` });
    }
    const { jiveServer, session: sessions } = this.dependencies;
    return yield* this.withSession({
      *session() {
        const maybeSession = yield* sessions.current();
        return e.Option.isSome(maybeSession) ? maybeSession.value : yield* new NoJiveSession();
      },
      call: (session) => jiveServer.signWithOrganizationSshKey({ session, organization, data }),
    });
  }

  /**
   * Runs `call` with the session `session` gives. When `call` is refused, the server is asked whether it still
   * honours the session before the session is blamed; one it has ended is dropped, and `call` runs once more with
   * what `session` gives then. An unreachable server can't answer that question either, so it fails at once.
   */
  private *withSession<A, E>({
    session,
    call,
  }: {
    readonly session: () => EffectGen<Session, E>;
    readonly call: (session: Session) => EffectGen<A, JiveServerError>;
  }): EffectGen<A, E | JiveServerError> {
    const first = yield* session();
    const attempt = yield* e.Effect.result(e.Effect.gen(() => call(first)));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    if (attempt.failure._tag === "JiveServerUnreachable") return yield* e.Effect.fail(attempt.failure);
    const maybeLive = yield* this.dependencies.session.checkWithServer(first, { renew: false });
    if (e.Option.isSome(maybeLive)) return yield* e.Effect.fail(attempt.failure);
    return yield* call(yield* session());
  }

  private *publicKeyFile(): EffectGen<string> {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory()).accountPublicKeyFile;
  }

  private *organizationPublicKeyDirectory(): EffectGen<string> {
    return jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory()).organizationPublicKeyDirectory;
  }

  private *organizationPublicKeyFile(organization: string): EffectGen<string> {
    return path.join(yield* this.organizationPublicKeyDirectory(), `${organization}.pub`);
  }
}
