import {speech, rate} from "./pipeline";

type Job = {
  text: string;
  signal: AbortSignal;
  resolve: (stream: ReadableStream<Uint8Array>) => void;
  reject: (reason: unknown) => void;
  stream?: ReadableStreamDefaultController<Uint8Array>;
  abort: () => void;
};

// Serialize flushes so the active phrase owns all PCM until FlushDone.
// Cancelled is a barrier: no stale audio can enter a subsequent phrase.
export class SpeechSocket {
  private ws?: WebSocket;
  private queue: Job[] = [];
  private active?: Job;
  private cancelling = false;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private retryAt = 0;
  constructor(private key: string, private report: (text: string) => void,
    private dial = (url: string, key: string) => {
      const Socket = WebSocket as unknown as new (url: string, options: {headers: Record<string,string>}) => WebSocket;
      return new Socket(url, {headers: {Authorization: key}});
    }, private fallback = speech) {}

  warm() {
    if (this.closed || this.ws || Date.now() < this.retryAt) return;
    const params = new URLSearchParams({voice_id: process.env.ASSEMBLYAI_VOICE || "aai-montgomery",
      language: "english", sample_rate: String(rate), encoding: "pcm_s16le"});
    let ws: WebSocket;
    try { ws = this.ws = this.dial("wss://tts.us.assemblyai.com/v1/ws?" + params, this.key); }
    catch { this.fail(); return; }
    this.timeout(3500);
    ws.onopen = () => {
      clearTimeout(this.timer);
      this.report("Connected");
      this.pump();
    };
    ws.onclose = ws.onerror = () => this.fail();
    ws.onmessage = event => {
      try {
        const frame = JSON.parse(String(event.data));
        if (frame.type === "Error" || frame.error || frame.type === "Termination") return this.fail();
        if (this.cancelling) {
          if (frame.type === "Cancelled") {
            clearTimeout(this.timer);
            this.cancelling = false;
            this.pump();
          }
          return;
        }
        const job = this.active;
        if (!job) return;
        if (frame.type === "Audio" && frame.audio) {
          const bytes = Buffer.from(frame.audio, "base64");
          if (!bytes.length) return;
          if (!job.stream) job.resolve(new ReadableStream<Uint8Array>({start(c) {job.stream = c;}}));
          job.stream!.enqueue(bytes);
          this.timeout(10000);
        } else if (frame.type === "FlushDone") {
          if (!job.stream) return this.fail();
          job.stream.close();
          job.signal.removeEventListener("abort", job.abort);
          this.active = undefined;
          clearTimeout(this.timer);
          this.pump();
        }
      } catch { this.fail(); }
    };
  }

  private timeout(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(), ms);
  }

  private pump() {
    if (this.active || this.cancelling || this.ws?.readyState !== 1) return;
    const job = this.active = this.queue.shift();
    if (!job) return;
    this.timeout(3500);
    try {
      this.ws.send(JSON.stringify({type:"Generate", text:job.text}));
      this.ws.send(JSON.stringify({type:"Flush"}));
    } catch { this.fail(); }
  }

  synth: typeof speech = async (text, signal) => {
    signal.throwIfAborted();
    if (this.closed) throw Error("Speech session closed");
    this.warm();
    if (!this.ws) return this.fallback(text, signal);
    return new Promise((resolve, reject) => {
      const job: Job = {text, signal, resolve, reject, abort: () => {
        job.stream?.error(signal.reason);
        reject(signal.reason);
        this.queue = this.queue.filter(item => item !== job);
        if (job !== this.active) return;
        this.active = undefined;
        this.cancelling = true;
        this.timeout(1200);
        try { this.ws?.send(JSON.stringify({type:"Cancel"})); }
        catch { this.fail(); }
      }};
      signal.addEventListener("abort", job.abort, {once:true});
      this.queue.push(job);
      this.pump();
    });
  };

  private fail() {
    clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      ws.close();
    }
    this.cancelling = false;
    this.retryAt = Date.now() + 15000;
    if (!this.closed) this.report("Disconnected · HTTP fallback");
    for (const job of [this.active, ...this.queue]) {
      if (!job) continue;
      job.signal.removeEventListener("abort", job.abort);
      const error = Error("Speech socket closed");
      if (job.stream) job.stream.error(error);
      else if (this.closed || job.signal.aborted) job.reject(error);
      else this.fallback(job.text, job.signal).then(job.resolve, job.reject);
    }
    this.queue = [];
    this.active = undefined;
  }

  close() {
    this.closed = true;
    this.fail();
  }
}
