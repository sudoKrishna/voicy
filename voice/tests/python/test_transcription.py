import unittest
from unittest.mock import patch

from python.legacy.transcription import FRAME, Turn


class EndpointTest(unittest.TestCase):
    @patch("python.legacy.transcription.KaldiRecognizer")
    def test_silence_resets_on_resumed_speech(self, factory):
        decoder = factory.return_value
        decoder.AcceptWaveform.return_value = False
        decoder.PartialResult.return_value = '{"partial":"one"}'
        decoder.FinalResult.return_value = '{"text":"one two"}'
        turn = Turn(None)
        frame = bytes(FRAME * 2)
        for _ in range(30):
            self.assertIsNone(turn.feed(frame, False))
        decoder.AcceptWaveform.assert_not_called()
        self.assertEqual(turn.feed(frame, True), ("partial", "one"))
        decoder.AcceptWaveform.assert_called_once_with(frame * 11)
        for _ in range(21):
            self.assertIsNone(turn.feed(frame, False))
        self.assertIsNone(turn.feed(frame, True))
        for _ in range(21):
            self.assertIsNone(turn.feed(frame, False))
        self.assertEqual(turn.feed(frame, False), ("final", "one two"))
        decoder.FinalResult.assert_called_once()

    def test_pause_after_filler(self):
        from python.legacy.transcription import Endpoint
        turn = Endpoint()
        turn.feed(b"", True)
        turn.observe("So all this stuff, and, uh,")
        for _ in range(35):
            self.assertFalse(turn.feed(b"", False)[1])
        turn.feed(b"", True)
        turn.observe("and, uh, what about tomorrow?")
        for _ in range(21):
            self.assertFalse(turn.feed(b"", False)[1])
        self.assertTrue(turn.feed(b"", False)[1])
