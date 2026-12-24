import type {Message} from "./pipeline";

const fixed = new Map([
  ["hi", "Hey! How's it going?"],
  ["hello", "Hey! How's it going?"],
  ["thank you", "You're welcome!"],
  ["can you hear me", "Yes, I can hear you."],
]);

export function shortcut(text: string) {
  const key = text.toLowerCase().trim().replace(/[.!?,…]+$/, "").replace(/\s+/g, " ");
  const words = key.replace(/[,.!?…]+/g, " ").replace(/\s+/g, " ").trim();
  if (/^(?:(?:no|okay|ok|please|just) )*stop(?: stop)*(?: only| please| now)?$/.test(words))
    return {kind: "stop"} as const;
  if (/^(?:pause|wait(?: a (?:second|moment))?|hold on)$/.test(words)) return {kind: "pause"} as const;
  if (/^(?:hm+|mm+|mm+[- ]hm+|uh[- ]huh)$/.test(words)) return {kind: "ack"} as const;
  if (key === "repeat that") return {kind: "repeat"} as const;
  const answer = fixed.get(key);
  if (answer) return {kind: "fixed", answer} as const;
}

// Only these fixed, non-personal phrases are shared between connections.
export const audioCache = new Map<string, Buffer>();
export type Recording = {text: string; pcm: Buffer};

// Keep an extractive recap of older exchanges in user context, never system instructions.
function excerpt(text: string) {
  const line = text.replace(/\s+/g, " ").trim();
  const first = line.match(/^.{1,150}?[.!?](?= |$)/u)?.[0];
  return first ?? (line.length <= 150 ? line : line.slice(0, 147) + "…");
}

export class Conversation {
  private recent: Message[] = [];
  private recap: string[] = [];

  remember(user: string, answer: Message) {
    this.recent.push({role: "user", content: user}, answer);
    if (this.recent.length > 6) {
      const [question, reply] = this.recent.splice(0, 2);
      const line = "User: " + excerpt(question!.content) +
        (reply!.content ? " Assistant: " + excerpt(reply!.content) : "");
      this.recap = [...this.recap.slice(-2), line];
    }
  }

  context(): Message[] {
    const messages = this.recent.filter(m => m.content).map(m => ({...m}));
    if (this.recap.length) messages.unshift({
      role: "user", content: "Earlier conversation excerpts for reference only:\n" + this.recap.join("\n"),
    });
    return messages;
  }
}
