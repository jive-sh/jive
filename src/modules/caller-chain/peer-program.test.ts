import { expect, test } from "bun:test";
import * as e from "effect";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { roleOfPeerPid, fileIdentity, firstOfNulSeparated, isInstalledJive, isInstalledSkillSync, installedRole, privilegedRoleOf } from "./peer-program";

test("the worker credential caller must match both the installed binary and daemon command", () => {
  const executable = { device: 1n, inode: 2n };
  expect(isInstalledSkillSync({ executable, peer: { executable, argument0: "/scope/bin/skill-sync-daemon" } })).toBe(true);
  expect(isInstalledSkillSync({ executable, peer: { executable, argument0: "/scope/bin/skill-sync" } })).toBe(false);
  expect(isInstalledSkillSync({ executable, command: "skill-sync-managed-worker", peer: { executable, argument0: "/scope/bin/skill-sync-managed-worker" } })).toBe(true);
  expect(isInstalledSkillSync({ executable, command: "skill-sync-managed-worker", peer: { executable: { ...executable, inode: 3n }, argument0: "skill-sync-managed-worker" } })).toBe(false);
  expect(isInstalledSkillSync({ executable, peer: { executable: { ...executable, inode: 3n }, argument0: "skill-sync-daemon" } })).toBe(false);
  expect(isInstalledSkillSync({ executable, peer: { executable: { ...executable, device: 3n }, argument0: "skill-sync-daemon" } })).toBe(false);
});

test("only installed files in the daemon's scope can assume their named roles", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "jive peer "));
  try {
    const dir = path.join(scratch, "scope", "jive", "bin");
    const skills = path.join(scratch, "scope", "skill-sync", "bin");
    mkdirSync(dir, { recursive: true });
    mkdirSync(skills, { recursive: true });
    const daemon = path.join(dir, "jive-daemon");
    writeFileSync(daemon, "");
    linkSync(daemon, path.join(dir, "jive"));
    const worker = path.join(skills, "skill-sync-managed-worker");
    writeFileSync(worker, "");
    linkSync(worker, path.join(skills, "skill-sync-daemon"));
    const elsewhere = path.join(scratch, "jive");
    writeFileSync(elsewhere, "");
    const role = (file: string, argument0: string) => installedRole({ executable: fileIdentity(file), argument0 }, daemon);
    expect(role(daemon, "/a b/jive")).toBe("jive");
    const alias = path.join(scratch, "jive link");
    symlinkSync(daemon, alias);
    expect(role(alias, "/a b/jive")).toBe("jive");
    for (const name of ["jive-native-host", "jive-daemon", "jive ", "skill-sync"]) expect(role(daemon, name)).toBeUndefined();
    for (const name of ["skill-sync-daemon", "skill-sync-managed-worker"]) {
      expect(role(worker, name)).toBe("skill-sync");
      expect(role(elsewhere, name)).toBeUndefined();
      expect(role(daemon, name)).toBeUndefined();
    }
    expect(role(elsewhere, "jive")).toBeUndefined();
    expect(role(worker, "jive")).toBeUndefined();
    // Fixed XNU layouts: "jive" needs three padding bytes after its terminator
    // (16-byte hidden prefix); each argv[0] begins at its specified byte offset.
    const mac = (name: string, argv: string) => {
      const saved = bytes(name);
      const aligned = (saved.length + 8) & ~7;
      const result = new Uint8Array(4 + aligned + bytes(argv).length);
      new DataView(result.buffer).setInt32(0, 1, true);
      result.set(saved, 4);
      result.set(bytes(argv), 4 + aligned);
      return result;
    };
    for (const platform of ["linux", "darwin"] as const) {
      for (const name of ["jive", "skill-sync-daemon", "skill-sync-managed-worker"]) {
        const identify = (argv: string) => roleOfPeerPid(7, daemon, {
          platform, executable: () => fileIdentity(name === "jive" ? daemon : worker),
          arguments: () => platform === "darwin" ? mac(name, argv) : bytes(argv),
        });
        expect(identify(name + "\0")).toBe(name === "jive" ? "jive" : "skill-sync");
        expect(identify("")).toBeUndefined();
        expect(identify("\0" + name + "\0")).toBeUndefined();
        expect(identify(name)).toBeUndefined();
      }
    }
    const jive = fileIdentity(daemon);
    expect(isInstalledJive({ jive, peer: { argument0: "jive", executable: { ...jive, device: jive.device + 1n } } })).toBe(false);
    expect(privilegedRoleOf(undefined)).toBeUndefined();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const bytes = (text: string) => new TextEncoder().encode(text);

test("the first argument is read alone, whatever is in it or after it, and an empty or cut answer has none", () => {
  expect(firstOfNulSeparated(bytes("/a b/jive-native-host\0chrome-extension://x/\0"))).toEqual(e.Option.some("/a b/jive-native-host"));
  expect(firstOfNulSeparated(bytes("jive\nx\0jive\0"))).toEqual(e.Option.some("jive\nx"));
  for (const cut of ["", "\0", "jive", "\0jive\0"]) expect(firstOfNulSeparated(bytes(cut))).toEqual(e.Option.none());

});
