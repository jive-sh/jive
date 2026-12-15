import * as e from "effect";
import { isIP } from "node:net";
import * as path from "node:path";
import { pinnedHostKey } from "@/modules/jive-server/organization-ssh-host";
import { unavailable } from "@/modules/jive-server/organization-ssh-membership";
import { sameBytes } from "./protocol";

interface Destination {
  readonly host: string;
  readonly port: number;
}

// session-bind carries the host key but no hostname. Only a single literal pin can identify a
// destination. In particular a hashed name, pattern or second alias could conceal a Git endpoint.
export function destinationForKey(input: { readonly contents: string; readonly hostKey: Uint8Array }) {
  const encoded = Buffer.from(input.hostKey).toString("base64");
  let destination = e.Option.none<Destination>();
  for (const line of input.contents.split(/\r?\n/)) {
    const row = line.trim();
    if (!row || row.startsWith("#")) continue;
    const fields = row.split(/[ \t]+/);
    const marked = row.startsWith("@");
    const key = fields[marked ? 3 : 2];
    if (!key || !sameBytes(Buffer.from(key, "base64"), input.hostKey)) continue;
    if (marked || key !== encoded || fields[1] !== "ssh-ed25519" || e.Option.isSome(destination)) return e.Option.none();
    const name = fields[0]!.toLowerCase();
    const custom = /^\[([^\]]+)\]:([1-9][0-9]{0,4})$/.exec(name);
    const port = custom ? Number(custom[2]) : 22;
    const host = custom ? custom[1]! : name;
    if (port > 65535 || (custom && port === 22) || /(?:^|\.)github\.com\.?$/.test(host)) return e.Option.none();
    const ip = isIP(host);
    if (!ip && !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/.test(host)) {
      return e.Option.none();
    }
    destination = e.Option.some({ host: ip === 6 ? "[" + host + "]" : host, port });
  }
  return destination;
}

type Info = e.FileSystem.File.Info;
const sameEntry = (expected: Info) => (entry: Info) =>
  entry.type === expected.type && entry.dev === expected.dev &&
  e.Option.exists(expected.ino, ino => e.Option.contains(entry.ino, ino)) &&
  e.Equal.equals(entry.uid, expected.uid) && entry.mode === expected.mode &&
  e.Equal.equals(entry.nlink, expected.nlink) && entry.size === expected.size && e.Equal.equals(entry.mtime, expected.mtime);

/** Cross-check the reverse lookup with the wrapper's OpenSSH lookup, including revoked and conflicting pins. */
export const directDestination = (input: { readonly homeDirectory: string; readonly hostKey: Uint8Array }) =>
  e.Effect.scoped(e.Effect.gen(function* () {
    const fs = yield* e.FileSystem.FileSystem;
    const uid = process.getuid?.();
    const directory = path.join(input.homeDirectory, ".ssh");
    const file = path.join(directory, "known_hosts");
    const parent = yield* fs.lstat(directory);
    if (uid === undefined || parent.type !== "Directory" || !e.Option.contains(parent.uid, uid) ||
        (parent.mode & 0o022) !== 0) return yield* unavailable();
    const entry = yield* fs.lstat(file);
    if (entry.type !== "File" || !e.Option.contains(entry.uid, uid) || (entry.mode & 0o022) !== 0 ||
        !e.Option.contains(entry.nlink, 1n)) return yield* unavailable();
    const handle = yield* fs.open(file, { noFollow: true });
    const unchanged = sameEntry(entry);
    if (!unchanged(yield* handle.stat)) return yield* unavailable();
    const length = Number(e.ByteSize.toBigInt(entry.size));
    const bytes = yield* e.Effect.fromOption(yield* handle.readAlloc(length + 1), unavailable);
    if (bytes.length !== length || bytes.includes(0)) return yield* unavailable();
    const contents = new TextDecoder().decode(bytes);
    const destination = yield* e.Effect.fromOption(destinationForKey({ contents, hostKey: input.hostKey }), unavailable);
    const pin = yield* pinnedHostKey(destination);
    if (!sameBytes(pin, input.hostKey) || !unchanged(yield* handle.stat) ||
        !unchanged(yield* fs.lstat(file)) || !sameEntry(parent)(yield* fs.lstat(directory))) return yield* unavailable();
    return { ...destination, hostKey: pin };
  }));
