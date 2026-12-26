import {careEnabled} from "./care";
import {post, warm} from "./transport";

export type Message = {role: "user" | "assistant"; content: string};
export type Emit = (type: string, text?: string) => void;
export const assembly = process.env.ASSEMBLYAI_API_KEY?.trim();
export const deepgram = process.env.DEEPGRAM_API_KEY?.trim();
const deepseek = process.env.DEEPSEEK_API_KEY?.trim();
export const provider = assembly ? "AssemblyAI" : deepgram ? "Deepgram" : "Vosk";
export const cloud = !!(assembly || deepgram);
export const replies = !!(deepseek && (cloud || Bun.which("espeak")));
export const earlyReplies = !careEnabled && replies && process.env.LLM_EARLY_START !== "0";
export const rate = cloud ? 24000 : 22050;

export function warmConnections() {
  if (deepseek) warm("https://api.deepseek.com");
  if (assembly) warm("https://tts.us.assemblyai.com");
  else if (deepgram) warm("https://api.deepgram.com");
}

export async function* parseTokens(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const bytes of stream) {
    pending += decoder.decode(bytes, {stream: true});
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      const event = JSON.parse(data);
      if (event.error) throw new Error("DeepSeek streaming failed");
      const token = event.choices?.[0]?.delta?.content;
      if (token) yield String(token);
    }
  }
  if (pending.trim() !== "data: [DONE]") throw new Error("DeepSeek stream ended early");
}

export async function* tokens(history: Message[], signal: AbortSignal) {
  const stream = await post("https://api.deepseek.com/chat/completions", "Bearer " + deepseek, {
    model: "deepseek-flash", stream: true, max_tokens: 300, thinking: {type: "disabled"},
    messages: [{role: "system", content: "Respond in the language of the latest user message. Answer immediately in a complete first sentence of 3 to 8 words, or fewer for a simple fact. Then explain as needed. Avoid filler openings. Speak conversationally and concisely. No markdown."}, ...history],
  }, signal);
  yield* parseTokens(stream);
}

export function boundary(text: string, first = false): number {
  let count = 0;
  for (const match of text.matchAll(/\S+/g)) {
    count++;
    const end = match.index + match[0].length;
    const word = match[0].replace(/["'”’)]+$/, "");
    if (/[!?]$/.test(word)) return end;
    if (word.endsWith(".") && !/^(mr|mrs|dr|e\.g|i\.e)\.$/i.test(word)
        && !(end === text.length && /^\d+\.$/.test(word))) return end;
    if (count >= (first ? 4 : 6) && /[,;:—]$/.test(word) && !/\d,$/.test(word)) return end;
    if (count === 16 && end < text.length) return end;
    if (text[end] === "\n") return end + 1;
  }
  return 0;
}

// The trailing token may be only part of a word. Keep it for the next phrase.
export function openingCut(text: string) {
  const words = [...text.matchAll(/\S+(?=\s)/g)];
  for (let i = Math.min(words.length, 8) - 1; i >= 3; i--) {
    const word = words[i]!;
    if (!/^(?:a|an|the|of|to|in|for|and|or|with|dr\.|mr\.|mrs\.|\d[\d,.]*)$/i.test(word[0]))
      return word.index + word[0].length;
  }
  return 0;
}

export async function* phrases(input: AsyncIterable<string>, emit: Emit) {
  const stream = input[Symbol.asyncIterator]();
  let pending = "";
  let first = true;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: Promise<null> | undefined;
  let next = stream.next();
  try {
    while (true) {
      const item = first && deadline && !expired ? await Promise.race([next, deadline]) : await next;
      if (item === null) expired = true;
      else {
        if (item.done) break;
        if (first && !deadline) deadline = new Promise(resolve => {
          timer = setTimeout(() => resolve(null), 100);
        });
        emit("delta", item.value);
        pending += item.value;
        next = stream.next();
        // A synthesis error can close this generator before the next read.
        next.catch(() => {});
      }
      while (pending) {
        const end = boundary(pending, first) || (first && expired ? openingCut(pending) : 0);
        if (!end) break;
        const phrase = pending.slice(0, end).trim();
        pending = pending.slice(end);
        if (phrase) {
          first = false;
          clearTimeout(timer);
          yield phrase;
        }
      }
    }
    emit("text_done");
    if (pending.trim()) yield pending.trim();
  } finally {
    clearTimeout(timer);
    void stream.return?.().catch(() => {});
  }
}

export async function speech(text: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  if (assembly) return post("https://tts.us.assemblyai.com/v1/speech", assembly, {
    text, voice_id: process.env.ASSEMBLYAI_VOICE || "aai-montgomery",
    container: "raw", encoding: "pcm_s16le", sample_rate: rate, stream: true,
  }, signal);
  if (deepgram) return post("https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&container=none&sample_rate=24000", "Token " + deepgram, {text}, signal);
  const proc = Bun.spawn(["espeak", "--stdout", "--stdin"], {stdin: new Blob([text]), stdout: "pipe", signal});
  let header = 44;
  return proc.stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      const skip = Math.min(header, bytes.length);
      header -= skip;
      if (bytes.length > skip) controller.enqueue(bytes.subarray(skip));
    }
  }));
}

// Start the second synthesis request while the first is playing, but serialize PCM writes.
export async function playOrdered(input: AsyncIterable<string>, synth: (s: string) => Promise<ReadableStream<Uint8Array>>,
                                  send: (data: Uint8Array) => void) {
  const jobs: Promise<void>[] = [];
  for await (const phrase of input) {
    const previous = jobs.at(-1);
    const job = (async () => {
      const [stream] = await Promise.all([synth(phrase), previous]);
      let tail = Buffer.alloc(0);
      for await (const packet of stream) {
        const bytes = tail.length ? Buffer.concat([tail, packet]) : Buffer.from(packet);
        const size = bytes.length - bytes.length % 2;
        if (size) send(bytes.subarray(0, size));
        tail = bytes.subarray(size);
      }
      if (tail.length) throw new Error("Incomplete PCM sample");
    })();
    job.catch(() => {}); // Observed below, even if the next token takes time.
    jobs.push(job);
    if (jobs.length === 2) await jobs.shift();
  }
  await Promise.all(jobs);
}

export async function reply(response: AsyncIterable<string>, signal: AbortSignal, emit: Emit, send: (data: Uint8Array) => void,
                            early?: import("./early-reply").EarlyReply, synth = speech) {
  const start = performance.now();
  const marks = new Set<string>();
  const mark = (label: string) => {
    if (marks.has(label) || signal.aborted) return;
    marks.add(label);
    console.log("\n" + label, Math.round(performance.now() - start), "ms");
  };
  const input = phrases(response, (kind, text) => {
    mark(kind === "delta" ? "LLM wait after final" : "Text complete");
    emit(kind, text);
  });
  await playOrdered(input, phrase => {
    mark("TTS start");
    emit("tts_start", phrase);
    const prepared = early?.takeAudio(phrase, signal);
    if (!prepared) return synth(phrase, signal);
    return prepared.then(stream => { emit("tts_reused"); return stream; }, () => {
      signal.throwIfAborted();
      return speech(phrase, signal);
    });
  }, bytes => {
    mark("First PCM");
    send(bytes);
  });
}
