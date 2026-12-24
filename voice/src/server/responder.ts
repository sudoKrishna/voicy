import {SpeechSocket} from "./tts-socket";
import {Conversation, shortcut, audioCache, type Recording} from "./conversation";
import {EarlyReply} from "./early-reply";
import {assembly, speech, tokens, earlyReplies, rate, reply, type Emit, type Message} from "./pipeline";

export class Responder {
  private socket?: SpeechSocket;
  private history = new Conversation();
  private last?: Recording;
  private generation?: AbortController;

  constructor(private emit: Emit, private send: (data: Uint8Array) => void, private pipeline = reply) {
    this.socket = assembly && process.env.TTS_WEBSOCKET !== "0" && this.pipeline === reply
    ? new SpeechSocket(assembly, text => this.emit("tts_status", text)) : undefined;
  }

  warm() { this.socket?.warm(); }

  begin() {
    this.interrupt();
    const context = this.history.context();
    return new EarlyReply((text, signal) =>
      tokens([...context, {role: "user", content: text}], signal), earlyReplies,
      assembly && process.env.TTS_EARLY_START === "1" ? (this.socket?.synth ?? speech) : undefined,
      message => this.emit("draft", message));
  }

  close() { this.interrupt(); this.socket?.close(); }

  interrupt() {
    this.generation?.abort();
  }

  async respond(text: string, early: EarlyReply) {
    const controller = this.generation = new AbortController();
    const command = shortcut(text);
    if (command) early.cancel();
    if (command?.kind === "ack" || command?.kind === "pause") {
      this.emit("control", command.kind === "ack" ? "Acknowledged" : "Waiting");
      return;
    }
    if (command?.kind === "stop" || (command?.kind === "repeat" && !this.last)) {
      this.emit("control", command.kind === "stop" ? "Playback stopped" : "No previous reply yet");
      return;
    }
    const fixed = command?.kind === "fixed" ? command.answer : undefined;
    const saved = command?.kind === "repeat" ? this.last : undefined;
    const cached = saved?.pcm ?? (fixed ? audioCache.get(fixed) : undefined);
    const local = saved?.text ?? fixed;
    if (local && cached) {
      this.emit("llm", JSON.stringify({mode: saved ? "Replay" : "Cached"}));
      this.emit("delta", local);
      this.emit("text_done");
      this.emit("tts_start");
      if (!saved) {
        this.history.remember(text, {role: "assistant", content: local});
        this.last = {text: local, pcm: cached};
      }
      await this.playCached(cached, controller.signal);
      return;
    }
    const answer: Message = {role: "assistant", content: ""};
    if (fixed) this.emit("llm", JSON.stringify({mode: "Fixed"}));
    const response = fixed ? (async function* () { yield fixed; })() : early.confirm(text, controller.signal, (mode, ttft) => {
      this.emit("llm", JSON.stringify({mode, ttft}));
    });
    this.history.remember(text, answer);
    const packets: Buffer[] = [];
    let size = 0;
    await this.pipeline(response, controller.signal, (kind, delta) => {
      if (controller.signal.aborted) return;
      if (kind === "delta") answer.content += delta;
      this.emit(kind, delta);
    }, bytes => {
      if (controller.signal.aborted) return;
      this.send(bytes);
      size += bytes.length;
      if (size <= rate * 2 * 180) packets.push(Buffer.from(bytes));
    }, early, this.socket?.synth).then(() => {
      if (controller.signal.aborted) return;
      if (size && size <= rate * 2 * 180) {
        const pcm = Buffer.concat(packets);
        this.last = {text: answer.content, pcm};
        if (fixed) audioCache.set(fixed, pcm);
      } else this.last = undefined;
      this.emit("done");
    }).catch(error => {
      if (controller.signal.aborted) return;
      controller.abort();
      this.emit("error", "Reply failed: " + error.message);
    });
  }

  private async playCached(pcm: Buffer, signal: AbortSignal) {
    // Bound queued audio so a new utterance can interrupt a replay.
    const packet = Math.floor(rate / 10) * 2;
    for (let offset = 0; offset < pcm.length; offset += packet) {
      if (signal.aborted) return;
      this.send(pcm.subarray(offset, offset + packet));
      if (offset >= packet * 2 && offset + packet < pcm.length) await Bun.sleep(100);
    }
    if (!signal.aborted) this.emit("done");
  }
}
