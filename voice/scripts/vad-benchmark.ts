import {acquireInference} from "../src/server/inference";
import {analyzeFrame, FRAME_BYTES, SpeechGate} from "../src/server/vad";

// Feed the same clip twice to check that a reused worker has clean model state.
const clip = process.argv[2] || "assets/audio/response.wav";
const decoded = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", clip, "-ac", "1",
  "-ar", "16000", "-f", "f32le", "pipe:1"]);
if (decoded.exitCode || decoded.stdout.length < FRAME_BYTES) throw Error(decoded.stderr.toString() || "No complete frames");
const input = decoded.stdout;
let baseline: number[] = [];
for (const pass of ["cold", "reused"]) {
  const start = performance.now();
  const worker = acquireInference();
  const gate = new SpeechGate();
  try {
    await new Promise<void>((resolve, reject) => worker.attach(resolve, reject));
    const ready = performance.now() - start;
    const durations: number[] = [], scores: number[] = [];
    for (let i = 0; i + FRAME_BYTES <= input.length; i += FRAME_BYTES) {
      const frame = input.subarray(i, i + FRAME_BYTES);
      const before = performance.now();
      const {db} = analyzeFrame(frame);
      const score = await new Promise<number>(resolve => worker.vad(frame, resolve));
      gate.feed(score, db);
      durations.push(performance.now() - before);
      scores.push(score);
    }
    const first = durations[0]!;
    durations.sort((a,b) => a-b);
    const percentile = (p: number) => durations[Math.floor(durations.length * p)]!.toFixed(3);
    console.log(pass, "frames", scores.length, "ready ms", ready.toFixed(1),
      "first ms", first.toFixed(3), "p50 ms", percentile(.5), "p95 ms", percentile(.95));
    if (pass === "cold") {
      baseline = scores;
      worker.release();
    } else {
      if (scores.some((score,i) => Math.abs(score - baseline[i]!) > 1e-5)) {
        throw Error("Scores changed after model reset");
      }
      worker.shutdown();
    }
  } catch (error) {
    worker.shutdown();
    throw error;
  }
}
