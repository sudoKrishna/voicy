import unittest
from unittest.mock import AsyncMock, MagicMock, call, patch

from aiohttp import WSMsgType

from python.legacy.deepgram_stream import stream


def message(text, final):
    msg = MagicMock(type=WSMsgType.TEXT)
    msg.json.return_value = {
        "type": "Results", "is_final": final,
        "channel": {"alternatives": [{"transcript": text}]},
    }
    return msg


class DeepgramTest(unittest.IsolatedAsyncioTestCase):
    @patch("python.legacy.deepgram_stream.aiohttp.ClientSession")
    async def test_stream(self, client):
        async def frames():
            yield b"speech", False
            yield b"quiet", True

        session = MagicMock()
        client.return_value.__aenter__.return_value = session
        socket = MagicMock()
        session.ws_connect.return_value.__aenter__.return_value = socket
        metadata = MagicMock(type=WSMsgType.TEXT)
        metadata.json.return_value = {"type": "Metadata"}
        socket.__aiter__.return_value = [
            message("hel", False), message("hello", True),
            message("world", True), metadata,
        ]
        socket.send_bytes = AsyncMock()
        socket.send_json = AsyncMock()
        emit = AsyncMock()
        await stream("test", frames(), emit)
        self.assertEqual(socket.send_bytes.await_args_list, [call(b"speech"), call(b"quiet")])
        socket.send_json.assert_awaited_once_with({"type": "CloseStream"})
        self.assertEqual(emit.await_args_list, [
            call("partial", "hel"), call("partial", "hello"),
            call("partial", "hello world"), call("final", "hello world"),
        ])
