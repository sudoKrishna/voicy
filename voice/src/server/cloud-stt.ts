import type {Recognition, Result} from "./recognition";

export type Service = "AssemblyAI" | "Deepgram";
type Connect = (url: string, key: string) => WebSocket;
const connect: Connect = (url, key) => {
  // Bun supports upgrade headers in addition to the browser constructor.
  const Socket = WebSocket as unknown as new (url: string, options: {headers: Record<string, string>}) => WebSocket;
  return new Socket(url, {headers: {Authorization: key}});
};

const urls = {
  AssemblyAI: "wss://streaming.assemblyai.com/v3/ws?speech_model=assemblyai-stt-3-7-realtime-agent&mode=balanced&min_turn_silence=256&max_turn_silence=1536&sample_rate=16000&encoding=pcm_s16le",
  Deepgram: "wss://api.deepgram.com/v1/listen?model=nova-3&language=en&encoding=linear16&sample_rate=16000&channels=1&interim_results=true&endpointing=false&smart_format=true",
};
type Timer = ReturnType<typeof setTimeout>;

// One provider connection per microphone session. Only send mic frames
// between local speech onset (including pre-roll) and the turn boundary.
export class CloudRecognition implements Recognition {
  private socket?: WebSocket;
  private timer?: Timer;
  private retry?: Timer;
  private deadline?: Timer;
  private heartbeat?: Timer;
  private failures = 0;
  private closed = false;
  private active = false;
  private ending = false;
  private quiet = 0;
  private batch = Buffer.alloc(0);
  private packets: Buffer[] = [];
  private bytes = 0;
  private segments = new Map<number, string>();
  private lastOrder = -1;
  private previous = "";
  private modelEnded = false;
  private lastSent = 0;
  private deepgramOrder = 0;
  private deepgramFinal = false;

  constructor(private service: Service, private key: string, private result: Result,
              private status: (message: string) => void, private dial: Connect = connect) {
    this.open();
  }

