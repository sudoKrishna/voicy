import {test, expect} from "bun:test";
import {boundary, parseTokens, playOrdered} from "../src/server/pipeline";
import {Endpoint} from "../src/server/recognition";

test("700 ms silence, extended for hesitations and reset on speech", () => {
  const turn = new Endpoint();
  turn.feed(true);
  turn.observe("and, uh,");
  for (let i = 0; i < 40; i++) expect(turn.feed(false)).toBe(false);
  turn.feed(true);
  turn.observe("now I'm done.");
  for (let i = 0; i < 21; i++) expect(turn.feed(false)).toBe(false);
  expect(turn.feed(false)).toBe(true);
});

test("chunk at clauses, preserve decimals and abbreviations", () => {
  expect(boundary("Dr. Lee has 3.14")).toBe(0);
  const clause = "Once the first clause is ready,";
  expect(boundary(clause + " we speak")).toBe(clause.length);
  expect(boundary("word ".repeat(17))).toBe(79);
});

test("DeepSeek SSE survives split UTF-8 and multiple packets", async () => {
  const bytes = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"café"}}]}\r\n\ndata: [DONE]\n');
  const input = new ReadableStream<Uint8Array>({start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  }});
  expect(await Array.fromAsync(parseTokens(input))).toEqual(["café"]);
});

test("play before text completes and preserve order and PCM samples", async () => {
  const heard: number[] = [];
  const playing = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  async function* phrases() {
    yield "A";
    await playing.promise;
    yield "B";
  }
  await playOrdered(phrases(), async phrase => new ReadableStream<Uint8Array>({
    async start(controller) {
      if (phrase === "A") {
        controller.enqueue(Uint8Array.of(1, 2, 3));
        await second.promise;
        controller.enqueue(Uint8Array.of(4));
      } else {
        controller.enqueue(Uint8Array.of(5, 6));
        second.resolve();
      }
      controller.close();
    }
  }), bytes => {
    expect(bytes.length % 2).toBe(0);
    heard.push(...bytes);
    playing.resolve();
  });
  expect(heard).toEqual([1, 2, 3, 4, 5, 6]);
});

import {Timing, mean} from "../src/client/latency";

test("latency stages sum to first audio and exclude overlapping text generation", () => {
  const t = Object.assign(new Timing(), {silence:704, endpoint:100, final:300,
    token:900, phrase:1050, textEnd:2250, audio:1450});
  expect(t.values()).toEqual({stages:[704,200,600,150,400], total:2054, generation:1350});
});

test("unfinished replies have no first audio latency and missing stages are not zeros", () => {
  const t = Object.assign(new Timing(), {silence:704, endpoint:100, final:320});
  expect(t.values().total).toBeUndefined();
  expect(mean([undefined, 0, 400])).toBe(200);
  expect(mean([undefined])).toBeUndefined();
});

test("hybrid end waits for stable text and preserves unfinished thoughts", () => {
  for (const [text, delay] of [
    ["No, no, no, stop.",160],["Hello",256],["What time is it?",320],
    ["I'm done.",512],["Hmm.",576],["Some words",864],["I was thinking, um...",1504],
    ["Can you tell me the",1504],["",1856],
  ] as const) {
    const turn = new Endpoint();
    turn.feed(true);
    turn.observe(text);
    while (turn.quiet < delay) {
      expect(turn.hybridEnd()).toBeUndefined();
      turn.feed(false);
    }
    expect(turn.hybridEnd()).toBe(text ? "hybrid" : "fallback");
  }
});

test("a revised or resumed utterance cannot force an old endpoint", () => {
  const turn = new Endpoint();
  turn.observe("What time");
  for (let i=0; i<12; i++) turn.feed(false);
  turn.observe("What time is it?");
  expect(turn.hybridEnd()).toBeUndefined();
  turn.feed(true);
  for (let i=0; i<12; i++) turn.feed(false);
  expect(turn.hybridEnd()).toBeUndefined();
});

import {phrases} from "../src/server/pipeline";

test("first phrase deadline fires during a token stall and preserves partial words", async () => {
  const resume = Promise.withResolvers<void>();
  async function* input() {
    yield "Here are four words fol";
    await resume.promise;
    yield "lowed by more.";
  }
  const chunks = phrases(input(), () => {});
  expect((await chunks.next()).value).toBe("Here are four words");
  resume.resolve();
  expect((await chunks.next()).value).toBe("followed by more.");
  expect((await chunks.next()).done).toBe(true);
});

import {PlaybackBuffer, percentile} from "../src/client/latency";
test("long speech and multiple early interruptions extend statements but preserve quick questions", () => {
  const turn = new Endpoint();
  turn.observe("This is a long explanation.");
  turn.voiced = 5200;
  for (let i=0; i<29; i++) turn.feed(false);
  expect(turn.hybridEnd()).toBeUndefined();
  turn.feed(false);
  expect(turn.hybridEnd()).toBe("hybrid");
  expect(turn.hybridEnd(2)).toBeUndefined();
  turn.observe("What is next?");
  for (let i=0; i<3; i++) turn.feed(false);
  expect(turn.hybridEnd(2)).toBe("hybrid");
});

test("latency nearest ranks and bounded playback delay", () => {
  const totals = Array.from({length:20}, (_,i) => 20-i);
  expect(percentile(totals,.5)).toBe(10);
  expect(percentile(totals,.95)).toBe(19);
  expect(percentile([],.95)).toBeUndefined();
  const delay = new PlaybackBuffer();
  for (let i=0; i<10; i++) { delay.start(); delay.gap(); delay.gap(); delay.complete(); }
  expect(delay.start()).toBe(120);
  delay.complete();
  expect(delay.start()).toBe(110);
});
