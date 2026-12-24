import {shortcut} from "./conversation";
import {FRAME_MS} from "./vad";

export class Endpoint {
  quiet = 0;
  voiced = 0;
  limit = 700;
  private partial = "";
  private stable = 0;

  // Only accelerate a stable partial from the current stretch of speech.
  // The provider still supplies the final transcript before any reply.
  hybridEnd(interruptions = 0) {
    if (this.quiet >= 1856) return "fallback";
    if (!this.partial || this.stable < 96) return;
    const text = this.partial;
    const command = shortcut(text)?.kind;
    let delay = command === "stop" || command === "pause" ? 160
      : command === "ack" ? 576
      : /^(?:hi|hello|hey)[,.!?]*$/i.test(text) ? 256
      : this.limit > 700 || /(?:\.\.\.|…|\b(?:a|the|to|of|with|about|by|for|in|at|my|your|is|was|can you|i was thinking)[,.!?]*)$/i.test(text) ? 1504
      : /[?？]$/.test(text) ? 320
      : /[.!。！]$/.test(text) ? 512
      : /[,;:—-]$/.test(text) ? 1216
      : 864;
    if (!command && delay >= 512 && !/[?？]$/.test(text)) {
      if (this.voiced >= 5000 || text.split(/\s+/).length >= 16) delay = Math.max(delay, 960);
      if (interruptions >= 2) delay = Math.max(delay, 1152);
      if (/\b(i think|i feel like|i was going to|you|have|take)[,.…]*$/i.test(text) && !/[.!?]$/.test(text))
        delay = 1504;
    }
    if (this.quiet >= delay) return "hybrid";
  }

  observe(text: string) {
    if (this.partial !== text.trim()) this.stable = 0;
    this.partial = text.trim();
    this.limit = /\b(uh+|um+|erm+|hmm+|and|or|but|because|so|then|i mean)[ ,.!?…]*$/i.test(text) ? 1500 : 700;
  }
  feed(speech: boolean) {
    if (speech) {
      this.voiced += FRAME_MS;
      if (this.quiet >= 96) this.partial = "";
      this.stable = 0;
    } else this.stable += FRAME_MS;
    this.quiet = speech ? 0 : this.quiet + FRAME_MS;
    return this.quiet >= this.limit;
  }
}

export interface Recognition {
  write(frame: Buffer, end: boolean, quiet?: number): void;
  close(): void;
}
export type Result = (type: "partial" | "final" | "error", text: string) => void;

export class OfflineRecognition implements Recognition {
  private segments: string[] = [];
  private previous = "";
  private closed = false;
  constructor(private recognize: (pcm: Buffer | undefined, receive: (text: string) => void) => void,
              private result: Result) {}
  write(frame: Buffer, end: boolean) {
    this.recognize(frame, line => {
      if (this.closed) return;
      const {segment, partial, error} = JSON.parse(line);
      if (error) {
        this.close();
        return this.result("error", error);
      }
      if (segment) this.segments.push(segment);
      const text = [...this.segments, partial].filter(Boolean).join(" ");
      if (text !== this.previous) this.result("partial", text);
      this.previous = text;
    });
    if (end) this.recognize(undefined, line => {
      if (this.closed) return;
      const {text, error} = JSON.parse(line);
      if (error) this.result("error", error);
      else this.result("final", [...this.segments, text].filter(Boolean).join(" "));
    });
  }
  close() { this.closed = true; }
}
