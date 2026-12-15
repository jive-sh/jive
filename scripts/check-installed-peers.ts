import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileIdentity, roleOfPeerPid } from "../src/modules/caller-chain/peer-program";

// Only the OS record is synthetic. Both file identity lookups use installed files.
function argumentRecord(invocation: string): Uint8Array {
  const argument = Buffer.from(invocation + "\0");
  if (process.platform === "linux") return argument;
  assert.equal(process.platform, "darwin");
  const saved = Buffer.from(invocation + "\0");
  const padding = Buffer.alloc((8 - saved.length % 8) % 8);
  return Buffer.concat([Buffer.from([1, 0, 0, 0]), saved, padding, argument]);
}

const modules = process.argv[2]!;
const daemon = realpathSync(join(modules, ".bin/jive-daemon"));
for (const pkg of ["jive", "skill-sync"]) {
  const root = join(modules, "@jive-sh", pkg);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const binary = join(modules, "@jive-sh", pkg + "-" + process.platform + "-" + process.arch, "multi-call-binary");
  for (const [name, relative] of Object.entries<string>(manifest.bin)) {
    const invocation = join(modules, ".bin", name);
    const installed = join(root, relative);
    assert.deepEqual(fileIdentity(invocation), fileIdentity(installed));
    assert.deepEqual(fileIdentity(installed), fileIdentity(binary));
    const role = roleOfPeerPid(42, daemon, {
      platform: process.platform,
      executable: () => fileIdentity(installed),
      arguments: () => argumentRecord(invocation),
    });
    const expected = name === "jive" ? "jive" : name === "skill-sync-daemon" ? "skill-sync" : undefined;
    assert.equal(role, expected, name);
    console.log(name, role ?? "unprivileged");
  }
}