  private open() {
    if (this.closed) return;
    const ws = this.socket = this.dial(urls[this.service],
      this.service === "AssemblyAI" ? this.key : "Token " + this.key);
    const started = performance.now();
    this.timer = setTimeout(() => this.lost(ws, "connection timeout"), 10000);
    ws.onopen = () => {
      if (ws !== this.socket) return;
      clearTimeout(this.timer);
      this.status(this.service + " connected · " + Math.round(performance.now() - started) + " ms");
      this.lastSent = performance.now();
      this.heartbeat = setInterval(() => {
        if (ws.readyState === 1 && performance.now() - this.lastSent >= 3000) {
          ws.send('{"type":"KeepAlive"}');
        }
      }, this.service === "AssemblyAI" ? 15000 : 3000);
      for (const packet of this.packets) ws.send(new Uint8Array(packet));
      if (this.ending) this.flush();
    };
    ws.onerror = () => {
      // Some runtimes omit a close event on a failed upgrade.
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.lost(ws, "socket error"), 250);
    };
    ws.onclose = event => this.lost(ws, "close code " + event.code);
    ws.onmessage = event => {
      if (ws !== this.socket) return;
      let data;
      try { data = JSON.parse(String(event.data)); }
      catch { return this.lost(ws, "invalid response"); }
      if (data.error || ["Error", "Termination", "Metadata"].includes(data.type)) {
        return this.lost(ws, data.type || "provider error");
      }
      if (!this.active) return;
      if (data.type === "Turn" && this.service === "AssemblyAI") {
        const order = data.turn_order;
        if (!Number.isInteger(order) || order <= this.lastOrder || typeof data.transcript !== "string") return;
        this.segments.set(order, data.transcript.trim());
        this.modelEnded = Boolean(data.end_of_turn);
        if (this.canFinish()) return this.finish();
      } else if (data.type === "Results" && this.service === "Deepgram") {
        const part = data.channel?.alternatives?.[0]?.transcript?.trim();
        if (part) this.segments.set(this.deepgramOrder, part);
        this.deepgramFinal = Boolean(data.is_final);
        if (data.is_final) this.deepgramOrder++;
        if (this.ending && data.from_finalize) return this.finish();
      } else return;
      const text = this.text();
      if (text !== this.previous) this.result("partial", text);
      this.previous = text;
    };
  }

  private text() {
    return [...this.segments.values()].filter(Boolean).join(" ");
  }

  private canFinish() {
    return this.modelEnded && (this.ending || this.quiet >= 256);
  }

  private lost(ws: WebSocket, reason: string) {
    if (ws !== this.socket || this.closed) return;
    this.detach();
    this.lastOrder = -1;
    this.segments.clear();
    this.modelEnded = this.deepgramFinal = false;
    this.deepgramOrder = 0;
    if (this.active && this.bytes > 12 * 32000) {
      this.reset();
      this.result("error", "Connection dropped during a long turn. Please repeat it.");
    }
    const delay = Math.min(15000, 500 * 2 ** Math.min(this.failures++, 5));
    this.status(this.service + " " + reason + " · retrying in " + delay + " ms");
    this.retry = setTimeout(() => this.open(), delay);
  }

  private detach() {
    clearTimeout(this.timer);
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return;
    socket.onclose = socket.onerror = socket.onmessage = socket.onopen = null;
    socket.close();
  }

  start() {
    this.active = true;
  }

  write(frame: Buffer, end: boolean, quiet = 0) {
    if (!this.active || this.closed || this.ending) return;
    this.quiet = quiet;
    if (!quiet) this.modelEnded = false;
    if (this.canFinish()) return this.finish();
    this.batch = Buffer.concat([this.batch, frame]);
    if (this.service === "AssemblyAI" && this.batch.length < 2048) {
      if (!end) return;
      this.batch = Buffer.concat([this.batch], 2048);
    }
    this.bytes += this.batch.length;
    // Replay only a complete short turn after reconnect, never just its tail.
    if (this.bytes <= 12 * 32000) this.packets.push(this.batch);
    else this.packets.length = 0;
    if (this.socket?.readyState === 1) {
      this.socket.send(this.batch);
      this.lastSent = performance.now();
    } else if (this.bytes > 12 * 32000) {
      this.reset();
      return this.result("error", "STT is offline. Please repeat once connected.");
    }
    this.batch = Buffer.alloc(0);
    if (end) {
      this.ending = true;
      // A broken provider must not leave the mic queued behind a final forever.
      this.deadline = setTimeout(() => {
        this.reset();
        if (this.socket) this.lost(this.socket, "turn deadline");
        this.result("error", "No final transcript received. Please repeat your last turn.");
      }, 12000);
      if (this.socket?.readyState === 1) this.flush();
    }
  }

  private flush() {
    const ws = this.socket!;
    const assembly = this.service === "AssemblyAI";
    ws.send(JSON.stringify({type: assembly ? "ForceEndpoint" : "Finalize"}));
    this.timer = setTimeout(() => {
      // Deepgram can omit from_finalize when all results were already final.
      if (!assembly && this.deepgramFinal) return this.finish();
      if (!this.text()) return this.finish();
      this.lost(ws, "final transcript timeout");
    }, assembly ? 2500 : 1200);
  }

  private reset() {
    clearTimeout(this.deadline);
    this.active = this.ending = this.modelEnded = this.deepgramFinal = false;
    this.bytes = this.deepgramOrder = this.quiet = 0;
    this.previous = "";
    this.packets = [];
    this.batch = Buffer.alloc(0);
    this.segments.clear();
  }

  private finish() {
    clearTimeout(this.timer);
    const text = this.text();
    if (this.service === "AssemblyAI") {
      for (const order of this.segments.keys()) this.lastOrder = Math.max(this.lastOrder, order);
    }
    this.failures = 0;
    this.reset();
    this.result("final", text);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retry);
    if (this.socket?.readyState === 1) {
      this.socket.send(JSON.stringify({type: this.service === "AssemblyAI" ? "Terminate" : "CloseStream"}));
    }
    this.detach();
    this.reset();
  }
}
