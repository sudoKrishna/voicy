import {expect, test} from "bun:test";
import {analyzeFrame, SpeechGate, VadMetrics} from "../src/server/vad";

test("a strong rising onset can interrupt on the first confident frame", () => {
  const gate = new SpeechGate();
  expect(gate.feed(0.08, -55)).toBe(false);
  expect(gate.feed(0.32, -40)).toBe(false);
  expect(gate.feed(0.97, -24)).toBe(true);
  expect(gate.feed(0.39, -36)).toBe(true);
  expect(gate.feed(0.12, -55)).toBe(false);
});

test("isolated peaks, even loud ones, do not start speech from silence", () => {
  const gate = new SpeechGate();
  for (const score of [0.55, 0.85, 0.99]) {
    expect(gate.feed(score, -12)).toBe(false);
    expect(gate.feed(0.01, -63)).toBe(false);
  }
  expect(gate.rejected).toBe(3);
  expect(gate.feed(0.7, -39)).toBe(false);
  expect(gate.feed(0.7, -38)).toBe(true);
});

test("background estimate increases the evidence needed near the noise floor", () => {
  const gate = new SpeechGate();
  for (let i=0; i<40; i++) gate.feed(0.05, -36);
  for (let i=0; i<5; i++) expect(gate.feed(0.55,-35)).toBe(false);
  expect(gate.feed(0.7,-35)).toBe(false);
  expect(gate.feed(0.75,-34)).toBe(false);
  expect(gate.feed(0.74,-34)).toBe(true);
  expect(gate.feed(0.98,-120)).toBe(false);
});

test("PCM conversion clips both signs and measures RMS", () => {
  const input = Buffer.alloc(2048);
  for (let i=0; i<512; i++) input.writeFloatLE(0.5, 4*i);
  expect(analyzeFrame(input).db).toBeCloseTo(-6.02, 2);
  input.writeFloatLE(-1.1, 0);
  input.writeFloatLE(1.1, 4);
  const {pcm} = analyzeFrame(input);
  expect(pcm.length).toBe(1024);
  expect(pcm.readInt16LE(0)).toBe(-32767);
  expect(pcm.readInt16LE(2)).toBe(32767);
});

test("per-frame timing resets after each report", () => {
  const metrics = new VadMetrics();
  metrics.add(0.2, 0.5);
  metrics.add(0.4, 0.9);
  const stats = metrics.take(2);
  expect(stats.inference).toBeCloseTo(0.3);
  expect(stats.roundTrip).toBeCloseTo(0.7);
  expect(stats.rejected).toBe(2);
  metrics.add(1, 2);
  expect(metrics.take(0).frames).toBe(1);
});
