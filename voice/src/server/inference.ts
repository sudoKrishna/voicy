import {cloud} from "./pipeline";

type Receive = (data: Buffer) => void;

// The pipe is ordered. A reset goes behind every outstanding frame from the
// previous session and must be acknowledged before another mic starts.
export class Inference {
  private process = Bun.spawn(["uv", "run", "--no-env-file", "-m", "python.inference", ...(cloud ? [] : ["--offline"])], {
    cwd: import.meta.dir + "/../..", stdin: "pipe", stdout: "pipe", stderr: "inherit",
    env: {...process.env, VIRTUAL_ENV: undefined, ASSEMBLYAI_API_KEY: undefined, DEEPGRAM_API_KEY: undefined, DEEPSEEK_API_KEY: undefined},
  });
  private callbacks: Receive[] = [];
  private asrCallbacks: Receive[] = [];
  private ready = Promise.withResolvers<void>();
  private ended = false;
  private stopped?: () => void;

  constructor() {
    const initial = this.ready;
    this.callbacks.push(() => initial.resolve());
    void this.read().catch(error => console.error("Inference pipe failed", error.message)).finally(() => {
      this.ended = true;
      if (idle === this) idle = undefined;
      this.stopped?.();
    });
  }

  private async read() {
    let buffer = Buffer.alloc(0);
    for await (const chunk of this.process.stdout) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      while (buffer.length >= 5) {
        const end = 5 + buffer.readUInt32LE(1);
        if (buffer.length < end) break;
        const callback = (buffer[0] === 65 ? this.asrCallbacks : this.callbacks).shift();
        if (!callback) throw Error("Unexpected worker packet");
        callback(buffer.subarray(5, end));
        buffer = buffer.subarray(end);
      }
    }
  }

  private request(command: "V" | "A" | "E" | "R", payload: Buffer | undefined, callback: Receive) {
    const size = payload?.length ?? 0;
    const packet = Buffer.allocUnsafe(size + 3);
    packet[0] = command.charCodeAt(0);
    packet.writeUInt16LE(size, 1);
    payload?.copy(packet, 3);
    const queue = command === "A" || command === "E" ? this.asrCallbacks : this.callbacks;
    queue.push(callback);
    this.process.stdin.write(packet);
    this.process.stdin.flush();
  }

  attach(onReady: () => void, onFailure: () => void) {
    this.stopped = onFailure;
    if (this.ended) return onFailure();
    void this.ready.promise.then(() => {
      if (!this.ended && this.stopped === onFailure) onReady();
    });
  }

  vad(frame: Buffer, callback: (score: number, inferenceMs: number) => void) {
    this.request("V", frame, data => callback(data.readFloatLE(0), data.readFloatLE(4)));
  }

  recognize = (pcm: Buffer | undefined, callback: (text: string) => void) => {
    this.request(pcm ? "A" : "E", pcm, data => callback(data.toString("utf8")));
  };

  release() {
    this.stopped = undefined;
    if (this.ended) return;
    if (idle) return this.shutdown();
    const reset = Promise.withResolvers<void>();
    this.request("R", undefined, () => reset.resolve());
    this.ready = reset;
    idle = this;
  }

  shutdown() {
    this.ended = true;
    this.process.stdin.end();
  }
}

let idle: Inference | undefined;
export function preloadInference() {
  idle ??= new Inference();
}

export function acquireInference() {
  const worker = idle ?? new Inference();
  idle = undefined;
  return worker;
}
