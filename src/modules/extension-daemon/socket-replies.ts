import * as e from "effect";

interface ReplySocket {
  write(bytes: Uint8Array): number;
  terminate(): void;
}

/** One connection. Don't start the next answer until Bun has accepted the previous newline. */
export class SocketReplies {
  private readonly connection = new AbortController();
  private answered = Promise.resolve();
  private maybeResume = e.Option.none<() => void>();

  constructor(private readonly socket: ReplySocket) {}

  enqueue(answer: (signal: AbortSignal) => Promise<string>): Promise<void> {
    const { signal } = this.connection;
    this.answered = this.answered.then(async () => {
      if (signal.aborted) return;
      const line = await answer(signal);
      if (signal.aborted) return;
      // Bun reports bytes, including when a write stops inside a multibyte character.
      let remaining = Buffer.from(`${line}\n`);
      while (!signal.aborted) {
        const written = this.socket.write(remaining);
        if (written < 0) return this.close();
        if (written === remaining.byteLength || signal.aborted) return;
        remaining = remaining.subarray(written);
        await new Promise<void>((resume) => { this.maybeResume = e.Option.some(resume); });
      }
    }).catch(() => this.error());
    return this.answered;
  }

  drain(): void {
    const maybeResume = this.maybeResume;
    this.maybeResume = e.Option.none();
    if (e.Option.isSome(maybeResume)) maybeResume.value();
  }

  close(): void {
    this.connection.abort();
    this.drain();
  }

  error(): void {
    if (this.connection.signal.aborted) return;
    this.close();
    try {
      this.socket.terminate();
    } catch {
      // Cleanup must not reject the reply chain or expose a credential from a failed answer.
    }
  }
}
