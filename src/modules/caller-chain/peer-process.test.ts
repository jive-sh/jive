import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { getPeerPidFromFd } from "./peer-process";
import { peerIdentity } from "./peer-program";
import { executableNamesOf } from "./program-names";

/** Who is on the other end of a real socket, as the kernel says it: a program of this test's that connects and stays. */

const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "jp-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test.skipIf(process.platform === "win32")("the program that connected is known by its pid, its executable and its parent's", async () => {
  const socketPath = path.join(scratch, "s");
  const connected = Promise.withResolvers<number>();
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      open(socket) {
        const fd: unknown = Reflect.get(socket, "fd");
        if (typeof fd === "number") connected.resolve(fd);
        else connected.reject(new Error("no descriptor"));
      },
      data() {},
    },
  });
  const program = `const socket = await Bun.connect({ unix: ${JSON.stringify(socketPath)}, socket: { data() {} } }); await Bun.sleep(60_000); socket.end();`;
  const child = Bun.spawn([process.execPath, "-e", program], { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
  try {
    const fd = await connected.promise;
    expect(getPeerPidFromFd(fd)).toBe(child.pid);
    expect(executableNamesOf(child.pid).slice(-2)).toEqual([1, 2].map(() => path.basename(realpathSync(process.execPath))));
    const identity = peerIdentity(fd);
    expect(identity).toStartWith(`${child.pid}:`);
    expect(peerIdentity(fd)).toBe(identity);
  } finally {
    child.kill();
    await child.exited;
    listener.stop(true);
  }
});

test("a descriptor that is no socket has no program", () => {
  expect(() => getPeerPidFromFd(-1)).toThrow("failed with ret=-1");
  expect(() => peerIdentity(-1)).toThrow();
});
