import unittest
from unittest.mock import AsyncMock, MagicMock, call, patch

from aiohttp import WSMsgType

from python.legacy.assemblyai_stream import stream


def turn(text, final=False):
    message = MagicMock(type=WSMsgType.TEXT)
    message.json.return_value = {
        "type": "Turn", "turn_order": 0,
        "transcript": text, "end_of_turn": final,
    }
    return message


class AssemblyTest(unittest.IsolatedAsyncioTestCase):
    @patch("python.legacy.assemblyai_stream.aiohttp.ClientSession")
    async def test_revisions_and_endpoint(self, client):
        async def frames():
            yield bytes(1024), False
            yield bytes(1024), False
            yield bytes(1024), True

        session = MagicMock()
        client.return_value.__aenter__.return_value = session
        socket = MagicMock(closed=False)
        session.ws_connect.return_value.__aenter__.return_value = socket
        socket.__aiter__.return_value = [
            turn("one"), turn("one too"), turn("One two.", True)
        ]
        socket.send_bytes = AsyncMock()
        socket.send_json = AsyncMock()
        emit = AsyncMock()
        await stream("test", frames(), emit)
        self.assertEqual(socket.send_bytes.await_args_list, [call(bytes(2048))] * 2)
        self.assertEqual(socket.send_json.await_args_list, [
            call({"type": "ForceEndpoint"}), call({"type": "Terminate"})
        ])
        self.assertEqual(emit.await_args_list, [
            call("partial", "one"), call("partial", "one too"),
            call("final", "One two."),
        ])
