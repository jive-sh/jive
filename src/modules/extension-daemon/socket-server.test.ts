import { expect, test } from "bun:test";
import * as e from "effect";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { jiveHomePaths } from "@/jive-home";
import { modules } from "@/modules";
import { DaemonClientImpl } from "@/modules/daemon-client/impl";
import { platformWithHome } from "@/test-platform";
import { ExtensionDaemonImpl } from "./impl";
import { RequestEnvelope } from "./protocol";
import { SocketReplies } from "./socket-replies";
import { serveExtensionDaemon } from "./socket-server";

class ShortWritingSocket {
  readonly attempts: Array<Uint8Array> = [];
  readonly accepted: Array<Uint8Array> = [];
  capacity = Infinity;
  terminations = 0;

  write(bytes: Uint8Array): number {
    this.attempts.push(bytes);
    const count = Math.min(this.capacity, bytes.byteLength);
    if (count > 0) this.accepted.push(bytes.subarray(0, count));
    return count;
  }

  terminate(): void {
    this.terminations++;
  }
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

test("only drain retries a short write, even inside a UTF-8 character or just before the newline", async () => {
  const socket = new ShortWritingSocket();
  const replies = new SocketReplies(socket);
  const first = JSON.stringify({ text: "🌍é" });
  const second = JSON.stringify({ text: "二" });
  const frame = Buffer.from(`${first}\n`);
  const split = frame.indexOf("🌍") + 1;
  socket.capacity = split;
  const started: Array<string> = [];
  const send = (line: string) => replies.enqueue(async () => {
    started.push(line);
    return line;
  });
  replies.drain();
  const one = send(first);
  const two = send(second);
  await nextTurn();
  expect(socket.attempts).toEqual([frame]);
  expect(started).toEqual([first]);

  socket.capacity = 0;
  replies.drain();
  replies.drain();
  await nextTurn();
  expect(socket.attempts).toEqual([frame, frame.subarray(split)]);
  socket.capacity = frame.byteLength - split - 1;
  replies.drain();
  await nextTurn();
  expect(socket.attempts).toEqual([frame, frame.subarray(split), frame.subarray(split)]);
  expect(started).toEqual([first]);

  socket.capacity = Infinity;
  replies.drain();
  await Promise.all([one, two]);
  replies.drain();
  await nextTurn();
  expect(started).toEqual([first, second]);
  expect(socket.attempts).toHaveLength(5);
  expect(socket.attempts[3]).toEqual(Buffer.from("\n"));
  expect(Buffer.concat(socket.accepted)).toEqual(Buffer.from(`${first}\n${second}\n`));
  expect(socket.terminations).toBe(0);
});

test.each([
  { name: "close", terminate: false },
  { name: "error", terminate: true },
])("$name releases a blocked reply and discards queued and later work", async ({ terminate }) => {
  const socket = new ShortWritingSocket();
  const replies = new SocketReplies(socket);
  socket.capacity = 1;
  const pending = replies.enqueue(async () => "first");
  let answered = 0;
  const enqueue = () => replies.enqueue(async () => { answered++; return "later"; });
  const queued = enqueue();
  await nextTurn();
  expect(socket.attempts).toHaveLength(1);
  if (terminate) replies.error();
  else replies.close();
  replies.close();
  replies.error();
  replies.drain();
  await Promise.all([pending, queued, enqueue()]);
  expect(answered).toBe(0);
  expect(socket.attempts).toHaveLength(1);
  expect(socket.terminations).toBe(terminate ? 1 : 0);
});

test.each([
  { name: "rejects", rejectOnClose: true },
  { name: "finishes", rejectOnClose: false },
])("close cancels an in-flight answer even if it $name after close", async ({ rejectOnClose }) => {
  const socket = new ShortWritingSocket();
  const replies = new SocketReplies(socket);
  let cancelled = false;
  const pending = replies.enqueue((signal) => new Promise<string>((resolve, reject) => {
    signal.addEventListener("abort", () => {
      cancelled = true;
      if (rejectOnClose) reject(new Error("cancelled"));
      else resolve("late answer");
    }, { once: true });
  }));
  await nextTurn();
  replies.close();
  await pending;
  expect(cancelled).toBe(true);
  expect(socket.attempts).toHaveLength(0);
  expect(socket.terminations).toBe(0);
});

test("a write failure after drain settles the queue even if termination fails", async () => {
  const socket = new ShortWritingSocket();
  socket.capacity = 1;
  const replies = new SocketReplies(socket);
  const first = replies.enqueue(async () => "first");
  let answered = false;
  const next = replies.enqueue(async () => { answered = true; return "second"; });
  await nextTurn();
  expect(Buffer.concat(socket.accepted)).toEqual(Buffer.from("f"));
  socket.write = () => { throw new Error("write failed"); };
  socket.terminate = () => { socket.terminations++; throw new Error("already closed"); };
  replies.drain();
  await Promise.all([first, next]);
  expect(socket.terminations).toBe(1);
  expect(answered).toBe(false);
});

test.each([
  { name: "a closed socket", failure: "closed" },
  { name: "a thrown write", failure: "throw" },
  { name: "a rejected answer", failure: "reject" },
])("$name stops the connection without sending another reply", async ({ failure }) => {
  const socket = new ShortWritingSocket();
  const replies = new SocketReplies(socket);
  if (failure === "closed") socket.capacity = -1;
  if (failure === "throw") socket.write = () => { throw new Error("write failed"); };
  let answered = 0;
  const first = replies.enqueue(async () => {
    if (failure === "reject") throw new Error("answer failed");
    return "one";
  });
  const next = replies.enqueue(async () => { answered++; return "two"; });
  await Promise.all([first, next]);
  replies.drain();
  expect(answered).toBe(0);
  expect(socket.accepted).toHaveLength(0);
  expect(socket.terminations).toBe(failure === "closed" ? 0 : 1);
});

test("the CLI receives a complete multi-megabyte task through the daemon socket", { timeout: 30_000 }, async () => {
  const home = mkdtempSync("node_modules/jive-socket-");
  const paths = jiveHomePaths(home);
  const task = {
    id: "t1", workflow: "release", fields: { text: "🌍é\n".repeat(400_000) },
    files: [], places: [], stepRuns: [],
  };
  const read = { _tag: "Task", name: "studio", workflow: task.workflow, task: task.id } as const;
  const daemon = ExtensionDaemonImpl.mockLayer({
    *answerLine({ line, isInstalledJive }) {
      const { requestId, request } = e.Schema.decodeUnknownSync(e.Schema.fromJsonString(RequestEnvelope))(line);
      expect(isInstalledJive).toBe(true);
      expect(request).toEqual({ _tag: "ReadWorkflow", read });
      return { requestId, response: { _tag: "WorkflowAnswer", answer: { _tag: "Task", value: task } } };
    },
  });
  try {
    mkdirSync(paths.jiveHome, { mode: 0o700 });
    const answer = await e.Effect.runPromise(e.pipe(
      e.Effect.gen(function* () {
        yield* serveExtensionDaemon(paths.daemonSocket, () => true);
        return yield* (yield* modules.daemonClient).readWorkflow(read);
      }),
      e.Effect.scoped,
      e.Effect.provide(daemon),
      e.Effect.provide(DaemonClientImpl.Layer),
      e.Effect.provide(platformWithHome(home)),
    ));
    expect(answer).toEqual({ _tag: "Task", value: task });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
