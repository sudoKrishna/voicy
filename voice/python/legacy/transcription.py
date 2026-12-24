import json
import re
from collections import deque

from vosk import KaldiRecognizer

RATE = 16000
FRAME = 512
SILENCE_MS = 700


class Endpoint:
    def __init__(self):
        self.history = deque(maxlen=10)
        self.started = False
        self.quiet_samples = 0
        self.silence_ms = SILENCE_MS

    def observe(self, text):
        # Give English hesitations and dangling conjunctions extra time.
        tail = text.lower().rstrip(" ,.!?…")
        unfinished = re.search(r"\b(?:uh+|um+|erm+|hmm+|and|or|but|because|so|then|i mean)$", tail)
        self.silence_ms = 1500 if unfinished else SILENCE_MS

    @property
    def ended(self):
        return self.quiet_samples * 1000 >= self.silence_ms * RATE

    def feed(self, pcm, speech):
        if not self.started:
            if not speech:
                self.history.append(pcm)
                return None
            self.started = True
            pcm = b"".join(self.history) + pcm
            self.history.clear()

        self.quiet_samples = 0 if speech else self.quiet_samples + FRAME
        return pcm, self.ended


class Turn(Endpoint):
    def __init__(self, model):
        super().__init__()
        self.recognizer = KaldiRecognizer(model, RATE)
        self.segments = []
        self.previous = ""

    def feed(self, pcm, speech):
        frame = super().feed(pcm, speech)
        if frame is None:
            return None
        pcm, ended = frame
        r = self.recognizer
        # Vosk may split a long utterance internally. Only Silero ends the turn.
        if r.AcceptWaveform(pcm):
            self.segments.append(json.loads(r.Result())["text"])

        if ended:
            self.segments.append(json.loads(r.FinalResult())["text"])
            return "final", " ".join(filter(None, self.segments))

        partial = json.loads(r.PartialResult())["partial"]
        text = " ".join(filter(None, [*self.segments, partial]))
        if text != self.previous:
            self.previous = text
            return "partial", text
