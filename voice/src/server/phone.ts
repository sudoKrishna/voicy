import twilio from "twilio";
import {checkout} from "./checkout";
import express from "express";
import {CareAgent} from "./care";
import {Conversation} from "./conversation";

export function phoneRouter(url: string, secret: string, create = (id: string, from: string) => new CareAgent(id, undefined, checkout(from))) {
  const router = express.Router();
  const calls = new Map<string, {
    agent: CareAgent; history: Conversation; updated: number; busy: boolean;
    turn: number; answer?: string;
  }>();
  router.post("/", express.urlencoded({extended: false, limit: "8kb"}), async (req, res) => {
    const query = req.originalUrl.slice(req.originalUrl.split("?")[0]!.length);
    if (!secret || !req.body || !twilio.validateRequest(secret, req.get("X-Twilio-Signature") ?? "", url + query, req.body))
      return res.sendStatus(403);
    const {CallSid: callId, SpeechResult: text, From: from} = req.body;
    const turn = Number(req.query.turn);
    function speak(answer: string, next: number) {
      const voice = new twilio.twiml.VoiceResponse();
      voice.gather({input: ["speech"], speechTimeout: "auto", action: url + "?turn=" + next, method: "POST"}).say(answer);
      voice.say("Goodbye.");
      res.type("text/xml").send(voice.toString());
    }
    if (typeof callId !== "string" || !/^[\w.-]{1,128}$/.test(callId)) return res.sendStatus(400);
    const now = Date.now();
    for (const [id, state] of calls)
      if (!state.busy && now - state.updated > 900000) calls.delete(id);
    if (req.body.CallStatus === "completed") {
      calls.delete(callId);
      return res.sendStatus(204);
    }
    if (!query) return speak("Hello, I am your AI support assistant. How can I help?", 1);
    if (typeof text !== "string" || !text.trim() || text.length > 2000 || !Number.isSafeInteger(turn) || turn < 1)
      return res.sendStatus(400);
    let state = calls.get(callId);
    if (!state) {
      if (turn !== 1) return res.sendStatus(409);
      state = {agent: create(callId, from), history: new Conversation(), updated: now, busy: false, turn: 0};
      calls.set(callId, state);
    }
    if (state.busy) return res.sendStatus(409);
    if (turn === state.turn) return speak(state.answer!, turn + 1);
    if (turn !== state.turn + 1) return res.sendStatus(409);
    state.busy = true;
    try {
      const answer = await state.agent.answer(state.history.context(), text, AbortSignal.timeout(11000));
      state.history.remember(text, {role: "assistant", content: answer});
      state.answer = answer;
      state.turn = turn;
      return speak(answer, turn + 1);
    } catch {
      return speak("Sorry, I could not process that. Please try again.", turn);
    } finally {
      state.updated = Date.now();
      state.busy = false;
    }
  });
  return router;
}
