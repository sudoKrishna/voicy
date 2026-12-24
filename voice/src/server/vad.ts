export const FRAME_MS = 32;
export const FRAME_BYTES = 512 * 4;

// Separate onset and continuation thresholds keep quiet syllables from
// repeatedly crossing the start boundary. Only learn noise from non-speech.
export class SpeechGate {
  private noiseDb = -65;
  private initialized = false;
  private active = false;
  private previous = 0;
  private candidates = 0;
  rejected = 0;

  feed(score: number, db: number): boolean {
    if (score < 0.15 && db > -90) {
      const target = Math.min(-25, db);
      this.noiseDb = this.initialized ? this.noiseDb + 0.05 * (target - this.noiseDb) : target;
      this.initialized = true;
    }
    const margin = db - this.noiseDb;
    const noisy = this.noiseDb > -45;
    const threshold = noisy ? 0.65 : 0.5;
    const audible = db > -78;
    if (this.active) {
      this.active = audible && score >= 0.35;
    } else if (audible && score >= threshold) {
      this.candidates++;
      // Fast path for a clear rising onset. Otherwise confirm across frames,
      // requiring stronger evidence close to the estimated background level.
      const rising = score >= 0.93 && this.previous >= 0.2 && margin >= 6;
      const required = margin < 4 && score < 0.85 ? 3 : 2;
      this.active = rising || this.candidates >= required;
    } else if (this.candidates) {
      this.rejected++;
      this.candidates = 0;
    }
    if (this.active) this.candidates = 0;
    this.previous = audible ? score : 0;
    return this.active;
  }
}

export function analyzeFrame(frame: Buffer) {
  const pcm = Buffer.allocUnsafe(frame.length / 2);
  let power = 0;
  for (let i = 0; i < frame.length; i += 4) {
    const sample = Math.max(-1, Math.min(1, frame.readFloatLE(i)));
    power += sample * sample;
    pcm.writeInt16LE(Math.trunc(sample * 32767), i / 2);
  }
  return {pcm, db: 10 * Math.log10(Math.max(1e-12, power / 512))};
}

export class VadMetrics {
  private count = 0;
  private compute = 0;
  private roundTrip = 0;
  add(compute: number, roundTrip: number) {
    this.count++;
    this.compute += compute;
    this.roundTrip += roundTrip;
  }
  take(rejected: number) {
    const result = {frames: this.count, inference: this.compute / this.count,
      roundTrip: this.roundTrip / this.count, rejected};
    this.count = this.compute = this.roundTrip = 0;
    return result;
  }
}
