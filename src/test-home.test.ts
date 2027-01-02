import { expect, test } from "bun:test";

/** What the preload (`src/test/test-home.ts`) keeps every test from doing. `.invalid` names never resolve, so a broken guard reaches nobody. */

test("a request to any host but this machine is refused before it is sent", async () => {
  const refusal = "tests never reach a network: https://api.jive.invalid/";
  await expect(fetch("https://api.jive.invalid/")).rejects.toThrow(refusal);
  await expect(fetch(new URL("https://api.jive.invalid/"))).rejects.toThrow(refusal);
  await expect(fetch(new Request("https://api.jive.invalid/"))).rejects.toThrow(refusal);
});

test("a server on this machine answers", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("here") });
  try {
    expect(await (await fetch(server.url)).text()).toBe("here");
  } finally {
    await server.stop(true);
  }
});
