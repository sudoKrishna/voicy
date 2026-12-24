import asyncio
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from python.legacy import pipeline


class PipelineTest(unittest.IsolatedAsyncioTestCase):
    async def test_audio_before_last_token_and_ordered_playback(self):
        received = []
        playing = asyncio.Event()
        second_ready = asyncio.Event()

        async def text(client, transcript):
            yield "First"
            yield "."
            await playing.wait()
            yield " Second? Last fragment"

        async def speech(client, sentence, audio, assembly):
            if sentence == "First.":
                await audio.put(b"first packet")
                await second_ready.wait()
            if sentence == "Second?":
                second_ready.set()
            await audio.put(sentence.encode())
            await audio.put(None)

        async def send(packet):
            received.append(packet)
            playing.set()

        with patch.object(pipeline, "tokens", text), patch.object(pipeline, "synthesize", speech):
            await asyncio.wait_for(pipeline.reply("chat", "speech", "hi", AsyncMock(), send), 2)
        self.assertEqual(received, [b"first packet", b"First.", b"Second?", b"Last fragment"])

    async def test_deepseek_stream(self):
        client = MagicMock()
        response = MagicMock()
        client.post.return_value.__aenter__.return_value = response
        response.content.__aiter__.return_value = [
            b': keepalive',
            b'data: {"choices":[{"delta":{"role":"assistant"}}]}',
            b'data: {"choices":[{"delta":{"content":"Hello."}}]}',
            b'data: [DONE]',
        ]
        self.assertEqual([t async for t in pipeline.tokens(client, "Hi")], ["Hello."])
        self.assertEqual(client.post.call_args.args[0], pipeline.CHAT)

    async def test_deepgram_pcm(self):
        client = MagicMock()
        response = MagicMock()
        client.post.return_value.__aenter__.return_value = response
        response.content.iter_chunked.return_value.__aiter__.return_value = [b'a', b'bcd']
        queue = asyncio.Queue()
        await pipeline.synthesize(client, "Hello.", queue)
        self.assertEqual(queue.get_nowait(), b'abcd')
        self.assertIsNone(queue.get_nowait())
        self.assertEqual(client.post.call_args.kwargs["params"]["container"], "none")

    @unittest.skipUnless(pipeline.ESPEAK, "no local voice")
    async def test_local_voice(self):
        queue = asyncio.Queue()
        await pipeline.synthesize(None, "Hi.", queue)
        self.assertGreater(len(queue.get_nowait()), 0)

    async def test_assembly_voice(self):
        client = MagicMock()
        response = MagicMock()
        client.post.return_value.__aenter__.return_value = response
        response.content.iter_chunked.return_value.__aiter__.return_value = [b'pcm!']
        queue = asyncio.Queue()
        await pipeline.synthesize(client, "Mm-hmm.", queue, assembly=True)
        self.assertEqual(client.post.call_args.args[0], pipeline.ASSEMBLY)
        self.assertEqual(client.post.call_args.kwargs["json"]["sample_rate"], 24000)
        self.assertEqual(queue.get_nowait(), b'pcm!')

    async def test_clause_before_sentence_end(self):
        async def deltas():
            yield "When you finish explaining your idea,"
            yield " I can help."
        chunks = pipeline.sentences(deltas(), AsyncMock())
        self.assertEqual(await anext(chunks), "When you finish explaining your idea,")
        self.assertEqual(await anext(chunks), "I can help.")

    def test_decimal_and_word_limit(self):
        self.assertFalse(pipeline.speech_boundary("It costs 3.14 dollars"))
        self.assertTrue(pipeline.speech_boundary("word " * 16))
