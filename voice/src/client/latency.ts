export const labels = ["Turn end", "ASR", "LLM wait", "Phrase", "TTS"];
export const colors = ["#94a6c1","#79b7ff","#b59afa","#f7bd74","#67dcc4"];

export class Timing {
  semantic = false;
  silence?: number;
  endpoint?: number;
  final?: number;
  token?: number;
  phrase?: number;
  audio?: number;
  textEnd?: number;

  values() {
    const diff = (a?: number, b?: number) => a == null || b == null ? undefined : Math.max(0, b-a);
    const stages = [this.silence, this.semantic ? undefined : diff(this.endpoint, this.final), diff(this.final, this.token),
      diff(this.token, this.phrase), diff(this.phrase, this.audio)];
    const wait = diff(this.endpoint, this.audio);
    const total = this.silence == null || wait == null ? undefined : this.silence + wait;
    return { stages, total, generation: diff(this.token, this.textEnd) };
  }
}

export function mean(rows: (number | undefined)[]) {
  const measured = rows.filter((x): x is number => x !== undefined);
  return measured.length ? measured.reduce((a,b) => a+b,0) / measured.length : undefined;
}

// Nearest-rank percentiles over completed first-audio measurements.
export function percentile(samples: number[], fraction: number) {
  return [...samples].sort((a,b) => a-b)[Math.ceil(samples.length * fraction)-1];
}

export class PlaybackBuffer {
  ms = 40;
  private underrun = false;
  gap() {
    if (!this.underrun) this.ms = Math.min(120, this.ms + 20);
    this.underrun = true;
  }
  complete() {
    if (!this.underrun) this.ms = Math.max(40, this.ms - 10);
    this.underrun = false;
  }
  start() { this.underrun = false; return this.ms; }
}
