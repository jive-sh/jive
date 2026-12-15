import * as e from "effect";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { jiveHomePaths } from "@/jive-home";
import type { WrapperRoute } from "./organization-invocation";

type SigningRoute = Extract<WrapperRoute, { _tag: "GitSign" | "SignFile" }>;

/** The scoped agent requires the digest before ssh-keygen starts. Unlink the replay file
 * before reading stdin so even an abrupt exit cannot leave the signed bytes behind. */
export function* signingInput({ route, homeDirectory }: { readonly route: SigningRoute; readonly homeDirectory: string }) {
  const fs = yield* e.FileSystem.FileSystem;
  const hash = createHash(route.hash);
  if (route.file !== "-") {
    yield* e.Stream.runForEach(fs.stream(route.file), bytes => e.Effect.sync(() => { hash.update(bytes); }));
    return { digest: hash.digest("hex"), stdin: "inherit" as const };
  }

  const replay = yield* e.Effect.uninterruptible(e.Effect.gen(function* () {
    const file = path.join(jiveHomePaths(homeDirectory).jiveHome, "stdin-" + crypto.randomUUID());
    const handle = yield* fs.open(file, { flag: "wx+", mode: 0o600, noFollow: true });
    yield* fs.remove(file);
    if (!e.Option.contains((yield* handle.stat).nlink, 0n)) return yield* e.Effect.fail("Refused");
    return handle;
  }));
  const stdio = yield* e.Stdio.Stdio;
  yield* e.Stream.runForEach(stdio.stdin, bytes => {
    hash.update(bytes);
    return replay.writeAll(bytes);
  });
  yield* replay.seek(0n, "start");
  const stdin = e.Stream.fromEffectRepeat(e.Effect.gen(function* () {
    const maybeBytes = yield* replay.readAlloc(64 * 1024);
    if (e.Option.isNone(maybeBytes)) return yield* e.Cause.done();
    return maybeBytes.value;
  }));
  return { digest: hash.digest("hex"), stdin };
}
