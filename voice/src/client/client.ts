import {PlaybackBuffer} from "./latency";
/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

import {track, endTurn} from "./dashboard";

const play = document.querySelector<HTMLButtonElement>("#play")!;
const stop = document.querySelector<HTMLButtonElement>("#stop")!;
const log = document.querySelector<HTMLElement>("#log")!;

function report(message: string) {
  console.log(message);
  log.prepend(message + "\n");
}

play.onclick = async () => {
  play.disabled = true;
  const context = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" });
  let mic: MediaStream | undefined;
  let detector: WebSocket;
  let source: AudioBufferSourceNode | null = null;
  let started: number;
  let finished = false, replying = false;
  const status = document.querySelector<HTMLElement>("#status")!;
  let receivedText = false, cached = false, fixed = false;
  const bufferPolicy = new PlaybackBuffer();
  const scheduled = new Set<AudioBufferSourceNode>();
  let cue: AudioBufferSourceNode | null = null, ttsStarted = false;
  const cues = document.querySelector<HTMLInputElement>("#cues")!;
  cues.onchange = () => {
    if (!cues.checked) cue?.stop();
    if (detector?.readyState === WebSocket.OPEN) detector.send(cues.checked ? "cues:on" : "cues:off");
  };
  let replyRate: number, finalTime: number, nextAudio = 0, firstAudio: number | undefined, done = false;
  const elapsed = () => Math.round(performance.now() - finalTime);

  function listening(message: string) {
    if (finished) return;
    for (const node of scheduled) {
      node.onended = null;
      node.stop();
    }
    scheduled.clear();
    replying = done = false;
    firstAudio = undefined;
    nextAudio = 0;
    status.textContent = "Mic on · Listening for your next turn";
    report(message);
  }

  function replyPlayed() {
    if (finished || !done || scheduled.size) return;
    bufferPolicy.complete();
    endTurn("Reply complete");
    listening("Reply complete · listening");
    if (detector.readyState === WebSocket.OPEN) detector.send("played");
  }

  function playCue(audio: string) {
    if (!document.querySelector<HTMLInputElement>("#cues")!.checked || cue) return;
    const bytes = Uint8Array.from(atob(audio), c => c.charCodeAt(0));
    const pcm = new Int16Array(bytes.buffer);
    if (!pcm.length) return;
    const buffer = context.createBuffer(1, pcm.length, 24000);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 65536;
    cue = context.createBufferSource();
    cue.buffer = buffer;
    cue.connect(context.destination);
    cue.onended = () => { cue = null; };
    cue.start();
  }

  function playPacket(packet: ArrayBuffer) {
    const pcm = new Int16Array(packet);
    const buffer = context.createBuffer(1, pcm.length, replyRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 32768;
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(context.destination);
    scheduled.add(node);
    node.onended = () => {
      scheduled.delete(node);
      replyPlayed();
    };
    if (firstAudio === undefined) {
      track("audio");
      report(`First audio received · ${elapsed()} ms`);
      status.textContent = "Mic on · Speaking";
      const delay = bufferPolicy.start();
      report("Playback buffer · " + delay + " ms");
      firstAudio = context.currentTime + delay / 1000;
      nextAudio = firstAudio;
    } else if (context.currentTime > nextAudio + 0.01) {
      bufferPolicy.gap();
    }
    nextAudio = Math.max(nextAudio, context.currentTime);
    node.start(nextAudio);
    nextAudio += buffer.duration;
  }

  function finish(message: string) {
    if (finished) return;
    finished = true;
    endTurn(message);
    status.textContent = "Mic off";
    source?.stop();
    for (const node of scheduled) node.stop();
    report(message);
    stop.disabled = true;
    mic?.getTracks().forEach(track => track.stop());
    detector?.close();
    context.close();
    play.disabled = false;
  }

  try {
    status.textContent = "Loading Silero…";
    report("Loading Silero before starting microphone…");
    await context.resume();
    const response = await fetch("/response.mp3");
    const clip = await context.decodeAudioData(await response.arrayBuffer());
    await context.audioWorklet.addModule("/capture.js");
    const capture = new AudioWorkletNode(context, "capture");
    async function connect() {
      detector = new WebSocket(`ws://${location.host}/vad?cues=${cues.checked ? "on" : "off"}`);
      detector.binaryType = "arraybuffer";
      await new Promise<void>((resolve, reject) => {
        detector.onmessage = event => {
          if (event.data === "ready") resolve();
        };
        detector.onclose = () => reject(new Error("Cannot connect to Python VAD"));
      });
      detector.onclose = async () => {
        if (finished) return;
        endTurn("Disconnected");
        listening("Connection lost");
        while (!finished) {
          status.textContent = "Mic on · Reconnecting…";
          await new Promise(resolve => setTimeout(resolve, 1500));
          if (finished) return;
          try {
            await connect();
            if (!finished) listening("Reconnected · listening");
            return;
          } catch { /* Retry while the session is active. */ }
        }
      };
      detector.onmessage = event => {
        if (finished) return;
        if (event.data instanceof ArrayBuffer) return playPacket(event.data);
        if (event.data !== "speech") {
          const message = JSON.parse(event.data);
          const { type, text, reply, rate, audio } = message;
          if (type === "tts_status") return report("TTS · " + text);
          if (type === "draft") return report("Draft · " + text);
          if (type === "tts_reused") report("Reusing speculative speech");
          if (type === "stt") return report("STT · " + text);
          if (type === "vad") {
            const {frames, inference, roundTrip, rejected} = message;
            return report(`VAD · ${frames} frames · mean inference ${inference.toFixed(2)} ms · worker round trip ${roundTrip.toFixed(2)} ms · ${rejected} rejected bursts`);
          }
          track(type, text, reply, message.reason);
          if (type === "control") return listening(text + " · listening");
          if (type === "llm") {
            const {mode} = JSON.parse(text);
            cached = mode === "Cached" || mode === "Replay";
            fixed = cached || mode === "Fixed";
            if (fixed) report("Reply source · " + mode);
          }
          if (type === "endpoint") {
            cue?.stop();
            return report(`Turn end · ${message.reason ?? "silence"} · ${text} ms`);
          }
          if (type === "cue_stop") return cue?.stop();
          if (type === "tts_start" && !ttsStarted) {
            ttsStarted = true;
            if (!cached) report(`First phrase confirmed for TTS · ${elapsed()} ms`);
          }
          if (type === "ack") return playCue(audio);
          if (type === "error") return listening(text);
          if (type === "partial") report("partial: " + text);
          if (type === "final") {
            cue?.stop();
            replyRate = rate;
            finalTime = performance.now();
            ttsStarted = false;
            report("Turn end · final: " + (text || "[no words recognized]"));
            if (!reply) return listening("Listening · mic active");
            replying = true;
            status.textContent = "Mic on · Preparing reply";
          }
          if (type === "delta") {
            if (!receivedText && !fixed) report(`First token after ASR final · ${elapsed()} ms`);
            receivedText = true;
          }
          if (type === "text_done" && !fixed) report(`Text complete · ${elapsed()} ms`);
          if (type === "done") {
            done = true;
            replyPlayed();
          }
          return;
        }
        track("speech");
        receivedText = cached = fixed = false;
        if (!source) {
          const seconds = Math.max(0, context.currentTime - (firstAudio ?? context.currentTime));
          return listening(replying ? `Reply interrupted at ${Math.round(seconds * 1000)} ms` : "Listening · mic active");
        }
        source.onended = null;
        source.stop();
        source = null;
        const played = context.currentTime - started;
        report(`interrupted at ${Math.round(played * 1000)} ms`);
        listening("Listening · mic active");
      };
    }
    await connect();
    mic = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, channelCount: 1
    }});
    capture.port.onmessage = event => {
      if (detector.readyState === WebSocket.OPEN) detector.send(event.data);
    };
    context.createMediaStreamSource(mic).connect(capture);
    capture.connect(context.destination); // Worklet output is silent.
    source = context.createBufferSource();
    source.buffer = clip;
    source.connect(context.destination);
    source.onended = () => {
      source = null;
      listening("Playback complete · listening");
    };
    stop.onclick = () => finish("Stopped");
    stop.disabled = false;
    started = context.currentTime;
    source.start(started);
    status.textContent = "Mic on · Playing";
    report("Playing · mic active");
  } catch (error) {
    finish(String(error));
  }
};
