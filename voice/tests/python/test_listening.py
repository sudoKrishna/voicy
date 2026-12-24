import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import torch

from python.legacy import server


class FakeVad:
    def reset_states(self):
        pass

    def __call__(self, frame, rate):
        return frame.mean()


class Mic(dict):
    def __init__(self):
        super().__init__(cues=True)
        self.events = []

    async def send_str(self, text):
        pass

    async def send_json(self, data):
        self.events.append(data["type"])

    async def __aiter__(self):
        for level in [1]*200 + [0]*9 + [1]*70 + [0]*22:
            await asyncio.sleep(0)
            frame = torch.full((512,), float(level)).numpy().tobytes()
            yield SimpleNamespace(type=server.web.WSMsgType.BINARY, data=frame)


class ListeningTest(unittest.IsolatedAsyncioTestCase):
    async def test_only_one_cue_during_pause_and_stop_on_resume(self):
        ws = Mic()
        with patch.multiple(server, model=FakeVad(), KEY="test", ASSEMBLY_KEY="test",
                            clips={server.ACK: "cached"}):
            async for _ in server.capture_frames(ws, server.Endpoint(), None):
                pass
        self.assertEqual(ws.events, ["ack", "cue_stop", "endpoint"])
