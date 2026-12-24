import {boundary, type speech} from "./pipeline";
import {shortcut} from "./conversation";

// Keep punctuation inside the transcript, including decimals, signs and names.
function comparable(text: string) {
  return text.trim().replace(/^([A-Z])(?=[a-z])/, c => c.toLowerCase()).replace(/\s+/g, " ").replace(/[.!?,]+$/, "");
}

export function speculationDelay(text: string): number {
  const value = text.trim();
  const plain = comparable(value);
  if (!/[\p{L}\p{N}]/u.test(plain) || /\b(uh+|um+|erm+|hmm+|and|or|but|because|so|then|i mean|i was thinking|can you|a|the|to|about|of|on|with)[ ,.!?…]*$/i.test(value))
    return Infinity;
  if (/^(hello|hi|hey)$/i.test(plain)) return 100;
  if (/[?？]$/.test(value) || /^(what|where|when|why|how|who|is|are|do|does|can|could|would|will)\b/i.test(plain) && plain.split(/\s+/).length >= 3) return 120;
  if (/[.!。！]$/.test(value) && !/(?:\.\.\.|…)$/.test(value)) return 150;
  return 300;
}

type Start = (text: string, signal: AbortSignal) => AsyncGenerator<string>;

function request(text: string, start: Start) {
  const controller = new AbortController();
  const started = performance.now();
  const stream = start(text, controller.signal);
  // Pull one token to start the HTTP request. Leave further reads to the
  // confirmed reply. A discarded or failed draft must never reject unobserved.
  const first = stream.next().then(item => ({
    item, ttft: Math.round(performance.now() - started),
  })).catch((error: unknown) => ({error}));
  const buffered: Promise<IteratorResult<string>>[] = [];
  return {controller, stream, first, buffered};
}

export class EarlyReply {
  private partial = "";
  private changedAt = 0;
  private attempts = 0;
  private previous = "";
  private draft?: ReturnType<typeof request>;

  private preview?: {phrase: string; controller: AbortController; audio: ReturnType<typeof speech>};
  constructor(private start: Start, private enabled: boolean, private synth?: typeof speech,
              private report: (message: string) => void = () => {}) {}

  // Buffer at most one opening phrase. Confirmation takes ownership of any
  // pending read, so a slow token never blocks release of earlier tokens.
  private async prepare(draft: ReturnType<typeof request>, synth: typeof speech) {
    const first = await draft.first;
    if ("error" in first || first.item.done) return;
    let text = first.item.value;
    while (this.draft === draft && text.length <= 240) {
      const end = boundary(text, true);
      if (end) {
        const phrase = text.slice(0, end).trim();
        if (!phrase) return;
        const controller = new AbortController();
        const audio = synth(phrase, controller.signal);
        audio.catch(() => {});
        this.preview = {phrase, controller, audio};
        return;
      }
      if (draft.buffered.length >= 32) return;
      const next = draft.stream.next();
      draft.buffered.push(next);
      const item = await next;
      if (item.done) return;
      text += item.value;
    }
  }

  takeAudio(phrase: string, signal: AbortSignal) {
    if (this.draft) return;
    const preview = this.preview;
    this.preview = undefined;
    if (!preview) return;
    if (phrase !== preview.phrase || signal.aborted) {
      preview.controller.abort();
      return;
    }
    signal.addEventListener("abort", () => preview.controller.abort(), {once: true});
    return preview.audio;
  }

  observe(text: string, now = performance.now()) {
    if (comparable(text) !== comparable(this.partial)) {
      this.cancel("partial revised");
      this.changedAt = now;
    }
    this.partial = text;
  }

  frame(quietMs: number, threshold: number, now = performance.now()) {
    if (!quietMs) this.cancel("speech resumed");
    if (!this.enabled || this.attempts >= 2 || comparable(this.partial) === this.previous || !quietMs || threshold > 700 || shortcut(this.partial)) return;
    const delay = speculationDelay(this.partial);
    if (quietMs < delay || now - this.changedAt < Math.min(delay, 128)) return;

    this.previous = comparable(this.partial);
    this.report("Attempt " + ++this.attempts + " · " + quietMs + " ms silence");
    this.draft = request(this.partial, this.start);
    if (this.synth) void this.prepare(this.draft, this.synth).catch(() => {});
  }

  cancel(reason = "turn cancelled") {
    this.preview?.controller.abort();
    this.preview = undefined;
    if (!this.draft) return;
    this.report("Discarded · " + reason);
    this.draft.controller.abort();
    void this.draft.stream.return(undefined).catch(() => {});
    this.draft = undefined;
  }

  // Only the final transcript can unlock the stream for display and playback.
  async *confirm(text: string, signal: AbortSignal, metrics: (mode: string, ttft: number) => void) {
    if (comparable(text) !== comparable(this.partial)) this.cancel("final transcript changed");
    let current = this.draft;
    this.draft = undefined;
    let mode = current ? "Reused" : this.attempts ? "Restarted" : "Normal";
    const abort = () => current?.controller.abort();
    signal.addEventListener("abort", abort, {once: true});
    try {
      signal.throwIfAborted();
      if (!current) current = request(text, this.start);
      let first = await current.first;
      signal.throwIfAborted();
      if (("error" in first || first.item.done) && mode === "Reused") {
        this.report("Discarded · no usable token");
        current.controller.abort();
        current = request(text, this.start);
        mode = "Restarted";
        first = await current.first;
        signal.throwIfAborted();
      }
      if ("error" in first) throw first.error;
      if (first.item.done) throw new Error("DeepSeek returned no text. Check API access and connection.");
      metrics(mode, first.ttft);
      yield first.item.value;
      for (const next of current.buffered) {
        const item = await next;
        signal.throwIfAborted();
        if (item.done) return;
        yield item.value;
      }
      yield* current.stream;
    } finally {
      this.cancel();
      signal.removeEventListener("abort", abort);
      abort();
    }
  }
}
