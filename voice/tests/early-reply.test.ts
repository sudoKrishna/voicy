import {test, expect} from "bun:test";
import {EarlyReply, speculationDelay} from "../src/server/early-reply";

function fixture(enabled = true) {
  const calls: string[] = [], states: string[] = [], signals: AbortSignal[] = [];
  const draft = new EarlyReply(async function* (text, signal) {
    calls.push(text);
    signals.push(signal);
    yield "answer to ";
    yield text;
  }, enabled);
  const finish = (text: string) => Array.fromAsync(draft.confirm(text, new AbortController().signal,
    mode => states.push(mode)));
  draft.observe("How are you", 0);
  return {calls, states, signals, draft, finish};
}

test("prefetch one token and gate output until confirmation", async () => {
  const {draft, calls, states, finish} = fixture();
  draft.frame(256, 700, 300);
  draft.frame(320, 700, 364);
  await Bun.sleep(1);
  expect(calls).toEqual(["How are you"]);
  expect(states).toEqual([]);
  expect(await finish("How are you?")).toEqual(["answer to ", "How are you"]);
  expect(states).toEqual(["Reused"]);
  expect(calls.length).toBe(1);
});

test("changed final discards the draft and generates the corrected reply", async () => {
  const {draft, calls, signals, states, finish} = fixture();
  draft.frame(256, 700, 300);
  expect(await finish("How old are you?")).toEqual(["answer to ", "How old are you?"]);
  expect(signals[0]?.aborted).toBe(true);
  expect(states).toEqual(["Restarted"]);
  expect(calls.length).toBe(2);
});

test("resuming speech cancels and prevents multiple drafts per turn", async () => {
  const {draft, calls, signals, finish} = fixture();
  draft.frame(256, 700, 300);
  draft.frame(0, 700, 332);
  expect(signals[0]?.aborted).toBe(true);
  draft.frame(320, 700, 652);
  expect(calls.length).toBe(1);
  await finish("How are you today?");
  expect(calls.length).toBe(2);
});

test("skip unstable, unfinished, disabled and short pauses", async () => {
  for (const {draft, calls, finish, states} of [fixture(), fixture(false)]) {
    draft.frame(96, 700, 300);
    draft.frame(256, 700, 90);
    draft.frame(512, 1500, 512);
    expect(calls.length).toBe(0);
    await finish("Hi");
    expect(states).toEqual(["Normal"]);
  }
  const off = fixture(false);
  off.draft.frame(512, 700, 512);
  expect(off.calls.length).toBe(0);
});

test("failed prefetch retries exactly once after confirmation", async () => {
  let calls = 0;
  const draft = new EarlyReply(async function* () {
    if (++calls === 1) throw Error("offline");
    yield "ok";
  }, true);
  draft.observe("Hey", 0);
  draft.frame(256, 700, 300);
  const reply = draft.confirm("Hey", new AbortController().signal, mode => expect(mode).toBe("Restarted"));
  expect(await Array.fromAsync(reply)).toEqual(["ok"]);
  expect(calls).toBe(2);
});

test("adaptive delay varies by utterance, while waiting for stability", () => {
  for (const [text, delay] of [
    ["Hello", 100], ["Hi!", 100], ["What is artificial intelligence?", 120],
    ["That sounds good.", 150], ["Maybe later", 300], ["I was thinking, um...", Infinity],
    ["Hold on, can you", Infinity], ["We lived on a", Infinity],
  ] as const) {
    expect(speculationDelay(text)).toBe(delay);
    const {draft, calls} = fixture();
    draft.observe(text, 0);
    draft.frame(delay === Infinity ? 704 : delay - 1, 700, 800);
    expect(calls).toHaveLength(0);
    if (isFinite(delay) && text !== "Hello" && text !== "Hi!") {
      draft.frame(delay, 700, 850);
      expect(calls).toEqual([text]);
    }
    draft.cancel();
  }
});

test("shortcuts never open a speculative chat stream", () => {
  for (const command of ["Hello!", "Hi!", "Can you hear me?", "Thank you.", "Stop.", "Repeat that"]) {
    const {draft, calls} = fixture();
    draft.observe(command, 0);
    draft.frame(704, 700, 704);
    expect(calls).toHaveLength(0);
  }
});

test("preview audio stays private until confirmation and is discarded on revision", async () => {
  for (const revise of [false, true]) {
    const started = Promise.withResolvers<AbortSignal>();
    const early = new EarlyReply(async function* () {
      yield "Here";
      yield " it is.";
      yield " More.";
    }, true, async (phrase, signal) => {
      expect(phrase).toBe("Here it is.");
      started.resolve(signal);
      return new ReadableStream({start(c) { c.close(); }});
    });
    early.observe("What is this?", 0);
    early.frame(160, 700, 160);
    const signal = await started.promise;
    const control = new AbortController();
    expect(early.takeAudio("Here it is.", control.signal)).toBeUndefined();
    const parts: string[] = [];
    for await (const part of early.confirm(revise ? "Something else" : "What is this?", control.signal, () => {})) {
      parts.push(part);
      if (parts.length === 2) {
        const audio = early.takeAudio(parts.join(""), control.signal);
        expect(!!audio).toBe(!revise);
      }
    }
    expect(parts.join("")).toBe("Here it is. More.");
    expect(signal.aborted).toBe(revise);
    control.abort();
    expect(signal.aborted).toBe(true);
  }
});

test("a revised stable partial gets one retry and tolerates initial capitalization", async () => {
  const {draft, calls, finish, states} = fixture();
  draft.frame(160,700,160);
  draft.observe("What time is it",170);
  draft.frame(192,700,192);
  expect(calls).toHaveLength(1);
  draft.frame(320,700,320);
  await finish("what time is it?");
  expect(calls).toHaveLength(2);
  expect(states).toEqual(["Reused"]);
});

test("number and negation revisions discard stale text and cap speculation", async () => {
  const {draft, calls, finish, states} = fixture();
  for (const [i,text] of ["I need 12.", "I need 13.", "I do not need 13."].entries()) {
    draft.observe(text, i*500);
    draft.frame(320,700,i*500+320);
  }
  expect(calls).toHaveLength(2);
  await finish("I do not need 13.");
  expect(states).toEqual(["Restarted"]);
});
