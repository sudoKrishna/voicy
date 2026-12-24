import {expect, test} from "bun:test";
import {SpeechSocket} from "../src/server/tts-socket";

function setup() {
  const sent: string[] = [];
  const ws = {
    readyState: 1,
    onmessage: null as null | ((event: {data:string}) => void),
    onclose: null as null | (() => void),
    send(data:string) {sent.push(JSON.parse(data).type);},
    close() {this.readyState = 3;},
  };
  const frame = (type:string, audio = "") => ws.onmessage?.({data: JSON.stringify({type, audio})});
  const socket = new SpeechSocket("test", () => {}, () => ws as unknown as WebSocket,
    async () => new Response("fallback").body!);
  return {sent, ws, frame, socket};
}

test("TTS cancellation ignores stale audio and reuses the same socket", async () => {
  const {socket, frame, sent} = setup();
  const first = new AbortController();
  const old = socket.synth("old", first.signal).catch(() => null);
  first.abort();
  const next = socket.synth("new", new AbortController().signal);
  frame("Audio", "AQI=");
  frame("FlushDone");
  expect(sent).toEqual(["Generate","Flush","Cancel"]);
  frame("Cancelled");
  frame("Audio", "AwQ=");
  frame("FlushDone");
  expect(await old).toBeNull();
  expect([...await new Response(await next).bytes()]).toEqual([3,4]);
  expect(sent).toEqual(["Generate","Flush","Cancel","Generate","Flush"]);
  socket.close();
});

test("socket failure before first audio falls back once without duplicating speech", async () => {
  const {socket, ws, frame} = setup();
  const signal = new AbortController().signal;
  const first = socket.synth("first", signal);
  const second = socket.synth("next", signal);
  frame("Audio", "AQI=");
  frame("FlushDone");
  ws.onclose?.();
  expect([...await new Response(await first).bytes()]).toEqual([1,2]);
  expect(await new Response(await second).text()).toBe("fallback");
  socket.close();
});
