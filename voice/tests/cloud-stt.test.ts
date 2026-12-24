import {test, expect, afterEach} from "bun:test";
import {CloudRecognition, type Service} from "../src/server/cloud-stt";

class Socket {
  readyState = 0;
  sent: (string | Uint8Array)[] = [];
  onopen?: () => void;
  onmessage?: (event: {data: string}) => void;
  onclose?: (event: {code: number}) => void;
  open() { this.readyState = 1; this.onopen?.(); }
  send(data: string | Uint8Array) { this.sent.push(data); }
  close() { this.readyState = 3; }
  message(data: object) { this.onmessage?.({data: JSON.stringify(data)}); }
  turn(order: number, text: string, end = false) {
    this.message({type: "Turn", turn_order: order, transcript: text, end_of_turn: end});
  }
  controls() { return this.sent.filter(item => typeof item === "string").map(s => JSON.parse(s).type); }
}

const active: CloudRecognition[] = [];
afterEach(() => { for (const stream of active.splice(0)) stream.close(); });
const frame = Buffer.alloc(2048);

function setup(service: Service = "AssemblyAI") {
  const sockets: Socket[] = [];
  const results: string[] = [];
  const status: string[] = [];
  const stream = new CloudRecognition(service, "test", (type, text) => results.push(type + ":" + text),
    message => status.push(message), url => {
      if (service === "AssemblyAI") expect(url).toContain("mode=balanced");
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    });
  active.push(stream);
  const socket = sockets[0]!;
  socket.open();
  return {stream, socket, sockets, results, status};
}

test("semantic turn ends survive long pauses, duplicates and a follow-up on one socket", () => {
  const {stream, socket, sockets, results} = setup();
  stream.start();
  stream.write(frame, false, 0);
  socket.turn(0, "Can you tell me the");
  stream.write(frame, false, 896);
  expect(results).toEqual(["partial:Can you tell me the"]);
  stream.write(frame, false, 0);
  stream.write(frame, false, 320);
  socket.turn(0, "Can you tell me the time?", true);
  stream.start();
  stream.write(frame, false, 0);
  socket.turn(0, "Stale result", true);
  stream.write(frame, false, 384);
  socket.turn(1, "Thanks.", true);
  expect(results.slice(1)).toEqual(["final:Can you tell me the time?", "final:Thanks."]);
  expect(sockets.length).toBe(1);
  expect(socket.controls()).toEqual([]);
  stream.close();
  expect(socket.controls()).toEqual(["Terminate"]);
});

test("no response over active speech, force endpoint only on fallback", () => {
  const {stream, socket, results} = setup();
  stream.start();
  stream.write(frame, false, 0);
  socket.turn(0, "I need", true);
  expect(results).toEqual(["partial:I need"]);
  stream.write(frame, false, 0);
  socket.turn(1, "some time");
  stream.write(frame, true, 1856);
  expect(socket.controls()).toEqual(["ForceEndpoint"]);
  socket.turn(1, "some time.", true);
  expect(results.at(-1)).toBe("final:I need some time.");
  expect(socket.readyState).toBe(1);
});

test("dropped connection retries once and replays short turn with isolated order numbers", async () => {
  const {stream, socket, sockets, results, status} = setup();
  stream.start();
  stream.write(frame, false);
  socket.turn(3, "wrong");
  socket.onclose?.({code: 1006});
  stream.write(frame, false, 320);
  expect(status.at(-1)).toContain("retrying in 500 ms");
  await Bun.sleep(550);
  const next = sockets[1]!;
  next.open();
  expect(next.sent).toHaveLength(2);
  next.turn(0, "correct", true);
  expect(results.at(-1)).toBe("final:correct");
});

test("Deepgram uses Finalize between turns, CloseStream on Stop", () => {
  const {stream, socket, results} = setup("Deepgram");
  for (const word of ["Hello", "Bye"]) {
    stream.start();
    stream.write(frame, true, 704);
    socket.message({type:"Results", channel:{alternatives:[{transcript:word}]}, is_final:true, from_finalize:true});
  }
  stream.close();
  expect(results).toEqual(["final:Hello","final:Bye"]);
  expect(socket.controls()).toEqual(["Finalize","Finalize","CloseStream"]);
});

test("missing transcript releases the turn and allows another question", async () => {
  const {stream, socket, results} = setup();
  stream.start();
  stream.write(frame, true, 1856);
  await Bun.sleep(2600);
  expect(results).toEqual(["final:"]);
  stream.start();
  stream.write(frame, false, 320);
  socket.turn(1, "Hello", true);
  expect(results.at(-1)).toBe("final:Hello");
});
