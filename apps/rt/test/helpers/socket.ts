import { decodeFrame, type Frame } from "@quincejam/protocol/frames";

type FrameOf<T extends Frame["t"]> = Extract<Frame, { t: T }>;

/** The client end of a WebSocket, with every message buffered until a test asks for it. */
export class TestSocket {
  /** Text messages in arrival order. */
  readonly texts: string[] = [];
  closed: { code: number; reason: string } | null = null;

  readonly #ws: WebSocket;
  readonly #frames: Frame[] = [];
  /** The first binary message that did not decode; every later wait reports it. */
  #failure: unknown = null;
  /** Callbacks of the running waits, oldest first. */
  readonly #waits = new Set<() => void>();

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", ({ data }) => {
      this.#receive(data as string | ArrayBuffer);
      this.#wake();
    });
    ws.addEventListener("close", ({ code, reason }) => {
      this.closed = { code, reason };
      this.#wake();
    });
    ws.accept();
  }

  send(data: Uint8Array | string): void {
    this.#ws.send(data);
  }

  /** Resolves with the oldest unconsumed frame of type t and consumes it. */
  next<T extends Frame["t"]>(t: T, timeoutMs = 2000): Promise<FrameOf<T>> {
    return this.#until(`a ${t} frame`, timeoutMs, () => this.#take(t));
  }

  /** Resolves if no unconsumed frame of type t exists after waitMs. Rejects otherwise. */
  async none(t: Frame["t"], waitMs = 150): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    if (this.#failure) throw this.#failure;
    const found = this.#frames.find((frame) => frame.t === t);
    if (found) throw new Error(`Expected no ${t} frame, got ${JSON.stringify(found)}`);
  }

  /** How many frames of type t have arrived and are still unconsumed. */
  count(t: Frame["t"]): number {
    if (this.#failure) throw this.#failure;
    return this.#frames.filter((frame) => frame.t === t).length;
  }

  waitClosed(timeoutMs = 2000): Promise<{ code: number; reason: string }> {
    return this.#until("the socket to close", timeoutMs, () => this.closed ?? undefined);
  }

  close(code = 1000): void {
    this.#ws.close(code);
  }

  #receive(data: string | ArrayBuffer): void {
    if (typeof data === "string") {
      this.texts.push(data);
      return;
    }
    try {
      this.#frames.push(decodeFrame(data));
    } catch (err) {
      this.#failure ??= err;
    }
  }

  #take<T extends Frame["t"]>(t: T): FrameOf<T> | undefined {
    if (this.#failure) throw this.#failure;
    const index = this.#frames.findIndex((frame) => frame.t === t);
    if (index === -1) return undefined;
    return this.#frames.splice(index, 1)[0] as FrameOf<T>;
  }

  #wake(): void {
    for (const wait of [...this.#waits]) wait();
  }

  /** Runs `poll` now and after every socket event until it returns a value or throws. */
  #until<R>(what: string, timeoutMs: number, poll: () => R | undefined): Promise<R> {
    return new Promise((resolve, reject) => {
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        this.#waits.delete(attempt);
        finish();
      };
      const attempt = () => {
        try {
          const value = poll();
          if (value !== undefined) settle(() => resolve(value));
        } catch (err) {
          settle(() => reject(err));
        }
      };
      const timer = setTimeout(
        () => settle(() => reject(new Error(this.#timeout(what)))),
        timeoutMs,
      );
      this.#waits.add(attempt);
      attempt();
    });
  }

  #timeout(what: string): string {
    const unread = this.#frames.map((frame) => frame.t).join(", ") || "none";
    const state = this.closed ? `closed with ${this.closed.code}` : "open";
    return `Timed out waiting for ${what}; unread frames: ${unread}; socket ${state}`;
  }
}
