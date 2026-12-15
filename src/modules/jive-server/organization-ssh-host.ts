import * as e from "effect";
import { OSPlatform } from "jive-abstract-library";
import * as path from "node:path";
import { canonicalOrganizationPublicKey } from "@/modules/session/org-key-cache/interface";
import { parsePublicKeyLine } from "@/modules/signing-agent/protocol";
import { unavailable } from "./organization-ssh-membership";

/**
 * Candidate host pin source. Ask OpenSSH to match the exact host and port, including hashed names.
 * No network discovery, enrollment, key substitution or host key supplied by the wrapper.
 */
export function* pinnedHostKey(input: { readonly host: string; readonly port: number }) {
  const os = yield* e.Effect.fromOption(yield* e.Effect.serviceOption(OSPlatform), unavailable);
  const host = input.host.replace(/^\[|\]$/g, "").toLowerCase();
  const destination = input.port === 22 ? host : "[" + host + "]:" + input.port;
  const file = path.join(yield* os.getHomeDirectory(), ".ssh", "known_hosts");
  const result = yield* e.pipe(
    e.Effect.gen(() => os.spawnProcess({
      command: "/usr/bin/ssh-keygen", args: ["-F", destination, "-f", file],
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeoutMs: 5_000,
    })),
    e.Effect.mapError(unavailable),
  );
  if (result.exitCode !== 0 || result.stderr) return yield* unavailable();
  const keys = new Set<string>();
  for (const row of result.stdout.split(/\r?\n/)) {
    if (!row || row.startsWith("#")) continue;
    if (row.startsWith("@")) return yield* unavailable();
    const fields = row.split(/\s+/);
    if (fields[1] !== "ssh-ed25519") continue;
    const key = yield* e.Effect.fromOption(canonicalOrganizationPublicKey("ssh-ed25519 " + fields[2]), unavailable);
    keys.add(key);
  }
  const key = keys.values().next().value;
  if (!key || keys.size !== 1) return yield* unavailable();
  return parsePublicKeyLine(key).keyBlob;
}
