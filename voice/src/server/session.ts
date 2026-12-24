import {acquireInference} from "./inference";
import {analyzeFrame, FRAME_BYTES, SpeechGate, VadMetrics} from "./vad";
import {Responder} from "./responder";
import {EarlyReply} from "./early-reply";
import {warmConnections, assembly, deepgram, replies, rate, speech} from "./pipeline";
import {CloudRecognition} from "./cloud-stt";
import {Endpoint, OfflineRecognition, type Recognition, type Result} from "./recognition";

let cachedCue: string | undefined;
export class Session {
  private worker = acquireInference();
  private gate = new SpeechGate();
  private metrics = new VadMetrics();
  private responder = new Responder((type, text) => this.emit(type, text), data => {
    this.awaitingAudio = false;
    this.interruptions = 0;
    this.send(data);
  });
  private early?: EarlyReply;
  private stt?: CloudRecognition;
  private recognition?: Recognition;
  private endpoint = new Endpoint();
  private historyAudio: Buffer[] = [];
  private waiting = false;
  private awaitingAudio = false;
  private interruptions = 0;
  private deferred: [Buffer, boolean][] = [];
  private cuePlayed = false;
  private cueActive = false;
  private cueLoading = false;
  private closed = false;

  constructor(public cues: boolean, private send: (data: string | Uint8Array) => void, disconnect: () => void) {
    if (replies) warmConnections();
    this.worker.attach(() => send("ready"), disconnect);
  }

  receive(data: string | Buffer) {
    if (typeof data === "string") {
      if (data === "played") console.log("Playback finished · listening for your next turn");
      if (data.startsWith("cues:")) this.cues = data === "cues:on";
      return;
    }
    if (data.length !== FRAME_BYTES || this.closed) return;
    const key = assembly || deepgram;
    if (key && !this.stt) {
      this.stt = new CloudRecognition(assembly ? "AssemblyAI" : "Deepgram",
        key, this.result, message => this.emit("stt", message));
    }
    const started = performance.now();
    const {pcm, db} = analyzeFrame(data);
    this.worker.vad(data, (score, inferenceMs) => {
      if (this.closed) return;
      this.metrics.add(inferenceMs, performance.now() - started);
      this.onFrame(pcm, this.gate.feed(score, db));
    });
  }

  private emit(type: string, text = "") {
    if (type === "control" || type === "error") this.awaitingAudio = false;
    if (type === "delta") process.stdout.write(text);
    else if (type === "text_done") console.log();
    else if (type === "done") console.log("Reply sent · mic still listening");
    else if (type !== "tts_start") console.log(type, text);
    this.send(JSON.stringify({type, text, rate, reply: replies && !!text}));
  }

  private result: Result = (type, text) => {
    if (this.closed) return;
    if (type === "partial") {
      this.endpoint.observe(text);
      this.early?.observe(text);
      this.emit(type, text);
      return;
    }
    if (type === "final" && !this.waiting) this.markEndpoint("semantic");
    this.recognition = undefined;
    this.waiting = false;
    this.emit(type, text);
    const early = this.early;
    this.early = undefined;
    this.awaitingAudio = Boolean(type === "final" && text.trim() && early);
    if (this.awaitingAudio && early) void this.responder.respond(text, early);
    else early?.cancel();
    // ASR finalization can take longer than the pause before the next utterance.
    const buffered = this.deferred;
    this.deferred = [];
    for (const [frame, speech] of buffered) this.onFrame(frame, speech);
  };

  private markEndpoint(reason: string) {
    this.waiting = true;
    const quiet = String(this.endpoint.quiet);
    console.log("Turn end", reason, quiet, "ms");
    this.send(JSON.stringify({type: "endpoint", text: quiet, reason}));
    const stats = this.metrics.take(this.gate.rejected);
    this.gate.rejected = 0;
    this.send(JSON.stringify({type: "vad", ...stats}));
  }

  private async prepareCue() {
    if (cachedCue || this.cueLoading) return;
    this.cueLoading = true;
    try {
      const stream = await speech("Mm-hmm.", AbortSignal.timeout(3000));
      cachedCue = Buffer.from(await new Response(stream).arrayBuffer()).toString("base64");
    } catch { console.warn("Skipped listening sound"); }
    finally { this.cueLoading = false; }
  }

  private onFrame(pcm: Buffer, speaking: boolean) {
    if (this.waiting) {
      this.deferred.push([pcm, speaking]);
      return;
    }
    if (!this.recognition) {
      if (!speaking) {
        this.historyAudio.push(pcm);
        if (this.historyAudio.length > 10) this.historyAudio.shift();
        return;
      }
      if (this.awaitingAudio) {
        this.interruptions++;
        this.awaitingAudio = false;
      }
      this.send("speech");
      if (replies) {
        warmConnections();
        this.responder.warm();
        this.early = this.responder.begin();
      }
      this.endpoint = new Endpoint();
      this.cuePlayed = this.cueActive = false;
      this.stt?.start();
      this.recognition = this.stt ?? new OfflineRecognition(this.worker.recognize, this.result);
    }

    const silenceEnd = this.endpoint.feed(speaking);
    const reason = assembly ? this.endpoint.hybridEnd(this.interruptions) : silenceEnd ? "silence" : undefined;
    const ended = !!reason;
    this.early?.frame(this.endpoint.quiet, this.endpoint.limit);
    if (speaking && this.cueActive) {
      this.emit("cue_stop");
      this.cueActive = false;
    }
    if (assembly && this.cues && !this.cuePlayed) {
      if (this.endpoint.voiced === 3200 && speaking) void this.prepareCue();
      if (this.endpoint.voiced >= 4992 && this.endpoint.quiet === 224 && cachedCue) {
        this.send(JSON.stringify({type: "ack", audio: cachedCue}));
        this.cuePlayed = this.cueActive = true;
      }
    }
    if (reason) this.markEndpoint(reason);
    const audio = this.historyAudio.length ? Buffer.concat([...this.historyAudio, pcm]) : pcm;
    this.historyAudio.length = 0;
    this.recognition.write(audio, ended, this.endpoint.quiet);
  }

  close() {
    this.closed = true;
    this.early?.cancel();
    this.responder.close();
    (this.stt ?? this.recognition)?.close();
    this.worker.release();
  }
}
