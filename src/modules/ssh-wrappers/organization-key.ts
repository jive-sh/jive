import * as e from "effect";
import type { EffectGen } from "effective-modules";
import * as path from "node:path";
import { jiveHomePaths, organizationPublicKeyFile } from "@/jive-home";
import { canonicalOrganizationPublicKey } from "@/modules/session/org-key-cache/interface";

/** Require the exact spelling produced by login. In particular, never resolve an alias through the filesystem. */
export function organizationOfKey(input: {
  readonly homeDirectory: string;
  readonly file: string;
}): e.Option.Option<string> {
  const organization = path.basename(input.file, ".pub");
  return e.Option.contains(organizationPublicKeyFile({ homeDirectory: input.homeDirectory, organization }), input.file)
    ? e.Option.some(organization) : e.Option.none();
}

/** The file is only a selector. The integration must still check the exact key at the point of signing. */
export function* currentOrganizationKey(input: {
  readonly homeDirectory: string;
  readonly organization: string;
  readonly publicKey: string;
}): EffectGen<e.Option.Option<string>, never, e.FileSystem.FileSystem> {
  const maybeFile = organizationPublicKeyFile(input);
  const maybeKey = canonicalOrganizationPublicKey(input.publicKey);
  if (e.Option.isNone(maybeFile) || e.Option.isNone(maybeKey)) return e.Option.none();
  const file = maybeFile.value;
  const fs = yield* e.FileSystem.FileSystem;
  const checked = yield* e.Effect.option(e.Effect.scoped(e.Effect.gen(function* () {
    const { jiveHome, sshDirectory } = jiveHomePaths(input.homeDirectory);
    if ((yield* fs.lstat(jiveHome)).type !== "Directory" || (yield* fs.lstat(sshDirectory)).type !== "Directory") return false;
    const names = yield* fs.readDirectory(sshDirectory);
    const basename = path.basename(file);
    if (!names.includes(basename) || names.some(name => name !== basename && name.toLowerCase() === basename.toLowerCase())) return false;
    const expected = Buffer.from(maybeKey.value + "\n");
    const info = yield* fs.lstat(file);
    const matches = (current: e.FileSystem.File.Info) =>
      current.type === "File" && e.Option.contains(current.nlink, 1n) && current.dev === info.dev &&
      e.ByteSize.toBigInt(current.size) === BigInt(expected.length) &&
      e.Option.exists(info.ino, ino => e.Option.contains(current.ino, ino));
    if (!matches(info)) return false;
    const handle = yield* fs.open(file, { noFollow: true });
    if (!matches(yield* handle.stat)) return false;
    const contents = yield* handle.readAlloc(expected.length + 1);
    return e.Option.exists(contents, bytes => expected.equals(bytes)) && matches(yield* fs.lstat(file));
  })));
  return e.Option.contains(checked, true) ? maybeFile : e.Option.none();
}
