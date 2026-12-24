import {Timing, colors, labels, mean, percentile} from "./latency";

const chat = document.querySelector<HTMLElement>("#chat")!;
const table = document.querySelector("table")!;
const summary = document.querySelector<HTMLElement>("#summary")!;
const reset = document.querySelector<HTMLButtonElement>("#reset")!;
const format = (value?: number) => value == null ? "—" : Math.round(value).toLocaleString("en-US");
const turns: Turn[] = [];
const timer = document.querySelector<HTMLElement>("#timer")!;
let clock: ReturnType<typeof setInterval> | undefined;

function waitForStage(stage?: string) {
  clearInterval(clock);
  timer.textContent = "";
  if (!stage) return;
  const start = performance.now();
  const tick = () => { timer.textContent = stage + " · " + format(performance.now() - start) + " ms"; };
  tick();
  clock = setInterval(tick, 100);
}

let sequence = 0;

for (const [i, title] of [...labels, "Total", "Text gen", "TTFT", "Reply path"].entries()) {
  const th = document.createElement("th");
  if (colors[i]) {
    const dot = document.createElement("span");
    dot.style.background = colors[i]!;
    th.append(dot);
  }
  th.append(title);
  document.querySelector("#columns")!.append(th);
}

class Turn extends Timing {
  id = ++sequence;
  article = document.createElement("article");
  user = document.createElement("div");
  assistant = document.createElement("div");
  state = document.createElement("small");
  active = true;
  expected = false;
  interrupted = false;
  preview = false;
  ttft?: number;
  mode?: string;
  constructor() {
    super();
    this.article.append(this.user, this.assistant, this.state);
    this.user.textContent = "Listening…";
    chat.append(this.article);
  }
}

function draw() {
  const body = table.tBodies[0]!;
  const foot = table.tFoot!;
  body.replaceChildren();
  foot.replaceChildren();
  const all = turns.map(t => t.values());
  const measured = all.filter(v => v.total != null);
  const max = Math.max(1, ...all.map(v => v.total ?? v.stages.reduce<number>((a,b) => a+(b??0),0)));
  function row(section: HTMLTableSectionElement, name: string, values: ReturnType<Timing["values"]>, ttft?: number, mode?: string) {
    const tr = section.insertRow();
    tr.insertCell().textContent = name;
    const bar = document.createElement("div");
    bar.className = "bar";
    tr.insertCell().append(bar);
    const peak = Math.max(...values.stages.map(v => v ?? 0));
    values.stages.forEach((value,i) => {
      const cell = tr.insertCell();
      cell.textContent = format(value);
      if (value && value === peak) cell.className = "hot";
      if (!value) return;
      const part = document.createElement("span");
      part.style.background = colors[i]!;
      part.style.width = (100 * value / max) + "%";
      part.title = labels[i] + " · " + format(value) + " ms";
      bar.append(part);
    });
    const total = document.createElement("strong");
    total.textContent = format(values.total);
    tr.insertCell().append(total);
    tr.insertCell().textContent = format(values.generation);
    tr.insertCell().textContent = format(ttft);
    tr.insertCell().textContent = mode ?? "—";
  }
  turns.forEach((t,i) => row(body, "#" + t.id, all[i]!, t.ttft, t.preview ? t.mode + " + TTS" : t.mode));
  const totals = measured.map(v => v.total!);
  const replies = turns.filter(t => t.expected && (t.audio !== undefined || t.interrupted));
  const timed = replies.filter(t => t.audio !== undefined && t.ttft !== undefined);
  const drafts = replies.filter(t => t.mode === "Reused" || t.mode === "Restarted");
  const rate = (count: number, n: number) => n ? Math.round(count * 100 / n) + "% (" + count + "/" + n + ")" : "—";
  document.querySelector("#stats")!.textContent = [
    "P50 " + format(percentile(totals, .5)) + " ms",
    "P95 " + format(percentile(totals, .95)) + " ms",
    "Draft reuse " + rate(drafts.filter(t => t.mode === "Reused").length, drafts.length),
    "TTS reuse " + rate(timed.filter(t => t.preview).length, timed.length),
    "Interrupted before audio " + rate(replies.filter(t => t.interrupted).length, replies.length)
  ].join(" · ");
  if (!measured.length) {
    summary.textContent = turns.length ? "Waiting for first reply audio…" : "Waiting for your first turn.";
    return;
  }
  const stages = labels.map((_,i) => mean(measured.map(v => v.stages[i])));
  const total = mean(measured.map(v => v.total));
  row(foot, "Average", {stages, total, generation: mean(measured.map(v => v.generation))},
    mean(timed.map(t => t.ttft)), timed.length ? timed.filter(t => t.mode === "Reused").length + "/" + timed.length + " reused" : undefined);
  const peak = Math.max(...stages.map(v => v ?? 0));
  summary.textContent = `${measured.length} of ${all.length} turns with audio · ${format(total)} ms average · Longest wait: ${labels[stages.indexOf(peak)]} (${format(peak)} ms)`;
}

function scroll() { chat.scrollTop = chat.scrollHeight; }

export function endTurn(state: string) {
  const t = turns.at(-1);
  if (!t?.active) return;
  waitForStage();
  t.interrupted = state === "Interrupted" && t.expected && t.audio === undefined;
  t.active = false;
  t.state.textContent = "#" + t.id + " · " + state;
  reset.disabled = false;
  scroll();
  draw();
}

export function track(type: string, text = "", reply = false, reason?: string) {
  if (type === "speech") {
    endTurn("Interrupted");
    if (turns.length === 20) turns.shift()!.article.remove();
    turns.push(new Turn());
    reset.disabled = true;
  }
  const t = turns.at(-1);
  if (!t?.active) return;
  const now = performance.now();
  let state = "";
  switch (type) {
    case "control": t.expected = false; return endTurn(text);
    case "tts_reused": t.preview = true; break;
    case "llm": {
      const {mode, ttft} = JSON.parse(text);
      t.mode = mode;
      t.ttft = ttft;
      return; // The immediately following token redraws this row.
    }
    case "speech": state = "Listening"; break;
    case "partial":
      t.user.textContent = text;
      scroll();
      return;
    case "endpoint":
      t.semantic = reason === "semantic";
      t.silence = Number(text);
      t.endpoint = now;
      state = "Finalizing transcript";
      break;
    case "final":
      t.user.textContent = text || "No words recognized";
      t.final = now;
      t.expected = reply;
      if (!reply) return endTurn("Transcription only");
      state = "Waiting for first token";
      break;
    case "delta":
      t.assistant.textContent += text;
      if (t.token !== undefined) { scroll(); return; }
      t.token = now;
      state = t.mode === "Fixed" ? "Fixed reply" : "Generating text";
      break;
    case "tts_start":
      if (t.phrase !== undefined) return;
      t.phrase = now;
      state = t.mode === "Cached" || t.mode === "Replay" ? "Loading audio" : "Synthesizing speech";
      break;
    case "audio": t.audio ??= now; state = "Speaking"; break;
    case "text_done": t.textEnd = now; break;
    case "error": return endTurn(text);
    default: return;
  }
  if (state) waitForStage(t.endpoint !== undefined && t.audio === undefined ? state : undefined);
  if (state) t.state.textContent = "#" + t.id + " · " + state;
  scroll();
  draw();
}

reset.onclick = () => {
  turns.length = sequence = 0;
  chat.replaceChildren();
  document.querySelector("#log")!.textContent = "";
  draw();
};
