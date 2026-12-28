import * as e from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { JiveServerRefused, type JiveServerError, type Session } from "@/modules/jive-server/interface";
import { SessionFiles } from "@/modules/session/files";
import { SignInFailed } from "@/modules/session/interface";
import { OrganizationKeyNotSaved, NoJiveSession, type OrganizationKey, type IOrganizationKey, type OrganizationSshKey } from "./interface";

const OPENSSH_ED25519_PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+=* \S+$/;
const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9-]*$/;

export class OrganizationKeyImpl
  extends implementing(modules.organizationKey).uses(modules.session, modules.jiveServer, OSPlatform, e.FileSystem.FileSystem)
  implements IOrganizationKey
{
  *workspaceIdentity(): ReturnType<IOrganizationKey["workspaceIdentity"]> {
    const { session, jiveServer } = this.dependencies;
    const maybeSession = yield* session.currentUser();
    if (e.Option.isNone(maybeSession)) return e.Option.none();
    const user = maybeSession.value;
    const maybeIdentity = e.Option.flatten(yield* e.Effect.option(e.Effect.gen(() => jiveServer.gitIdentityOf(user))));
    return e.Option.exists(yield* session.currentUser(), (current) => current.sessionToken === user.sessionToken) ? maybeIdentity : e.Option.none();
  }

  *ensureOrganization(organization: string): ReturnType<IOrganizationKey["ensureOrganization"]> {
    if (!ORGANIZATION_SLUG.test(organization)) {
      return yield* new JiveServerRefused({ call: "keys:sshPublicKey", reason: `invalid organization name: ${organization}` });
    }
    const { jiveServer, session: sessions } = this.dependencies;
    const maybeSession = yield* sessions.currentUser();
    if (e.Option.isNone(maybeSession)) return yield* new SignInFailed({ reason: "Run `jive user login` to use an organization SSH key" });
    const session = maybeSession.value;
    const maybePublicKey = yield* this.withSession(session, () => jiveServer.organizationSshPublicKey({ session, organization }));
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

  private *saveKey({ publicKey, publicKeyFile }: OrganizationKey, session: Session): EffectGen<void, SignInFailed | OrganizationKeyNotSaved> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const { session: sessions, OSPlatform: platform } = this.dependencies;
    const paths = jiveHomePaths(yield* platform.getHomeDirectory());
    const files = new SessionFiles(fs, paths);
    yield* files.locked(function* (): EffectGen<void, SignInFailed | OrganizationKeyNotSaved> {
      if (!e.Option.exists(yield* sessions.currentUser(), (current) => current.sessionToken === session.sessionToken)) {
        return yield* new SignInFailed({ reason: "The session changed while fetching the SSH public key" });
      }
      yield* files.hasEntry(path.dirname(paths.organizationPublicKeyDirectory), "Directory");
      yield* files.hasEntry(path.dirname(publicKeyFile), "Directory");
      yield* files.hasEntry(publicKeyFile, "File");
      yield* e.pipe(
        e.Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(publicKeyFile), { recursive: true, mode: 0o700 });
          yield* fs.writeFileString(publicKeyFile, `${publicKey}\n`);
        }),
        e.Effect.mapError((error) => new OrganizationKeyNotSaved({ publicKeyFile, detail: error.message })),
      );
    });
  }

  *cachedOrganizations(): EffectGen<ReadonlyArray<OrganizationSshKey>> {
    const fs = this.getDependency(e.FileSystem.FileSystem);
    const paths = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    const dir = paths.organizationPublicKeyDirectory;
    const files = new SessionFiles(fs, paths);
    for (const directory of [paths.jiveHome, path.dirname(dir), dir]) {
      const present = yield* e.Effect.result(e.Effect.gen(() => files.hasEntry(directory, "Directory")));
      if (e.Result.isFailure(present) || !present.success) return [];
    }
    const maybeEntries = yield* e.Effect.option(fs.readDirectory(dir));
    if (e.Option.isNone(maybeEntries)) return [];
    const keys: Array<OrganizationSshKey> = [];
    for (const entry of maybeEntries.value) {
      if (!entry.endsWith(".pub")) continue;
      const organization = entry.slice(0, -".pub".length);
      if (!ORGANIZATION_SLUG.test(organization)) continue;
      const publicKeyFile = path.join(dir, entry);
      const present = yield* e.Effect.result(e.Effect.gen(() => files.hasEntry(publicKeyFile, "File")));
      if (e.Result.isFailure(present) || !present.success) continue;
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
    const maybeSession = yield* sessions.currentUser();
    if (e.Option.isNone(maybeSession)) return yield* new NoJiveSession();
    const session = maybeSession.value;
    return yield* this.withSession(session, () => jiveServer.signWithOrganizationSshKey({ session, organization, data }));
  }

  private *withSession<A>(session: Session, call: () => EffectGen<A, JiveServerError>): EffectGen<A, JiveServerError> {
    const attempt = yield* e.Effect.result(e.Effect.gen(call));
    if (e.Result.isSuccess(attempt)) return attempt.success;
    if (attempt.failure._tag === "JiveServerRefused") {
      // Mark a revoked session as ended, but never retry a signature under a different session.
      yield* this.dependencies.session.checkWithServer(session, { renew: false });
    }
    return yield* e.Effect.fail(attempt.failure);
  }

  private *organizationPublicKeyFile(organization: string): EffectGen<string> {
    const paths = jiveHomePaths(yield* this.dependencies.OSPlatform.getHomeDirectory());
    return path.join(paths.organizationPublicKeyDirectory, `${organization}.pub`);
  }
}
