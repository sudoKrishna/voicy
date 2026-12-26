import {phoneRouter} from "./phone";
import {careEnabled} from "./care";
import {preloadInference} from "./inference";
import express from "express";
import {createServer} from "node:http";
import {WebSocketServer} from "ws";
import {Session} from "./session";
import {earlyReplies, cloud, provider, replies} from "./pipeline";

const root = import.meta.dir + "/../..";
const client = root + "/src/client";
const assets = await Bun.build({
  entrypoints: [client + "/client.ts", client + "/capture.ts"],
  target: "browser",
});
if (!assets.success) throw new AggregateError(assets.logs, "Browser build failed");
const scripts = new Map(assets.outputs.map(file => ["/" + file.path.split("/").pop(), file]));
const notice = [
  cloud ? provider + " receives speech including up to 320 ms of preceding audio." : "Local Vosk transcription.",
  cloud ? "STT stays connected until Stop. Idle time may be billed." : "",
  replies ? "AI voice by " + (cloud ? provider : "local eSpeak") + "." : "Transcription only.",
  earlyReplies ? "DeepSeek may receive partial transcripts during pauses." : replies ? "DeepSeek receives final transcripts." : "",
].join(" ");
const page = (await Bun.file(client + "/index.html").text()).replace("{{provider}}", notice);

const app = express();
app.disable("x-powered-by");
if (careEnabled && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VOICE_URL && process.env.DEEPSEEK_API_KEY)
  app.use("/phone/voice", phoneRouter(process.env.TWILIO_VOICE_URL, process.env.TWILIO_AUTH_TOKEN));
app.get("/", (_req, res) => {
  res.set("Cache-Control", "no-store").type("html").send(page);
});
app.get("/response.mp3", (_req, res) => {
  res.sendFile("Rihanna - Diamonds.mp3", {root: root + "/assets/audio"});
});
for (const [path, script] of scripts) {
  const code = await script.text();
  app.get(path, (_req, res) => {
    res.set("Cache-Control", "no-store").type("text/javascript").send(code);
  });
}
app.get("/vad", (_req, res) => res.sendStatus(426));

const server = createServer(app);
const sockets = new WebSocketServer({noServer: true, maxPayload: 2048, perMessageDeflate: false});
const host = "127.0.0.1";
let origin = "";

server.on("upgrade", (req, socket, head) => {
  if (req.headers.origin !== origin) {
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  const url = new URL(req.url ?? "/", origin);
  if (url.pathname !== "/vad") {
    socket.destroy();
    return;
  }
  sockets.handleUpgrade(req, socket, head, ws => {
    console.log("Session open · starting Silero");
    ws.on("error", error => console.error("Voice socket:", error.message));
    const session = new Session(url.searchParams.get("cues") !== "off",
      data => { if (ws.readyState === ws.OPEN) ws.send(data); },
      () => ws.close(1011));
    ws.on("message", (data, binary) => {
      if (!binary) session.receive(data.toString());
      else if (Buffer.isBuffer(data)) session.receive(data);
    });
    ws.once("close", () => {
      session.close();
      console.log("Session closed");
    });
  });
});

server.once("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EADDRINUSE") throw error;
  console.log("Port 3000 busy. Selecting a free port.");
  server.listen(0, host);
});
server.once("listening", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing TCP address");
  origin = "http://" + host + ":" + address.port;
  console.log("Open", origin + "/");
  preloadInference();
});
server.listen(3000, host);
