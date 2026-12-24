import {test, expect} from "bun:test";
import {Conversation, shortcut} from "../src/server/conversation";
import {boundary} from "../src/server/pipeline";

test("exact local commands do not swallow longer requests", () => {
  expect(shortcut("HELLO!")).toEqual({kind: "fixed", answer:"Hey! How's it going?"});
  expect(shortcut("thank you.")).toEqual({kind:"fixed",answer:"You're welcome!"});
  expect(shortcut("Can you hear me?")).toEqual({kind:"fixed",answer:"Yes, I can hear you."});
  expect(shortcut("Stop.")?.kind).toBe("stop");
  expect(shortcut("Okay, stop.")?.kind).toBe("stop");
  expect(shortcut("Repeat   that!")?.kind).toBe("repeat");
  for (const other of ["Stop by tomorrow", "Repeat that in Hindi", "Hello, what time is it?", "Thank you for helping"]) {
    expect(shortcut(other)).toBeUndefined();
  }
});

test("context contains a bounded recap plus three recent exchanges", () => {
  const c = new Conversation();
  for (let i = 1; i <= 12; i++) c.remember("question " + i, {role:"assistant",content:"answer " + i + ". " + "x".repeat(300)});
  const context = c.context();
  expect(context).toHaveLength(7);
  expect(context[0]?.role).toBe("user");
  expect(context[0]?.content).toContain("question 9");
  expect(context[0]?.content).not.toContain("question 6");
  expect(context[0]!.content.length).toBeLessThan(1050);
  expect(context[1]?.content).toBe("question 10");
  expect(context[6]?.content.startsWith("answer 12")).toBe(true);
});

test("short opening clauses start speech earlier without splitting numbers", () => {
  expect(boundary("That is absolutely correct,", true)).toBe("That is absolutely correct,".length);
  expect(boundary("That is absolutely correct,")).toBe(0);
  expect(boundary("The total is 10,", true)).toBe(0);
});

import {Responder} from "../src/server/responder";
import {audioCache} from "../src/server/conversation";
import type {reply} from "../src/server/pipeline";

test("fixed responses synthesize once, replay exact samples, and keep private replies session-local", async () => {
  audioCache.clear();
  let requests = 0;
  const fake: typeof reply = async (input, _signal, emit, send) => {
    requests++;
    for await (const text of input) emit("delta", text);
    send(Buffer.from([1,2,3,4]));
  };
  const heard: number[][] = [], events: string[] = [];
  const assistant = new Responder((type, text) => events.push(type + " " + text), data => heard.push([...data]), fake);
  for (const command of ["Hello", "hello!", "Repeat that", "Stop"]) {
    await assistant.respond(command, assistant.begin());
  }
  expect(requests).toBe(1);
  expect(heard).toEqual(Array(3).fill([1,2,3,4]));
  expect(events.at(-1)).toBe("control Playback stopped");
  const other = new Responder((type, text) => events.push(type + " " + text), () => {}, fake);
  await other.respond("Repeat that", other.begin());
  expect(events.at(-1)).toBe("control No previous reply yet");
  expect(requests).toBe(1);
  audioCache.clear();
});

test("interrupted replay stops sending buffered audio", async () => {
  audioCache.set("You're welcome!", Buffer.alloc(96000));
  let packets = 0;
  const assistant = new Responder(() => {}, () => { packets++; });
  const replay = assistant.respond("thank you", assistant.begin());
  assistant.interrupt();
  await replay;
  expect(packets).toBe(3);
  audioCache.clear();
});

test("spoken controls stay local without swallowing ordinary requests", async () => {
  const events: string[] = [];
  const assistant = new Responder((type, text) => events.push(type + " " + text), () => {},
    async () => { throw Error("unexpected generation"); });
  for (const text of ["No, no, no, stop.", "Stop only.", "Hmm.", "Wait a second."])
    await assistant.respond(text, assistant.begin());
  expect(events).toEqual(["control Playback stopped", "control Playback stopped", "control Acknowledged", "control Waiting"]);
  for (const text of ["Stop only when I ask", "Hmm, tell me more", "Wait for my answer", "How do I stop?"])
    expect(shortcut(text)).toBeUndefined();
});
